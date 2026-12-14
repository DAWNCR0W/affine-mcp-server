import "./require-destructive-test-safety.mjs";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import * as Y from "yjs";
import { WebSocketServer } from "ws";
import { z } from "zod/v3";

process.env.AFFINE_WS_JOIN_MODE = "auto";
process.env.AFFINE_WS_PROTOCOL_VERSION = "2";
process.env.AFFINE_WS_PROTOCOL_2_WRITES = "true";
process.env.AFFINE_WS_ACK_TIMEOUT_MS = "200";
const { registerDocTools } = await import("../dist/tools/docs.js");
const { toolOutputSchemaFor } = await import("../dist/toolOutputSchemas.js");
const { coordinateTool } = await import("../dist/toolCoordination.js");

const workspaceId = "synthetic-lifecycle-workspace";
const root = new Y.Doc();
const pages = new Y.Array();
root.getMap("meta").set("pages", pages);
pages.push([new Y.Map([["id", "stale-legacy-doc"], ["title", "Stale lifecycle title"]])]);
const initialRoot = Y.encodeStateAsUpdate(root);
const docs = new Map();
const events = [];
let time = 100;
let createAck = "normal";
let createReadback = "normal";
let retainDeletedBytes = false;
let failedPostDeleteRead = false;
let unavailableReadId;
let trashAckUncertain = false;
let ignoreTrashWrite = false;
let protocol1Lists = 0;
let absentDocError = { name: "DOC_NOT_FOUND", message: "Not found" };
let contradictoryAbsenceData;

const dependent = new Y.Doc();
dependent.getMap("fixture").set("base", true);
const beforeEdit = Y.encodeStateVector(dependent);
dependent.getMap("fixture").set("delta", true);
const deltaWithoutBase = Y.encodeStateAsUpdate(dependent, beforeEdit);
dependent.destroy();

const server = createServer((request, response) => {
  assert.equal(request.url, "/info");
  response.setHeader("Content-Type", "application/json");
  response.end(JSON.stringify({ compatibility: "0.27.5-beta.6" }));
});
const sockets = new WebSocketServer({ server });
sockets.on("connection", socket => {
  socket.send('0{"sid":"lifecycle-fixture","upgrades":[],"pingInterval":25000,"pingTimeout":20000,"maxPayload":1000000}');
  socket.on("message", message => {
    const packet = String(message);
    if (packet === "2") { socket.send("3"); return; }
    if (packet.startsWith("40")) { socket.send('40{"sid":"lifecycle-fixture"}'); return; }
    if (!packet.startsWith("42")) return;
    const start = packet.indexOf("[");
    const [event, params] = JSON.parse(packet.slice(start));
    events.push({ event, params });
    let ack;
    if (event === "space:join") {
      ack = { data: { success: true } };
    } else if (event === "space:join-batch") {
      assert.equal(params.protocolVersion, 2);
      ack = { data: { clientId: "fixture", success: true, protocolVersion: 2 } };
    } else if (event === "space:load-workspace-state") {
      ack = { data: {
        docs: [...docs].filter(([, item]) => !item.deleted).map(([docId, item]) => ({
          docId, timestamp: item.timestamp, lifecycle: item.lifecycle, lifecycleChangedAt: item.lifecycleChangedAt,
        })),
        clocks: {},
      } };
    } else if (event === "space:load-doc") {
      if (params.docId === unavailableReadId) return;
      const state = docs.get(params.docId);
      const doc = params.docId === workspaceId ? root : state?.doc;
      const snapshot = doc ? Y.encodeStateAsUpdate(doc) : undefined;
      const update = snapshot && state?.incomplete ? Y.mergeUpdates([snapshot, deltaWithoutBase]) : snapshot;
      ack = update ? { data: { missing: Buffer.from(update).toString("base64") } }
        : { error: absentDocError, ...(contradictoryAbsenceData && { data: contradictoryAbsenceData }) };
    } else if (event === "space:push-doc-update") {
      assert.notEqual(params.docId, workspaceId, "protocol 2 must not write legacy root metadata");
      const created = params.intent === "create";
      assert.equal(docs.has(params.docId), !created);
      if (created && createAck !== "missing") {
        docs.set(params.docId, {
          doc: new Y.Doc(), lifecycle: null, lifecycleChangedAt: null, timestamp: 0,
          incomplete: createReadback === "incomplete",
        });
      }
      if (docs.has(params.docId)) {
        const state = docs.get(params.docId);
        Y.applyUpdate(state.doc, Buffer.from(params.update, "base64"));
        if (created && createReadback === "removed-page") {
          const blocks = state.doc.getMap("blocks");
          const page = [...blocks].find(([, block]) => block.get("sys:flavour") === "affine:page");
          assert.ok(page);
          blocks.delete(page[0]);
        }
        state.timestamp = ++time;
      }
      ack = created && createAck !== "normal" ? { data: {} }
        : { data: { accepted: true, created, timestamp: time } };
    } else if (event === "space:doc-lifecycle") {
      const state = docs.get(params.docId);
      assert.ok(state);
      const timestamp = ++time;
      if (params.lifecycle === "delete") {
        assert.equal(params.physicalDocId, params.docId);
        if (retainDeletedBytes) state.deleted = true;
        else { state.doc.destroy(); docs.delete(params.docId); }
        if (failedPostDeleteRead) unavailableReadId = params.docId;
        ack = { data: { timestamp, deletedDocIds: [params.docId] } };
      } else {
        if (!ignoreTrashWrite) {
          state.lifecycle = params.lifecycle === "trash" ? "trashed" : null;
          state.lifecycleChangedAt = timestamp;
        }
        ack = trashAckUncertain ? { data: {} } : { data: { timestamp } };
      }
    } else {
      assert.fail(`Unexpected socket event ${event}`);
    }
    socket.send(`43${packet.slice(2, start)}${JSON.stringify([ack])}`);
  });
});

