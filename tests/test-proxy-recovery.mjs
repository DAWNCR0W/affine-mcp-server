#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { EventEmitter, once } from "node:events";
import { createInterface } from "node:readline";

const requests = [];
const negotiatedHeaders = [];
const deletedSessions = [];
const cancellationEvents = new EventEmitter();
const cancellationRequests = [];
const stdioResponseIds = [];
let queuedCancelledCalls = 0;
let generation = 1;
let writes = 0;
let acknowledgedInitializations = 0;
let redirectedRequests = 0;
let failInitialize = false;
let failInitialized = "";
const protocolVersion = () => generation === 1 ? "2025-03-26" : generation === 2 ? "2025-06-18" : undefined;
const server = createServer(async (req, res) => {
  if (req.method === "DELETE") {
    deletedSessions.push(req.headers["mcp-session-id"]);
    negotiatedHeaders.push([req.headers["mcp-protocol-version"], protocolVersion()]);
    res.writeHead(204).end();
    return;
  }
  let body = "";
  for await (const chunk of req) body += chunk;
  const message = JSON.parse(body);
  if (req.url === "/redirected-mcp") redirectedRequests++;
  requests.push(message.method);
  if (message.method === "initialize") {
    negotiatedHeaders.push([req.headers["mcp-protocol-version"], undefined]);
    if (failInitialize) {
      res.writeHead(503).end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json", "mcp-session-id": `s${generation}` });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: {
      protocolVersion: protocolVersion(), capabilities: {}, serverInfo: { name: "test", version: "1" },
    } }));
    return;
  }
  if (req.headers["mcp-session-id"] !== `s${generation}`) {
    res.writeHead(404, { "content-type": "application/json" })
      .end(JSON.stringify({ error: { code: -32001, message: "Session not found" } }));
    return;
  }
  negotiatedHeaders.push([req.headers["mcp-protocol-version"], protocolVersion()]);
  if (message.method === "notifications/cancelled") {
    cancellationRequests.push(message.params.requestId);
    cancellationEvents.emit("upstreamCancelled", message.params.requestId);
    res.writeHead(202).end();
    return;
  }
  if (message.method === "notifications/initialized") {
    if (failInitialized === "disconnect") {
      req.socket.destroy();
      return;
    }
    if (failInitialized === "timeout") {
      res.writeHead(202);
      res.flushHeaders();
      return;
    }
    if (failInitialized === "status") {
      res.writeHead(503).end();
      return;
    }
    acknowledgedInitializations++;
    res.writeHead(202).end();
    return;
  }
  if (message.params?.name === "write") writes++;
  if (message.params?.name === "ambiguous") {
    writes++;
    req.socket.destroy();
    return;
  }
  if (message.params?.name === "ordinary404") {
    res.writeHead(404).end("Not found");
    return;
  }
  if (message.params?.name === "noResult") {
    res.writeHead(200, { "content-type": "text/event-stream" }).end(": no result\n\n");
    return;
  }
  if (message.params?.name === "redirect" && req.url === "/mcp") {
    res.writeHead(307, { Location: "/redirected-mcp" }).end();
    return;
  }
  if (message.params?.name === "hang") {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write("event: message\n");
    return;
  }
  if (message.params?.name === "cancelRunning") {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write("event: message\n");
    cancellationEvents.emit("running", message.id);
    return;
  }
  if (message.params?.name === "cancelQueued") queuedCancelledCalls++;
  res.writeHead(200, { "content-type": "application/json" })
    .end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { ok: true } }));
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const child = spawn(process.execPath, ["bin/affine-mcp-http-proxy"], {
  cwd: new URL("..", import.meta.url),
  env: {
    ...process.env,
    AFFINE_MCP_HTTP_TOKEN: "test",
    AFFINE_MCP_HTTP_PROXY_URL: `http://127.0.0.1:${server.address().port}/mcp`,
    AFFINE_MCP_HTTP_PROXY_TIMEOUT_MS: "300",
  },
  stdio: ["pipe", "pipe", "pipe"],
});
const pending = new Map();
let id = 0;
let stderr = "";
child.stderr.on("data", chunk => { stderr += chunk; });
createInterface({ input: child.stdout }).on("line", line => {
  const response = JSON.parse(line);
  stdioResponseIds.push(response.id);
  pending.get(response.id)?.(response);
  pending.delete(response.id);
});
function call(method, params) {
  const requestId = ++id;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(requestId);
      reject(new Error(`test response timeout: ${stderr}`));
    }, 3000);
    pending.set(requestId, response => { clearTimeout(timer); resolve(response); });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params }) + "\n");
  });
}
try {
  assert((await call("initialize", {
    protocolVersion: "2025-03-26", clientInfo: { name: "test", version: "1" }, capabilities: {},
  })).result);
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  generation++;
  assert((await call("tools/call", { name: "write", arguments: {} })).result);
  assert.equal(writes, 1, "expired session recovery executes a write exactly once");
  assert.equal(requests.filter(method => method === "initialize").length, 2);
  assert((await call("tools/call", { name: "ambiguous", arguments: {} })).error);
  assert.equal(writes, 2, "ambiguous write must not be replayed");
  assert((await call("tools/call", { name: "ordinary404", arguments: {} })).error);
  assert.equal(requests.filter(method => method === "initialize").length, 2, "ordinary 404 is not replayed");
  const redirected = await call("tools/call", { name: "redirect", arguments: {} });
  assert.match(redirected.error?.message ?? "", /status 307/, "report redirects instead of following them");
  assert.equal(redirectedRequests, 0, "proxy must stay on the configured endpoint");
  const noResult = await call("tools/call", { name: "noResult", arguments: {} });
  assert.match(noResult.error?.message ?? "", /missing the requested JSON-RPC result/, "empty success cannot strand a stdio caller");
  const hung = await call("tools/call", { name: "hang", arguments: {} });
  assert.match(hung.error.message, /timed out/, "timeout covers the response body, not just headers");
  assert((await call("tools/list", {})).result, "queue remains usable after a body timeout");
  generation++;
  failInitialize = true;
  assert((await call("tools/call", { name: "write", arguments: {} })).error);
  assert.equal(writes, 2, "failed initialization never dispatches the write");
  failInitialize = false;
  assert((await call("tools/call", { name: "write", arguments: {} })).result);
  assert.equal(writes, 3, "a later request can recover after failed initialization");
  for (const failure of ["disconnect", "timeout", "status"]) {
    generation++;
    const previousWrites = writes;
    const previousInitializations = requests.filter(method => method === "initialize").length;
    failInitialized = failure;
    assert((await call("tools/call", { name: "write", arguments: {} })).error);
    assert.equal(writes, previousWrites, `${failure}: incomplete initialization must not dispatch a write`);
    assert.equal(deletedSessions.at(-1), `s${generation}`, `${failure}: release the incomplete replacement session`);
    failInitialized = "";
    assert((await call("tools/call", { name: "write", arguments: {} })).result);
    assert.equal(writes, previousWrites + 1, `${failure}: a later request executes once`);
    assert.equal(requests.filter(method => method === "initialize").length, previousInitializations + 2,
      `${failure}: a later request must establish a fully initialized session`);
  }
  const previousAcknowledgements = acknowledgedInitializations;
  generation++;
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  assert((await call("tools/list", {})).result);
  assert.equal(acknowledgedInitializations, previousAcknowledgements + 1,
    "recovery emits one initialized notification even when it was the triggering request");

  const runningId = ++id;
  const queuedId = ++id;
  const running = once(cancellationEvents, "running", { signal: AbortSignal.timeout(2_000) });
  child.stdin.write(JSON.stringify({
    jsonrpc: "2.0", id: runningId, method: "tools/call", params: { name: "cancelRunning", arguments: {} },
  }) + "\n");
  assert.deepEqual(await running, [runningId], "the original request must already be in flight");
  const cancelled = once(cancellationEvents, "upstreamCancelled", { signal: AbortSignal.timeout(2_000) });
  child.stdin.write([
    { jsonrpc: "2.0", id: queuedId, method: "tools/call", params: { name: "cancelQueued", arguments: {} } },
    { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: queuedId } },
    { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: runningId } },
  ].map(message => JSON.stringify(message)).join("\n") + "\n");
  assert.deepEqual(await cancelled, [runningId], "cancellation must reach the original in-flight session");
  assert((await call("tools/list", {})).result, "the queue must continue after cancellation");
  assert.deepEqual(cancellationRequests, [runningId], "a queued cancellation must not make an upstream request");
  assert.equal(queuedCancelledCalls, 0, "the cancelled queued tool must never run");
  assert.ok(!stdioResponseIds.includes(runningId) && !stdioResponseIds.includes(queuedId),
    "cancelled requests must not generate responses");

  child.stdin.end();
  const [code] = await once(child, "exit");
  assert.equal(code, 0, "EOF cleans up after recovery");
  for (const [value, expected] of negotiatedHeaders) {
    assert.equal(value, expected, "use only the protocol version negotiated for the current session");
  }
  console.log("proxy recovery tests passed");
} finally {
  if (child.exitCode === null) child.kill("SIGKILL");
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}
