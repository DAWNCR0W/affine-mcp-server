import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createNativeMcpClient, nativeMode, resolveNativeMcpConfig } from "../dist/nativeMcp.js";
import { ToolFailure } from "../dist/util/mcp.js";
import { registerNativeTools } from "../dist/tools/native.js";

const token = "aff_mcp_v1.fixture-id.fixture-secret";
const workspaceId = "fixture-workspace";
const response = (id, result) => ({ id, jsonrpc: "2.0", result });
const failure = code => error => error.code === code && !error.message.includes(token);
const rpcText = text => ({ content: [{ type: "text", text }] });

function json(res, value, status = 200) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(value));
}

async function fixture(t, handler, options = {}) {
  const captured = [];
  const server = createServer(async (req, res) => {
    try {
      let raw = "";
      for await (const chunk of req) raw += chunk.toString("utf8");
      const message = raw ? JSON.parse(raw) : null;
      captured.push({ path: req.url, headers: req.headers, message });
      if (await handler?.(message, res, req)) return;
      if (message?.method === "initialize") {
        json(res, response(message.id, { protocolVersion: "2025-03-26", capabilities: { tools: {} } }));
      } else if (message?.method === "notifications/initialized") {
        res.writeHead(202);
        res.end();
      } else {
        json(res, response(message?.id, { tools: [] }));
      }
    } catch (error) {
      if (!res.headersSent) json(res, { error: String(error) }, 500);
      else res.destroy(error);
    }
  });
  await new Promise((resolve, reject) => server.listen(0, "127.0.0.1", resolve).once("error", reject));
  t.after(() => {
    server.closeAllConnections();
    return new Promise(resolve => server.close(resolve));
  });
  const baseUrl = "http://127.0.0.1:" + server.address().port + "/affine";
  const client = createNativeMcpClient({ baseUrl, workspaceId, token, ...options });
  return { baseUrl, client, captured };
}

test("native mode is explicit and invalid configuration keeps secrets out of errors", () => {
  assert.equal(nativeMode({}), "extended");
  assert.equal(nativeMode({ AFFINE_MCP_MODE: "native" }), "native");
  assert.equal(nativeMode({ AFFINE_MCP_MODE: " hybrid " }), "hybrid");
  assert.throws(() => nativeMode({ AFFINE_MCP_MODE: token }), error => !error.message.includes(token));
  const baseUrl = "https://affine.example/deployment/";
  assert.equal(resolveNativeMcpConfig({ baseUrl, workspaceId, token }).endpoint,
    "https://affine.example/deployment/api/workspaces/fixture-workspace/mcp");
  for (const invalid of ["..", "other/../target", "%2e%2e", "a?b#c"]) {
    assert.throws(() => resolveNativeMcpConfig({ baseUrl, workspaceId: invalid, token }),
      failure("native_mcp_workspace_required"));
  }
  for (const invalid of ["other-api-token", token + "\r\n", "Bearer " + token]) {
    assert.throws(() => resolveNativeMcpConfig({ baseUrl, workspaceId, token: invalid }),
      failure("native_mcp_auth_required"));
  }
  for (const invalid of [
    "https://account:" + token + "@affine.example/",
    "https://affine.example/?credential=" + token,
    "http://affine.example",
  ]) {
    assert.throws(() => resolveNativeMcpConfig({ baseUrl: invalid, workspaceId, token, allowInsecureHttp: false }),
      failure("native_mcp_configuration_invalid"));
  }
});

