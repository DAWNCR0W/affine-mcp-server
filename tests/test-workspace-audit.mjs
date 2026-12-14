import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { WebSocketServer } from "ws";
import * as Y from "yjs";
import { auditWorkspace, inspectAuditPage } from "../dist/workspaceAudit.js";

const workspaceId = "audit-workspace";
const nativePageId = "source-doc";
const duplicatePageId = "duplicate-doc";
const deniedId = "denied-doc";
const missingId = "missing-doc";
const outsideId = "outside-doc";
const archivedId = "archived-doc";

function makePage(id, title, targets) {
  const document = new Y.Doc();
  const blocks = document.getMap("blocks");
  const root = new Y.Map();
  root.set("sys:flavour", "affine:page");
  root.set("prop:title", new Y.Text(title));
  const textId = id + "-text";
  root.set("sys:children", [textId]);
  blocks.set(id, root);
  const paragraph = new Y.Map();
  paragraph.set("sys:flavour", "affine:paragraph");
  const text = new Y.Text("Shared body ");
  paragraph.set("prop:text", text);
  blocks.set(textId, paragraph);
  for (const pageId of targets) text.insert(text.length, " ", { reference: { type: "LinkedPage", pageId } });
  const update = Y.encodeStateAsUpdate(document);
  document.destroy();
  return update;
}

function makeInventory() {
  const document = new Y.Doc();
  const pages = new Y.Array();
  document.getMap("meta").set("pages", pages);
  for (const docId of [nativePageId, duplicatePageId, deniedId, missingId, archivedId]) {
    const page = new Y.Map();
    page.set("id", docId);
    if (docId === archivedId) page.set("trashDate", 100);
    pages.push([page]);
  }
  const update = Y.encodeStateAsUpdate(document);
  document.destroy();
  return update;
}

const targets = [duplicatePageId, deniedId, missingId, outsideId, archivedId];
const sourceUpdate = makePage(nativePageId, "　Ｓhared   Notes　", targets);
const duplicateUpdate = makePage(duplicatePageId, "shared notes", targets);
const source = inspectAuditPage(sourceUpdate, { docId: nativePageId });
const duplicate = inspectAuditPage(duplicateUpdate, { docId: duplicatePageId });
const different = inspectAuditPage(makePage("different", "shared notes", []), { docId: "different" });
assert.deepEqual([...source.references], targets);
assert.match(source.fingerprint, /^[a-f0-9]{64}$/);
assert.equal(source.fingerprint, duplicate.fingerprint, "block IDs and page title are not body content");
assert.notEqual(source.fingerprint, different.fingerprint, "linked content participates in body fingerprints");

