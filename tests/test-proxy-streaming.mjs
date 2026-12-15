#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { readMcpHttpResponse } from "../dist/util/mcpHttpResponse.js";

const headers = { "content-type": "text/event-stream; charset=utf-8" };
const progress = {
  jsonrpc: "2.0", method: "notifications/progress",
  params: { progressToken: 7, progress: 1, message: "Scanning \uD55C \u{1F30D}" },
};
const success = { jsonrpc: "2.0", id: "2", result: { finished: true } };
const failure = { jsonrpc: "2.0", id: 3, error: { code: -32602, message: "Example error" } };
const ping = { jsonrpc: "2.0", id: 3, method: "ping" };
const event = value => "data: " + JSON.stringify(value) + "\r\n\r\n";

// Deliberately split CRLF, JSON tokens, and multibyte UTF-8 characters at
// every byte boundary. Keep the stream open until the reader cancels it.
const data = Buffer.from("\uFEFF: keep-alive\r\nid: 1\r\ndata:\r\n\r\n" + event(progress) +
  'event: message\r\ndata: {"jsonrpc":"2.0",\r\ndata: "id":"2","result":{"finished":true}}\r\n\r\n');
let cancelled = false;
const stream = new ReadableStream({
  start(controller) {
    for (const byte of data) controller.enqueue(Uint8Array.of(byte));
  },
  cancel() { cancelled = true; },
});
const interim = [];
const result = await readMcpHttpResponse(new Response(stream, { headers }), data.length, "test", "2",
  message => interim.push(message));
assert.deepEqual(result.reply, success);
assert.deepEqual(interim, [progress]);
assert.equal(cancelled, true, "a result cancels the open body at the byte limit");
const read = (response, limit = 1024) => readMcpHttpResponse(response, limit, "test", "2", () => {});
assert.deepEqual((await read(new Response(event(success).trimEnd(), { headers }))).reply, success);
await assert.rejects(read(new Response(event(success), { headers }), 10), /exceeded the configured limit/);
const fragmented = new ReadableStream({
  start(controller) {
    controller.enqueue(Buffer.from(event(progress)));
    controller.enqueue(Buffer.from(event(success)));
    controller.close();
  },
});
await assert.rejects(read(new Response(fragmented, { headers }), Buffer.byteLength(event(progress))),
  /exceeded the configured limit/, "progress and the final result share one response budget");
await assert.rejects(read(new Response("", { headers: { ...headers, "content-length": "1025" } })), /declared 1025/);
await assert.rejects(read(new Response("data: example\n\n", { headers })), /invalid JSON/);
await assert.rejects(read(new Response(event({ ...success, id: 2 }), { headers })), /missing the requested/);
await assert.rejects(read(new Response("data: [DONE]\n\n", { headers })), /missing the requested/);

const session = "streaming-test";
const protocolVersion = "2025-11-25";
const requests = [];
let activeStream;
const server = createServer(async (req, res) => {
  if (req.method === "DELETE") {
    assert.equal(req.headers["mcp-session-id"], session);
    requests.push("delete");
    res.writeHead(204).end();
    return;
  }
  let body = "";
  for await (const chunk of req) body += chunk;
  const message = JSON.parse(body);
  requests.push(message.method ?? "reply");
  if (message.method === "initialize") {
    res.writeHead(200, { ...headers, "mcp-session-id": session });
    res.write(event({ jsonrpc: "2.0", id: message.id, result: { protocolVersion } }));
    return;
  }
  assert.equal(req.headers["mcp-session-id"], session);
  assert.equal(req.headers["mcp-protocol-version"], protocolVersion);
  if (message.method === "tools/call") {
    activeStream = res;
    res.writeHead(200, headers);
    res.write(": heartbeat\r\n\r\n" + event(progress));
    return;
  }
  if (message.method === undefined) {
    assert.deepEqual(message, { jsonrpc: "2.0", id: ping.id, result: {} });
    res.writeHead(202).end();
    // The final event includes an unrelated numeric ID, the requested
    // string ID and a duplicate. Only the matching reply should be returned.
    activeStream.write(event([{ ...success, id: 2 }, success, success]) + "data: incomplete\n\n");
    return;
  }
  if (message.method === "tools/list") {
    res.writeHead(200, headers);
    res.write(event(failure));
    return;
  }
  res.writeHead(202).end();
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const child = spawn(process.execPath, ["bin/affine-mcp-http-proxy"], {
  cwd: new URL("..", import.meta.url),
  env: {
    ...process.env, AFFINE_MCP_HTTP_TOKEN: "test",
    AFFINE_MCP_HTTP_PROXY_URL: "http://127.0.0.1:" + server.address().port + "/mcp",
    AFFINE_MCP_HTTP_PROXY_TIMEOUT_MS: "5000",
  },
  stdio: ["pipe", "pipe", "inherit"],
  timeout: 20_000, killSignal: "SIGKILL",
});
const send = message => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
const next = async () => JSON.parse((await lines.next()).value);
try {
  send({ id: 1, method: "initialize" });
  send({ method: "notifications/initialized" });
  send({ id: "2", method: "tools/call", params: { name: "test" } });
  send({ id: 3, method: "tools/list" });
  assert.equal((await next()).result.protocolVersion, protocolVersion);
  assert.deepEqual(await next(), progress, "progress must arrive before the server sends the result");
  activeStream.write(event(ping));
  assert.deepEqual(await next(), ping);
  // Both directions can use the same ID. The client reply must bypass the
  // queued tools/list request so that the server can finish tools/call.
  send({ id: ping.id, result: {} });
  assert.deepEqual(await next(), success);
  assert.deepEqual(await next(), failure);
  send({ id: ping.id, result: {} });
  child.stdin.end();
  const [code] = await once(child, "exit", { signal: AbortSignal.timeout(8_000) });
  assert.equal(code, 0);
  assert.equal((await lines.next()).done, true);
  assert.deepEqual(requests, ["initialize", "notifications/initialized", "tools/call", "reply", "tools/list", "delete"]);
} finally {
  if (child.exitCode === null) child.kill("SIGKILL");
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}
console.log("proxy streaming tests passed");