test("native discovery is filtered, paginated and bound to one workspace and credential", async t => {
  const { client, captured } = await fixture(t, (message, res) => {
    if (message.method !== "tools/list") return false;
    const next = message.params.cursor === "second";
    json(res, response(message.id, next
      ? { tools: [{ name: "read_document" }, { name: "other_tool" }] }
      : { tools: [{ name: "doc_search" }, { name: "update_document" }], nextCursor: "second" }));
    return true;
  });
  await assert.rejects(client.discover({ workspaceId: "different-workspace" }),
    failure("native_mcp_workspace_mismatch"));
  assert.equal(captured.length, 0);
  assert.deepEqual(await client.discover(), { workspaceId, tools: [
    { name: "native_search", upstreamName: "doc_search" },
    { name: "native_read_document", upstreamName: "read_document" },
  ] });
  assert.deepEqual(captured.map(r => r.message.method),
    ["initialize", "notifications/initialized", "tools/list", "tools/list"]);
  for (const call of captured) {
    assert.equal(call.path, "/affine/api/workspaces/" + workspaceId + "/mcp");
    assert.equal(call.headers.authorization, "Bearer " + token);
    assert.equal(call.headers.cookie, undefined);
  }
  assert.equal(captured[1].message.id, undefined);
  assert.equal(captured[2].headers["mcp-protocol-version"], "2025-03-26");
});

test("official read and search preserve full Markdown, locators and degraded mode without reflecting the credential", async t => {
  const { client, captured } = await fixture(t, (message, res) => {
    if (message.method !== "tools/call") return false;
    if (message.params.name === "read_document") {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      res.write(": keepalive\r");
      res.write("\ndata: " + JSON.stringify(response(999, {})) + "\r\n\r");
      res.write("\n");
      const payload = JSON.stringify(response(message.id, rpcText("## 계획\n" + token)));
      res.write("event: message\r\ndata:" + payload + "\r\n");
      // Send the event terminator across writes while leaving the stream open.
      res.write("\r");
      res.write("\n");
    } else {
      json(res, response(message.id, rpcText(JSON.stringify({
        retrieval_mode: "lexical",
        degraded_reason: "VECTOR_UNAVAILABLE",
        hits: [{
          doc_id: "doc-1",
          title: "Title",
          excerpt: "Text " + token,
          visibility: "canvas",
          block_id: "block-1",
          frame_id: "frame-1",
          element_id: "shape-1",
          arbitrary: token,
        }],
      }))));
    }
    return true;
  });
  assert.deepEqual(await client.readDocument({ workspaceId, docId: "doc-1" }),
    { workspaceId, docId: "doc-1", markdown: "## 계획\n[redacted]" });
  assert.deepEqual(await client.search({ query: "phrase", docIds: ["doc-1"], limit: 3 }), {
    workspaceId,
    retrievalMode: "lexical",
    degradedReason: "VECTOR_UNAVAILABLE",
    hits: [{
      docId: "doc-1", title: "Title", excerpt: "Text [redacted]", visibility: "canvas",
      blockId: "block-1", frameId: "frame-1", elementId: "shape-1",
    }],
  });
  assert.deepEqual(captured.filter(call => call.message.method === "tools/call").map(call => call.message.params), [
    { name: "read_document", arguments: { docId: "doc-1" } },
    { name: "doc_search", arguments: { query: "phrase", doc_ids: ["doc-1"], limit: 3 } },
  ]);
});