await new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(0, "127.0.0.1", resolve);
});
const endpoint = `http://127.0.0.1:${server.address().port}/graphql`;
const gql = {
  async getConnectionAuth() { return { endpoint }; },
  async request() {
    assert.equal(process.env.AFFINE_WS_JOIN_MODE, "legacy");
    protocol1Lists++;
    return {
      workspace: { docs: {
        totalCount: 1,
        pageInfo: { hasNextPage: false, endCursor: "legacy" },
        edges: [{ cursor: "legacy", node: { id: "stale-legacy-doc", title: "GraphQL title" } }],
      } },
    };
  },
};
const handlers = new Map();
registerDocTools({
  registerTool(name, definition, handler) {
    handlers.set(name, coordinateTool(name, definition.inputSchema, handler, { gql, endpoint, workspaceId }));
  },
}, gql, { workspaceId });
async function call(name, params = {}) {
  const { inputSchema, handler } = handlers.get(name);
  const result = await handler(z.object(inputSchema).parse(params), {});
  assert.equal(toolOutputSchemaFor(name).safeParse(result.structuredContent).success, true,
    `${name}: ${JSON.stringify(result.structuredContent)}`);
  return result.structuredContent;
}
const lifetimeChanges = () => events.filter(({ event }) => event === "space:doc-lifecycle").length;
const creates = () => events.filter(({ event, params }) => event === "space:push-doc-update" && params.intent === "create").length;

