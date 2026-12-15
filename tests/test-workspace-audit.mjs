import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { WebSocketServer } from "ws";
import * as Y from "yjs";
import { auditWorkspace, inspectAuditPage } from "../dist/workspaceAudit.js";
import { ToolFailure } from "../dist/util/mcp.js";

const workspaceId = "audit-workspace";
const nativePageId = "source-doc";
const duplicatePageId = "duplicate-doc";
const deniedId = "denied-doc";
const missingId = "missing-doc";
const outsideId = "outside-doc";
const archivedId = "archived-doc";

function makePage(id, title, targets, padding = "", links = []) {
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
  const text = new Y.Text("Shared body " + padding);
  paragraph.set("prop:text", text);
  blocks.set(textId, paragraph);
  for (const pageId of targets) text.insert(text.length, " ", { reference: { type: "LinkedPage", pageId } });
  for (const link of links) text.insert(text.length, " link", { link });
  const update = Y.encodeStateAsUpdate(document);
  document.destroy();
  return update;
}

function makeInventory(ids = [nativePageId, duplicatePageId, deniedId, missingId, archivedId]) {
  const document = new Y.Doc();
  const pages = new Y.Array();
  document.getMap("meta").set("pages", pages);
  for (const docId of ids) {
    const page = new Y.Map();
    page.set("id", docId);
    if (docId === archivedId) {
      page.set("inTrash", false);
      page.set("trashDate", 100);
    }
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

const baseUrl = "https://affine.example/prefix";
const inline = inspectAuditPage(makePage("inline", "Root", [], "", [
  "/prefix/workspace/audit-workspace/local-page?mode=edgeless",
  "https://affine.example/prefix/workspace/audit-workspace/same-origin",
  "https://unrelated.example/prefix/workspace/audit-workspace/other-origin",
  "/prefix/workspace/other-workspace/other-page",
  "/prefix/workspace/audit-workspace/trash",
  "affine://doc/native-uri",
  "affine://affine.example/prefix/workspace/audit-workspace/desktop-link?mode=edgeless",
  "affine://unrelated.example/prefix/workspace/audit-workspace/other-desktop",
  "LinkedPage:plain-native-link",
]), { docId: "inline" }, { workspaceId, baseUrl });
assert.deepEqual([...inline.references], ["local-page", "same-origin", "native-uri", "desktop-link", "plain-native-link"]);

function linkedBlocks(useMaps) {
  const doc = new Y.Doc();
  const blocks = doc.getMap("blocks");
  const record = fields => useMaps ? new Y.Map(Object.entries(fields)) : fields;
  const columns = [
    record({ id: "related", type: "link" }),
    record({ id: "text", type: "rich-text" }),
    record({ id: "external", type: "link" }),
  ];
  const columnList = new Y.Array();
  if (useMaps) columnList.push(columns);
  blocks.set("page", new Y.Map([
    ["sys:flavour", "affine:page"], ["sys:children", ["database", "bookmark"]],
  ]));
  blocks.set("bookmark", new Y.Map([
    ["sys:flavour", "affine:bookmark"],
    ["prop:url", "/prefix/workspace/audit-workspace/bookmark-target?mode=edgeless#heading"],
  ]));
  blocks.set("database", new Y.Map([
    ["sys:flavour", "affine:database"], ["sys:children", ["row", "missing-row"]],
    ["prop:columns", useMaps ? columnList : columns],
    ["prop:cells", record({
      row: record({
        related: record({ value: "affine://doc/link-target" }),
        text: record({ value: "affine://doc/literal-text" }),
        external: record({ value: "https://elsewhere.example/prefix/workspace/audit-workspace/external" }),
        removed: record({ value: "affine://doc/removed-column" }),
      }),
      "missing-row": record({ related: record({ value: "affine://doc/missing-row-target" }) }),
      deleted: record({ related: record({ value: "affine://doc/deleted-row" }) }),
    })],
  ]));
  blocks.set("row", new Y.Map([["sys:flavour", "affine:paragraph"]]));
  const update = Y.encodeStateAsUpdate(doc);
  doc.destroy();
  return update;
}
for (const useMaps of [true, false]) {
  const page = inspectAuditPage(linkedBlocks(useMaps), { docId: "links" }, { workspaceId, baseUrl });
  assert.deepEqual([...page.references].sort(), ["bookmark-target", "link-target"]);
}

function surfacePage(populated) {
  const document = new Y.Doc();
  const blocks = document.getMap("blocks");
  blocks.set("page", new Y.Map([["sys:flavour", "affine:page"], ["sys:children", ["surface"]]]));
  const elements = new Y.Map();
  if (populated) elements.set("element", new Y.Map([["type", "shape"]]));
  blocks.set("surface", new Y.Map([
    ["sys:flavour", "affine:surface"],
    ["prop:elements", new Y.Map([["type", "$blocksuite:internal:native$"], ["value", elements]])],
  ]));
  const update = Y.encodeStateAsUpdate(document);
  document.destroy();
  return update;
}
assert.equal(inspectAuditPage(surfacePage(false), { docId: "empty" }).fingerprint, null);
assert.match(inspectAuditPage(surfacePage(true), { docId: "canvas" }).fingerprint, /^[a-f0-9]{64}$/);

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
let permissionFailure = false;
const gql = {
  async request(_query, variables) {
    if (variables.docId) {
      permissions.push(variables.docId);
      if (permissionFailure) throw new ToolFailure("Simulated permission outage", "upstream_unavailable");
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
  const detached = new Y.Doc();
  Y.applyUpdate(detached, makePage(nativePageId, "Detached reference", []));
  detached.getMap("blocks").set("detached", new Y.Map([
    ["sys:flavour", "affine:embed-linked-doc"], ["prop:pageId", outsideId],
  ]));
  assert.equal(inspectAuditPage(Y.encodeStateAsUpdate(detached), { docId: nativePageId }).references.size, 0);
  detached.destroy();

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

  permissionFailure = true;
  await assert.rejects(auditWorkspace(gql, { workspaceId, docIds: [nativePageId] }), { code: "upstream_unavailable" });
  permissionFailure = false;

  const first = await auditWorkspace(gql, { workspaceId, maxDocuments: 2 });
  assert.equal(first.coverage.nextOffset, 2);
  assert.equal(first.coverage.scope, "legacy_registered_inventory");
  const inventory = await auditWorkspace(gql, { workspaceId });
  assert.equal(observedLoads.includes(archivedId), false, "a stale false flag cannot make a trashed page active");
  assert.deepEqual(inventory.referenceIssues.find(row => row.sourceDocId === nativePageId)?.trashedTargetDocIds, [archivedId]);
  assert.equal(inventory.coverage.nextOffset, null);

  const prefix = "x".repeat(509);
  snapshots.set("long-title", makePage("long-title", prefix + "👩🏽‍💻 notes", []));
  const longTitle = await auditWorkspace(gql, { workspaceId, docIds: ["long-title"] });
  assert.equal(longTitle.documents[0].title, prefix + "…");

  const budgetIds = Array.from({ length: 8 }, (_, index) => `budget-${index}`);
  snapshots.set(workspaceId, makeInventory(budgetIds));
  const padding = "a".repeat(3_500_000);
  for (const docId of budgetIds.slice(1, 6)) {
    const links = docId === budgetIds[1] ? [budgetIds[5], budgetIds[7], outsideId] : [];
    snapshots.set(docId, makePage(docId, "Budget", links, padding));
  }
  snapshots.set(budgetIds[6], Buffer.alloc(4 * 1024 * 1024 + 1));
  snapshots.set(budgetIds[7], makePage(budgetIds[7], "Last", []));
  const budgetPage = await auditWorkspace(gql, { workspaceId, offset: 1 });
  assert.equal(budgetPage.coverage.truncated, true);
  assert.equal(budgetPage.coverage.scannedDocuments, 4);
  assert.equal(budgetPage.coverage.nextOffset, 5, "resume on the first page that did not fit");
  assert.deepEqual(budgetPage.referenceIssues, [{
    sourceDocId: budgetIds[1], brokenTargetDocIds: [], trashedTargetDocIds: [],
    unreadableTargets: 0, outsideScopeTargets: 1, unscannedTargets: 2,
  }], "targets beyond the byte budget have no read verdict");
  assert.equal(observedLoads.at(-1), budgetIds[5]);
  observedLoads.length = 0;
  const remainder = await auditWorkspace(gql, { workspaceId, offset: budgetPage.coverage.nextOffset });
  assert.deepEqual(observedLoads, [workspaceId, ...budgetIds.slice(5)]);
  assert.equal(remainder.coverage.scannedDocuments, 2);
  assert.equal(remainder.coverage.skippedDocuments, 1, "advance past a single oversized unreadable page");
  assert.equal(remainder.coverage.nextOffset, null);

  const controller = new AbortController();
  let startedPermission;
  const permissionStarted = new Promise(resolve => { startedPermission = resolve; });
  let observedPermissionAbort = false;
  observedLoads.length = 0;
  const slowPermissionAudit = auditWorkspace({
    ...gql,
    async request(query, variables, signal) {
      if (variables.docId !== nativePageId) return gql.request(query, variables);
      assert.ok(signal);
      startedPermission();
      return new Promise(resolve => {
        signal.addEventListener("abort", () => {
          observedPermissionAbort = true;
          resolve({ workspace: { id: workspaceId, pageMeta: null } });
        }, { once: true });
      });
    },
  }, { workspaceId, docIds: [nativePageId] }, controller.signal);
  await permissionStarted;
  const cancellation = new Error("audit cancellation fixture");
  controller.abort(cancellation);
  await assert.rejects(slowPermissionAudit, error => error === cancellation);
  assert.equal(observedPermissionAbort, true);
  assert.deepEqual(observedLoads, []);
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