for (const format of ["rpc_error", "tool_error", "scoped"]) {
  test("providerless native search verifies literal Markdown matches using the same workspace credential (" + format + ")", async t => {
    const { client, captured } = await fixture(t, (message, res) => {
      if (message.method !== "tools/call") return false;
      if (message.params.name === "doc_search") {
        if (format === "rpc_error") {
          json(res, { jsonrpc: "2.0", id: message.id, error: { code: -32001, message: "SEARCH_UNAVAILABLE" } });
        } else if (format === "tool_error") {
          json(res, response(message.id, { ...rpcText("Error executing tool: SEARCH_UNAVAILABLE"), isError: true }));
        } else {
          json(res, response(message.id, rpcText(JSON.stringify({
            retrieval_mode: "scoped",
            degraded_reason: "SEARCH_UNAVAILABLE",
            hits: [{ doc_id: "without-match", title: "Arbitrary document", excerpt: "An arbitrary prefix", visibility: "page" }],
          }))));
        }
        return true;
      }
      const docId = message.params.arguments.docId;
      const replies = {
        "without-match": rpcText("An unrelated document"),
        "real-match": { ...rpcText("The \u1100\u1168\u1105\u1163\u11A8\n\t ORCHIDS plan " + token), structuredContent: { doc_id: docId, workspace_id: workspaceId } },
        unavailable: { ...rpcText("Doc with id unavailable not found."), isError: true },
      };
      json(res, response(message.id, replies[docId]));
      return true;
    });
    const docIds = ["without-match", "real-match", "real-match", "unavailable"];
    const result = await client.search({ query: "계략 orchids", docIds, limit: 2 });
    assert.deepEqual(result.hits, [{
      docId: "real-match", title: "", excerpt: "The 계략 ORCHIDS plan [redacted]", visibility: "page",
    }]);
    assert.equal(result.retrievalMode, "scoped");
    assert.equal(result.degradedReason, "SEARCH_UNAVAILABLE");
    assert.deepEqual(result.coverage, {
      scope: "selected_documents", requestedDocuments: 3, scannedDocuments: 2, skippedDocuments: 1,
      corpusTruncated: false, resultLimitReached: false,
    });
    assert.equal(result.warnings.length, 2);
    assert.ok(!JSON.stringify(result).includes(token));
    const actualCalls = captured.filter(call => call.message.method === "tools/call");
    assert.deepEqual(actualCalls.map(call => call.message.params), [
      { name: "doc_search", arguments: { query: "계략 orchids", doc_ids: docIds, limit: 2 } },
      ...["without-match", "real-match", "unavailable"].map(docId => ({ name: "read_document", arguments: { docId } })),
    ]);
    assert.ok(captured.every(call => call.path === "/affine/api/workspaces/" + workspaceId + "/mcp"
      && call.headers.authorization === "Bearer " + token && call.headers.cookie === undefined));
    const absent = await client.search({ query: "no match", docIds, limit: 2 });
    assert.deepEqual(absent.hits, []);
    assert.deepEqual(absent.coverage, result.coverage);
  });
}

test("native Markdown fallback enforces document, response and result limits", async t => {
  const { client, captured } = await fixture(t, (message, res) => {
    if (message.method !== "tools/call") return false;
    if (message.params.name === "doc_search") {
      json(res, response(message.id, { ...rpcText("SEARCH_UNAVAILABLE"), isError: true }));
    } else {
      const read = message.params.arguments.docId;
      json(res, response(message.id, rpcText(read === "doc-0" ? "orchids".repeat(200) : "orchids")));
    }
    return true;
  }, { maxResponseBytes: 1024 });
  const ids = Array.from({ length: 21 }, (_, index) => "doc-" + index);
  const result = await client.search({ query: "orchids", docIds: ids, limit: 1 });
  assert.deepEqual(result.hits.map(hit => hit.docId), ["doc-1"]);
  assert.deepEqual(result.coverage, {
    scope: "selected_documents", requestedDocuments: 21, scannedDocuments: 19, skippedDocuments: 2,
    corpusTruncated: true, resultLimitReached: true,
  });
  assert.equal(captured.filter(call => call.message.params?.name === "read_document").length, 20);
  await assert.rejects(client.search({ query: "orchids", docIds: ["../different"] }), failure("invalid_arguments"));
  assert.equal(captured.filter(call => call.message.params?.name === "read_document").length, 20);
});