try {
  const created = await call("create_doc", { title: "Lifecycle title", content: "Initial content" });
  assert.equal(created.ok, true);
  const docId = created.docId;
  assert.equal(creates(), 1);
  await assert.rejects(call("create_doc", { title: "Unsupported placement", folderId: "folder" }), {
    code: "sync_protocol_unsupported",
  });
  assert.equal(creates(), 1);
  assert.equal((await call("list_docs")).edges[0].node.title, "Lifecycle title");
  const readable = await call("create_doc", { title: "Readable peer" });
  const overflowIds = Array.from({ length: 8 }, (_, index) => `title-budget-${index}`);
  const readableSnapshot = Y.encodeStateAsUpdate(docs.get(readable.docId).doc);
  for (const id of overflowIds) {
    const doc = new Y.Doc();
    Y.applyUpdate(doc, readableSnapshot);
    docs.set(id, { doc, lifecycle: null, lifecycleChangedAt: null, timestamp: ++time });
  }
  unavailableReadId = docId;
  const firstTitleEvent = events.length;
  const titles = await call("list_docs");
  assert.equal(titles.totalCount, 2 + overflowIds.length);
  assert.equal(titles.edges.find(edge => edge.node.id === docId)?.node.title, null);
  assert.equal(titles.edges.find(edge => edge.node.id === readable.docId)?.node.title, "Readable peer");
  for (const id of overflowIds.slice(6)) {
    assert.equal(titles.edges.find(edge => edge.node.id === id)?.node.title, null);
    assert.ok(!events.slice(firstTitleEvent).some(({ event, params }) => event === "space:load-doc" && params.docId === id),
      "the budget must stop a second batch after a stalled read");
  }
  for (const id of overflowIds) {
    docs.get(id).doc.destroy();
    docs.delete(id);
  }
  unavailableReadId = undefined;
  process.env.AFFINE_WS_JOIN_MODE = "legacy";
  try {
    assert.equal((await call("list_docs")).edges[0].node.id, "stale-legacy-doc");
    assert.equal(protocol1Lists, 1);
  } finally {
    process.env.AFFINE_WS_JOIN_MODE = "auto";
  }
  // Restore the single-document test scope without issuing a second lifecycle write.
  docs.get(readable.docId).doc.destroy();
  docs.delete(readable.docId);
  assert.deepEqual((await call("search_docs", { query: "lifecycle", view: "compact" })).results, [
    { docId, title: "Lifecycle title", inTrash: false },
  ]);
  assert.equal((await call("find_doc_by_title", { title: "Lifecycle title" })).matches[0].id, docId);
  assert.equal(typeof (await call("append_block", { docId, type: "paragraph", text: "Additional content" })).blockId, "string");

  trashAckUncertain = true;
  const trashed = await call("trash_doc", { docId });
  assert.equal(trashed.inTrash, true);
  assert.equal(trashed.readBackVerified, true);
  assert.equal((await call("list_docs")).edges[0].node.inTrash, true);
  assert.equal((await call("trash_doc", { docId })).status, "already_trashed");
  assert.equal(lifetimeChanges(), 1);
  assert.equal((await call("restore_doc", { docId })).status, "restored");
  trashAckUncertain = false;
  assert.equal((await call("restore_doc", { docId })).status, "already_active");
  assert.equal(lifetimeChanges(), 2);
  await assert.rejects(call("delete_doc", { docId, confirmDocId: "other" }), /confirm/i);
  assert.equal((await call("delete_doc", {
    docId, confirmDocId: docId, expectedRevision: "1".repeat(64),
  })).code, "STALE_DOCUMENT_REVISION");
  assert.equal(lifetimeChanges(), 2);

  const { revision } = await call("get_doc_revision", { docId });
  absentDocError = { code: "DOC_NOT_FOUND", message: "Not found" };
  const removed = await call("delete_doc", { docId, confirmDocId: docId, expectedRevision: revision });
  assert.equal(removed.contentAbsenceVerified, true);
  assert.equal(removed.absenceEvidence, "doc_not_found");
  assert.equal((await call("list_docs")).totalCount, 0);
  assert.equal((await call("delete_doc", { docId, confirmDocId: docId })).status, "already_absent");
  assert.equal(lifetimeChanges(), 3);
  absentDocError = { name: "DOC_NOT_FOUND", message: "Not found" };

  createAck = "uncertain";
  const recovered = await call("create_doc", { title: "Recover this creation" });
  assert.equal(recovered.ok, true);
  assert.equal(creates(), 3);
  const operationsBeforeIgnoredTrash = lifetimeChanges();
  trashAckUncertain = true;
  ignoreTrashWrite = true;
  const ignoredTrash = await call("trash_doc", { docId: recovered.docId });
  assert.equal(ignoredTrash.ok, false);
  assert.equal(ignoredTrash.causeCode, "write_ack_uncertain");
  assert.equal(lifetimeChanges(), operationsBeforeIgnoredTrash + 1);
  ignoreTrashWrite = false;
  trashAckUncertain = false;
  retainDeletedBytes = true;
  const partial = await call("delete_doc", { docId: recovered.docId, confirmDocId: recovered.docId });
  assert.equal(partial.status, "partial");
  assert.equal(partial.contentAbsenceVerified, false);
  assert.equal(partial.metadataRemoved, true);
  assert.equal(lifetimeChanges(), operationsBeforeIgnoredTrash + 2);

  retainDeletedBytes = false;
  createAck = "normal";
  const stalled = await call("create_doc", { title: "Delete readback timed out" });
  failedPostDeleteRead = true;
  const unverified = await call("delete_doc", { docId: stalled.docId, confirmDocId: stalled.docId });
  failedPostDeleteRead = false;
  unavailableReadId = undefined;
  assert.equal(unverified.status, "partial");
  assert.equal(unverified.contentDeleteAcknowledged, true);
  assert.equal(unverified.contentAbsenceVerified, false);
  assert.equal(unverified.metadataRemoved, true);

  createAck = "normal";
  const denied = await call("create_doc", { title: "Committed tombstone" });
  absentDocError = {
    name: "DOC_ACTION_DENIED",
    data: { action: "Doc.Read", spaceId: workspaceId, docId: denied.docId },
    message: `You do not have permission to perform Doc.Read action on doc ${denied.docId}.`,
  };
  const committed = await call("delete_doc", { docId: denied.docId, confirmDocId: denied.docId });
  assert.equal(committed.status, "deleted");
  assert.equal(committed.absenceEvidence, "lifecycle_commit_and_inventory");
  assert.equal(committed.contentAbsenceVerified, true);
  assert.equal(committed.metadataRemoved, true);
  assert.equal(committed.contentDeleteAcknowledged, true);

  const unrelated = await call("create_doc", { title: "Unrelated denial" });
  const deniedOther = await call("delete_doc", { docId: unrelated.docId, confirmDocId: unrelated.docId });
  assert.equal(deniedOther.status, "partial");
  assert.equal(deniedOther.contentAbsenceVerified, false);
  assert.equal(deniedOther.absenceEvidence, undefined);
  const wrongScope = await call("create_doc", { title: "Unexpected permission scope" });
  absentDocError.data = { action: "Doc.Read", spaceId: "other-workspace", docId: wrongScope.docId };
  const deniedScope = await call("delete_doc", { docId: wrongScope.docId, confirmDocId: wrongScope.docId });
  assert.equal(deniedScope.status, "partial");
  assert.equal(deniedScope.contentAbsenceVerified, false);
  absentDocError = { name: "DOC_NOT_FOUND", message: "Not found" };

  const markdown = await call("create_doc_from_markdown", { markdown: "# Native Markdown\n\nBody text" });
  assert.equal(markdown.ok, true);
  assert.equal((await call("find_doc_by_title", { title: "Native Markdown" })).matches[0].id, markdown.docId);

  createAck = "missing";
  const uncertain = await call("create_doc", { title: "Unconfirmed creation" });
  assert.equal(uncertain.status, "uncertain");
  assert.equal(uncertain.retryable, false);
  assert.equal(typeof uncertain.docId, "string");
  assert.equal(creates(), 9);

  createAck = "normal";
  for (const mode of ["incomplete", "removed-page"]) {
    createReadback = mode;
    const unconfirmed = await call("create_doc", { title: `Cannot confirm ${mode}` });
    assert.equal(unconfirmed.code, "DOCUMENT_CREATE_UNCERTAIN");
    assert.equal(unconfirmed.contentPersisted, null);
    assert.equal(unconfirmed.metadataPersisted, true);
    assert.equal(unconfirmed.retryable, false);
    assert.ok(docs.has(unconfirmed.docId));
  }
  assert.equal(creates(), 11);

  createReadback = undefined;
  const contradictory = await call("create_doc", { title: "Contradictory deletion readback" });
  contradictoryAbsenceData = { missing: "AAA=", timestamp: 100 };
  const ambiguous = await call("delete_doc", { docId: contradictory.docId, confirmDocId: contradictory.docId });
  assert.equal(ambiguous.status, "partial");
  assert.equal(ambiguous.contentDeleteAcknowledged, true);
  assert.equal(ambiguous.contentAbsenceVerified, false);
  assert.equal(ambiguous.absenceEvidence, undefined);
  await assert.rejects(
    call("delete_doc", { docId: contradictory.docId, confirmDocId: contradictory.docId }),
    { code: "document_not_found" },
    "contradictory errors cannot prove a document is already absent",
  );
  assert.deepEqual(Y.encodeStateAsUpdate(root), initialRoot);
  console.log("PASS: lifecycle-native creation, inventory discovery, trash/restore and verified deletion");
} finally {
  for (const socket of sockets.clients) socket.terminate();
  await new Promise(resolve => sockets.close(resolve));
  await new Promise(resolve => server.close(resolve));
  for (const state of docs.values()) state.doc.destroy();
  root.destroy();
}
