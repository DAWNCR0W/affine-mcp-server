import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { WebSocketServer } from "ws";
import * as Y from "yjs";
import { discoverSearchDocuments } from "../src/searchDiscovery.ts";
import { ToolFailure } from "../src/util/mcp.ts";

const workspaceId = "search-inventory-workspace";
const server = createServer();
const sockets = new WebSocketServer({ server });
let rootSnapshot;
let scope = workspaceId;
let scopeError;
let authCalls = 0;
let lifecycle;
let cancelOnRead;
const events = [];

function snapshot(rows) {
  const root = new Y.Doc();
  try {
    if (rows !== undefined) {
      root.getMap("meta").set("pages", Y.Array.from(rows.map(row => new Y.Map(Object.entries(row)))));
    } else {
      root.getMap("meta").set("title", "An inventory without pages");
    }
    return Buffer.from(Y.encodeStateAsUpdate(root)).toString("base64");
  } finally {
    root.destroy();
  }
}

sockets.on("connection", socket => {
  socket.send('0{"sid":"inventory-fixture","upgrades":[],"pingInterval":25000,"pingTimeout":20000,"maxPayload":1000000}');
  socket.on("message", message => {
    const packet = String(message);
    if (packet === "2") { socket.send("3"); return; }
    if (packet.startsWith("40")) { socket.send('40{"sid":"inventory-fixture"}'); return; }
    if (!packet.startsWith("42")) return;
    const start = packet.indexOf("[");
    const [event, params] = JSON.parse(packet.slice(start));
    events.push(event);
    let response;
    if (event === "space:join") {
      assert.equal(params.spaceId, workspaceId);
      response = { data: { success: true } };
    } else if (event === "space:join-batch") {
      assert.deepEqual(params.spaces, [{ spaceType: "workspace", spaceId: workspaceId, docId: workspaceId }]);
      assert.equal(params.protocolVersion, 2);
      response = { data: { clientId: "fixture", success: true, protocolVersion: 2 } };
    } else if (event === "space:load-doc") {
      assert.equal(params.spaceId, workspaceId);
      assert.equal(params.docId, workspaceId, "Discovery does not fetch candidate contents");
      if (cancelOnRead) {
        cancelOnRead.abort(new Error("caller cancelled inventory"));
        return;
      }
      response = { data: { missing: rootSnapshot } };
    } else if (event === "space:load-workspace-state") {
      assert.equal(params.spaceId, workspaceId);
      response = { data: { docs: lifecycle, clocks: {} } };
    } else {
      assert.fail(`Unexpected event ${event}`);
    }
    socket.send(`43${packet.slice(2, start)}${JSON.stringify([response])}`);
  });
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const gql = {
  async request(query, variables, signal) {
    assert.match(query, /query WorkspaceSearchScope/);
    assert.doesNotMatch(query, /searchDocs|pageMeta/);
    assert.deepEqual(variables, { workspaceId });
    assert.ok(signal instanceof AbortSignal);
    if (scopeError) throw scopeError;
    return { workspace: scope ? { id: scope } : null };
  },
  async getConnectionAuth() {
    authCalls++;
    return { endpoint: `http://127.0.0.1:${server.address().port}/graphql` };
  },
};

try {
  process.env.AFFINE_WS_JOIN_MODE = "legacy";
  process.env.AFFINE_WS_PROTOCOL_VERSION = "1";
  rootSnapshot = snapshot([
    { id: "z_doc" },
    { id: "alpha-1" },
    { id: "z_doc" },
    { id: "deleted-dup" },
    { id: "deleted-dup", trash: true },
    { id: "legacy-trash", inTrash: true },
    { id: "dated-trash", trashDate: 100 },
    { id: "active-with-flags", trash: false, trashDate: 0 },
    { id: "restored", trash: false, inTrash: true },
    { id: "hidden", trash: true, inTrash: false },
  ]);
  assert.deepEqual(await discoverSearchDocuments(gql, workspaceId), {
    docIds: ["active-with-flags", "alpha-1", "restored", "z_doc"], truncated: false,
  });
  assert.deepEqual(events.splice(0), ["space:join", "space:load-doc"]);

  rootSnapshot = snapshot([
    { id: "zzz" },
    { id: workspaceId },
    { id: "invalid/path" },
    { id: "bad-lifecycle", inTrash: "true" },
    { id: "bad-lifecycle" },
  ]);
  assert.deepEqual(await discoverSearchDocuments(gql, workspaceId), { docIds: ["zzz"], truncated: true });

  rootSnapshot = snapshot([]);
  assert.deepEqual(await discoverSearchDocuments(gql, workspaceId), { docIds: [], truncated: false });

  rootSnapshot = snapshot(Array.from({ length: 2_001 }, (_, index) => ({
    id: `page-${String(2_000 - index).padStart(4, "0")}`,
  })));
  const bounded = await discoverSearchDocuments(gql, workspaceId);
  assert.equal(bounded.truncated, false);
  assert.equal(bounded.docIds.length, 2_001);
  assert.equal(bounded.docIds[0], "page-0000");
  assert.equal(bounded.docIds.at(-1), "page-2000");

  for (const invalidSnapshot of [undefined, "not base64", snapshot()]) {
    rootSnapshot = invalidSnapshot;
    await assert.rejects(discoverSearchDocuments(gql, workspaceId), { code: "workspace_search_discovery_unavailable" });
  }

  const previousAuthCalls = authCalls;
  const previousEvents = events.length;
  scope = "different-workspace";
  await assert.rejects(discoverSearchDocuments(gql, workspaceId), { code: "access_denied" });
  scope = null;
  await assert.rejects(discoverSearchDocuments(gql, workspaceId), { code: "access_denied" });
  await assert.rejects(discoverSearchDocuments(gql, "invalid/workspace"), { code: "invalid_arguments" });
  scopeError = new ToolFailure("Authentication required", "auth_required");
  await assert.rejects(discoverSearchDocuments(gql, workspaceId), { code: "auth_required" });
  assert.equal(authCalls, previousAuthCalls);
  assert.equal(events.length, previousEvents);

  scope = workspaceId;
  scopeError = undefined;
  cancelOnRead = new AbortController();
  const socketOpened = once(sockets, "connection");
  const pending = discoverSearchDocuments(gql, workspaceId, cancelOnRead.signal);
  const [fixtureSocket] = await socketOpened;
  const socketClosed = once(fixtureSocket, "close");
  await assert.rejects(pending, { message: "caller cancelled inventory" });
  await socketClosed;
  cancelOnRead = undefined;

  // Protocol 2 takes lifecycle status from the server instead of stale root metadata.
  process.env.AFFINE_WS_JOIN_MODE = "batch";
  process.env.AFFINE_WS_PROTOCOL_VERSION = "2";
  process.env.AFFINE_WS_PROTOCOL_2_WRITES = "false";
  events.length = 0;
  lifecycle = [
    { docId: "new-page", timestamp: 10, lifecycle: null, lifecycleChangedAt: null },
    { docId: "deleted-page", timestamp: 11, lifecycle: "trashed", lifecycleChangedAt: 12 },
    { docId: "alpha", timestamp: 9, lifecycle: null, lifecycleChangedAt: null },
  ];
  assert.deepEqual(await discoverSearchDocuments(gql, workspaceId), {
    docIds: ["alpha", "new-page"], truncated: false,
  });
  assert.deepEqual(events, ["space:join-batch", "space:load-workspace-state"]);
  lifecycle.push(lifecycle[0]);
  await assert.rejects(discoverSearchDocuments(gql, workspaceId), { code: "workspace_search_discovery_unavailable" });
  console.log("Workspace search discovery tests passed.");
} finally {
  for (const socket of sockets.clients) socket.terminate();
  await Promise.all([
    new Promise(resolve => sockets.close(resolve)),
    new Promise(resolve => server.close(resolve)),
  ]);
}