test("native Markdown fallback preserves search coverage after a document exceeds the remaining scan budget", async t => {
  const { client } = await fixture(t, (message, res) => {
    if (message.method !== "tools/call") return false;
    const { name, arguments: args } = message.params;
    if (name === "doc_search") {
      json(res, response(message.id, { ...rpcText("SEARCH_UNAVAILABLE"), isError: true }));
    } else {
      const markdown = args.docId === "small" ? "orchids" : "x".repeat(600_000);
      json(res, response(message.id, rpcText(markdown)));
    }
    return true;
  });
  const result = await client.search({ query: "orchids", docIds: ["large-1", "large-2", "small"] });
  assert.deepEqual(result.hits.map(hit => hit.docId), ["small"]);
  assert.deepEqual(result.coverage, {
    scope: "selected_documents", requestedDocuments: 3, scannedDocuments: 2, skippedDocuments: 1,
    corpusTruncated: true, resultLimitReached: false,
  });
});

test("native Markdown fallback fails closed on mismatched identity, upstream auth failures and cancellation", async t => {
  const abort = new AbortController();
  const { client, captured } = await fixture(t, (message, res) => {
    if (message.method !== "tools/call") return false;
    if (message.params.name === "doc_search") {
      json(res, response(message.id, { ...rpcText("SEARCH_UNAVAILABLE"), isError: true }));
    } else if (message.params.arguments.docId === "wrong-workspace") {
      json(res, response(message.id, { ...rpcText("orchids"), structuredContent: { workspaceId: "another-workspace" } }));
    } else if (message.params.arguments.docId === "denied") {
      json(res, { error: token }, 401);
    } else {
      abort.abort(new Error(token));
      json(res, response(message.id, rpcText("orchids")));
    }
    return true;
  });
  await assert.rejects(client.search({ query: "orchids", docIds: ["wrong-workspace"] }), failure("native_mcp_invalid_response"));
  await assert.rejects(client.search({ query: "orchids", docIds: ["denied"] }), failure("native_mcp_auth_required"));
  await assert.rejects(client.search({ query: "orchids", docIds: ["cancelled", "unread"], signal: abort.signal }),
    failure("native_mcp_cancelled"));
  const reads = captured.filter(call => call.message.params?.name === "read_document");
  assert.deepEqual(reads.map(call => call.message.params.arguments.docId), ["wrong-workspace", "denied", "cancelled"]);
});

test("reject an official search response that exceeds the requested cap", async t => {
  const { client } = await fixture(t, (message, res) => {
    if (message.method !== "tools/call") return false;
    const hits = ["doc-1", "doc-2"].map(doc_id => ({ doc_id, title: "Title", excerpt: "Text", visibility: "page" }));
    json(res, response(message.id, rpcText(JSON.stringify({ retrieval_mode: "lexical", hits }))));
    return true;
  });
  await assert.rejects(client.search({ query: "phrase", limit: 1 }), failure("native_mcp_invalid_response"));
});

test("reject search hits and optional read identity metadata outside the requested documents", async t => {
  const { client } = await fixture(t, (message, res) => {
    if (message.method !== "tools/call") return false;
    const wrongDocId = "different-document";
    const result = message.params.name === "read_document"
      ? { ...rpcText("Markdown"), structuredContent: { docId: wrongDocId } }
      : rpcText(JSON.stringify({
        retrieval_mode: "lexical",
        hits: [{ doc_id: wrongDocId, title: "Unexpected", excerpt: "Text", visibility: "page" }],
      }));
    json(res, response(message.id, result));
    return true;
  });
  await assert.rejects(client.search({ query: "phrase", docIds: ["doc-1"] }),
    failure("native_mcp_invalid_response"));
  await assert.rejects(client.readDocument({ docId: "doc-1" }), failure("native_mcp_invalid_response"));
});

test("blocked redirects never forward the token using the Location header", async t => {
  let forwarded = 0;
  const destination = await fixture(t, (_message, res) => {
    forwarded++;
    res.end();
    return true;
  });
  const { client } = await fixture(t, (_message, res) => {
    res.writeHead(307, { location: destination.baseUrl });
    res.end();
    return true;
  });
  await assert.rejects(client.discover(), failure("native_mcp_redirect_blocked"));
  assert.equal(forwarded, 0);
});