const snapshots = new Map([
  [nativePageId, sourceUpdate],
  [duplicatePageId, duplicateUpdate],
  [workspaceId, makeInventory()],
]);
const observedLoads = [];
const permissions = [];
const http = createServer((req, res) => {
  if (req.url !== "/info") return res.writeHead(404).end();
  res.writeHead(200, { "Content-Type": "application/json" });
  return res.end(JSON.stringify({ compatibility: "0.27.4" }));
});
const sockets = new WebSocketServer({ server: http });
sockets.on("connection", peer => {
  peer.send('0{"sid":"audit-fixture","upgrades":[],"pingInterval":25000,"pingTimeout":20000,"maxPayload":1000000}');
  peer.on("message", data => {
    const message = data.toString();
    if (message === "40") return peer.send('40{"sid":"audit-socket"}');
    const match = /^42(\d+)(\[.*)$/.exec(message);
    if (!match) return;
    const [event, vars] = JSON.parse(match[2]);
    const ack = value => peer.send(`43${match[1]}${JSON.stringify([value])}`);
    if (event === "space:join") return ack({ data: { success: true } });
    if (event !== "space:load-doc") return;
    observedLoads.push(vars.docId);
    const update = snapshots.get(vars.docId);
    if (!update) return ack({ error: { name: "DOC_NOT_FOUND" } });
    ack({ data: { missing: Buffer.from(update).toString("base64"), timestamp: 1 } });
  });
});
http.listen(0, "127.0.0.1");
await once(http, "listening");
const gql = {
  async request(_query, variables) {
    if (variables.docId) {
      permissions.push(variables.docId);
      return { workspace: {
        id: workspaceId,
        pageMeta: variables.docId === deniedId ? null : { __typename: "WorkspaceDocMeta" },
      } };
    }
    return { workspace: { id: workspaceId } };
  },
  async getConnectionAuth() {
    return { endpoint: `http://127.0.0.1:${http.address().port}/graphql`, cookie: "", bearer: "" };
  },
};
const previousMode = process.env.AFFINE_WS_JOIN_MODE;
const previousProtocol = process.env.AFFINE_WS_PROTOCOL_VERSION;
process.env.AFFINE_WS_JOIN_MODE = "legacy";
process.env.AFFINE_WS_PROTOCOL_VERSION = "1";
try {
  const selection = [nativePageId, duplicatePageId, deniedId, missingId];
  const result = await auditWorkspace(gql, { workspaceId, docIds: selection });
  assert.deepEqual(observedLoads, [nativePageId, duplicatePageId, missingId], "unverified sources and outside targets must never be loaded");
  assert.deepEqual(permissions, selection);
  assert.deepEqual(result.coverage, {
    scope: "selected_documents", requestedDocuments: 4, scannedDocuments: 2, skippedDocuments: 2,
    nextOffset: null, truncated: false, backlinkScope: "audited_documents",
  });
  assert.deepEqual(result.duplicateTitles, [{ normalizedTitle: "shared notes", docIds: [nativePageId, duplicatePageId] }]);
  assert.deepEqual(result.duplicateContent, [{ sha256: source.fingerprint, docIds: [nativePageId, duplicatePageId] }]);
  assert.deepEqual(result.incomingBacklinks[1], { docId: duplicatePageId, sourceDocIds: [nativePageId] });
  assert.deepEqual(result.orphanCandidates, [{ docId: nativePageId, reason: "no_incoming_links_from_audited_documents" }]);
  assert.deepEqual(result.referenceIssues[0], {
    sourceDocId: nativePageId, brokenTargetDocIds: [missingId], trashedTargetDocIds: [],
    unreadableTargets: 1, outsideScopeTargets: 2,
  });
  assert(!JSON.stringify(result).includes(deniedId) && !JSON.stringify(result).includes(outsideId));

  const first = await auditWorkspace(gql, { workspaceId, maxDocuments: 2 });
  assert.equal(first.coverage.nextOffset, 2);
  assert.equal(first.coverage.scope, "legacy_registered_inventory");
  const inventory = await auditWorkspace(gql, { workspaceId });
  assert.deepEqual(inventory.referenceIssues.find(row => row.sourceDocId === nativePageId)?.trashedTargetDocIds, [archivedId]);
  assert.equal(inventory.coverage.nextOffset, null);
  await assert.rejects(
    auditWorkspace(gql, { workspaceId, docIds: [nativePageId], offset: 1 }),
    error => error?.code === "invalid_arguments",
  );
} finally {
  if (previousMode === undefined) delete process.env.AFFINE_WS_JOIN_MODE;
  else process.env.AFFINE_WS_JOIN_MODE = previousMode;
  if (previousProtocol === undefined) delete process.env.AFFINE_WS_PROTOCOL_VERSION;
  else process.env.AFFINE_WS_PROTOCOL_VERSION = previousProtocol;
  for (const peer of sockets.clients) peer.terminate();
  await new Promise(resolve => sockets.close(resolve));
  await new Promise(resolve => http.close(resolve));
}

console.log("Workspace audit detects readable duplicates and references without exposing unreadable or out-of-scope IDs.");