test("authentication and search failures give fixed messages without upstream details", async t => {
  const auth = await fixture(t, (_message, res) => {
    json(res, { error: token }, 401);
    return true;
  });
  await assert.rejects(auth.client.discover(), failure("native_mcp_auth_required"));

  const search = await fixture(t, (message, res) => {
    if (message.method !== "tools/call") return false;
    json(res, { jsonrpc: "2.0", id: message.id, error: {
      code: -32001, message: "Error executing tool: SEARCH_UNAVAILABLE", data: { credential: token },
    } });
    return true;
  });
  for (const docIds of [undefined, []]) {
    await assert.rejects(search.client.search({ query: "query", docIds }), error =>
      failure("native_mcp_search_unavailable")(error) && error.recoveryGuidance.includes("search_workspace"));
  }
  assert.ok(!search.captured.some(call => call.message.params?.name === "read_document"));

  const read = await fixture(t, (message, res) => {
    if (message.method !== "tools/call") return false;
    json(res, response(message.id, { ...rpcText(token), isError: true }));
    return true;
  });
  await assert.rejects(read.client.readDocument({ docId: "doc" }), failure("native_mcp_tool_failed"));
});

test("invalid JSON-RPC envelopes and search response shapes fail closed", async t => {
  const wrongId = await fixture(t, (_message, res) => {
    json(res, response(999, { protocolVersion: "2025-11-25", capabilities: { tools: {} } }));
    return true;
  });
  await assert.rejects(wrongId.client.discover(), failure("native_mcp_invalid_response"));

  const malformed = await fixture(t, (message, res) => {
    if (message.method !== "tools/call") return false;
    json(res, response(message.id, rpcText(JSON.stringify({ retrieval_mode: "hybrid", hits: [{}] }))));
    return true;
  });
  await assert.rejects(malformed.client.search({ query: "phrase" }), failure("native_mcp_invalid_response"));
});

test("response budgets cover streamed bytes, complete requests, and MCP caller cancellation", async t => {
  const oversized = await fixture(t, (message, res) => {
    if (message.method !== "tools/call") return false;
    res.writeHead(200, { "content-type": "application/json" });
    res.write("x".repeat(1025));
    return true;
  }, { maxResponseBytes: 1024 });
  await assert.rejects(oversized.client.readDocument({ docId: "doc" }),
    failure("native_mcp_response_too_large"));

  const stalled = await fixture(t, (_message, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.write("{");
    return true;
  }, { timeoutMs: 100 });
  await assert.rejects(stalled.client.discover(), failure("native_mcp_timed_out"));
  const abort = new AbortController();
  abort.abort(new ToolFailure(token, "arbitrary_abort_code"));
  await assert.rejects(stalled.client.discover({ signal: abort.signal }), failure("native_mcp_cancelled"));
});

test("registration exports exactly three read-only tools and uses an explicitly supplied credential", async t => {
  const { baseUrl, captured } = await fixture(t);
  const registered = new Map();
  registerNativeTools({ registerTool(name, details, handler) { registered.set(name, { details, handler }); } },
    { get baseUrl() { throw new Error("unexpected GraphQL access"); } }, { workspaceId, baseUrl, token });
  assert.deepEqual([...registered.keys()], ["native_capabilities", "native_read_document", "native_search"]);
  assert.ok([...registered.values()].every(({ details }) => details.annotations.readOnlyHint));
  const { handler } = registered.get("native_capabilities");
  const wrongWorkspace = await handler({ workspaceId: "other" }, { signal: new AbortController().signal });
  assert.equal(wrongWorkspace.structuredContent.code, "native_mcp_workspace_mismatch");
  assert.equal(captured.length, 0);
  const listed = await handler({}, { signal: new AbortController().signal });
  assert.deepEqual(listed.structuredContent, { workspaceId, tools: [] });
  assert.ok(captured.every(item => item.headers.authorization === "Bearer " + token));
});
