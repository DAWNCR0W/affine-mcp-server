#!/usr/bin/env node
import { testTempPath } from "./require-destructive-test-safety.mjs";

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";

import * as Y from "yjs";
import { WebSocketServer } from "ws";

// ws.js reads this value when it is imported. Keep the forced recovery test fast.
process.env.AFFINE_WS_CONNECT_TIMEOUT_MS = "1000";
process.env.AFFINE_WS_ACK_TIMEOUT_MS = "1000";

const { registerDocTools } = await import("../dist/tools/docs.js");
const { registerWorkspaceTools } = await import("../dist/tools/workspaces.js");
const { registerPropertyTools } = await import("../dist/tools/properties.js");
const { registerOrganizeTools } = await import("../dist/tools/organize.js");
const { registerIconTools } = await import("../dist/tools/icons.js");
const { createOperationRegistry } = await import("../dist/operations.js");
const { coordinateTool } = await import("../dist/toolCoordination.js");
const { buildMultipartHeaders } = await import("../dist/util/multipart.js");

class ToolRegistry {
  tools = new Map();

  registerTool(name, definition, handler) {
    this.tools.set(name, { definition, handler });
  }
}

function parseResult(result) {
  return result?.structuredContent ?? JSON.parse(result?.content?.[0]?.text || "null");
}

async function testSharingAcknowledgements() {
  const registry = new ToolRegistry();
  let reply;
  registerDocTools(registry, { request: async () => reply }, { workspaceId: "team" });
  const target = { workspaceId: "team", id: "page" };
  const options = { docId: target.id };
  const metadata = registry.tools.get("get_doc").handler;
  reply = { workspace: { doc: null } };
  assert.equal(parseResult(await metadata(options)).value, null);
  reply = { workspace: { doc: { ...target, workspaceId: "another" } } };
  await assert.rejects(metadata(options), { code: "doc_metadata_unconfirmed" });
  for (const [name, field, published] of [
    ["publish_doc", "publishDoc", true], ["revoke_doc", "revokePublicDoc", false],
  ]) {
    const invoke = registry.tools.get(name).handler;
    const args = published ? { ...options, mode: "Edgeless" } : options;
    const correct = { ...target, public: published, ...(published ? { mode: args.mode } : {}) };
    for (const bad of [null, undefined, {}, { ...correct, id: "other" }, { ...correct, workspaceId: "another" },
      { ...correct, public: !published }, ...(published ? [{ ...correct, mode: "Page" }] : [])]) {
      reply = { [field]: bad };
      await assert.rejects(invoke(args), { code: "doc_sharing_unconfirmed" });
    }
    reply = { [field]: correct };
    const result = parseResult(await invoke(args));
    assert.equal(result.ok, true);
    assert.equal(result.public, published);
    assert.equal(result.docId, target.id);
  }
}

await testSharingAcknowledgements();

function encodeWorkspaceRoot(pages) {
  const doc = new Y.Doc();
  const meta = doc.getMap("meta");
  const pageArray = new Y.Array();
  for (const page of pages) {
    const entry = new Y.Map();
    entry.set("id", page.id);
    entry.set("title", page.title);
    entry.set("createDate", page.createDate ?? 1);
    if (page.updatedDate !== undefined) entry.set("updatedDate", page.updatedDate);
    if (page.tags) {
      const tags = new Y.Array();
      tags.push(page.tags);
      entry.set("tags", tags);
    }
    for (const key of ["trash", "inTrash", "trashDate"]) {
      if (page[key] !== undefined) entry.set(key, page[key]);
    }
    pageArray.push([entry]);
  }
  meta.set("pages", pageArray);
  return Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64");
}

function emptyWorkspaceRoot() {
  return Buffer.from(Y.encodeStateAsUpdate(new Y.Doc())).toString("base64");
}

function encodePropertyRecords(records) {
  const doc = new Y.Doc();
  try {
    for (const [id, values] of Object.entries(records)) {
      for (const [key, value] of Object.entries(values)) doc.getMap(id).set(key, value);
    }
    return Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64");
  } finally { doc.destroy(); }
}

function encodeDocBlocks(entries) {
  const doc = new Y.Doc();
  try {
    const blocks = doc.getMap("blocks");
    doc.transact(() => {
      for (const [id, { flavour = "affine:paragraph", children, parentId, pageId, text }] of entries) {
        const block = new Y.Map();
        block.set("sys:id", id);
        block.set("sys:flavour", flavour);
        block.set("sys:parent", parentId ?? null);
        if (children) block.set("sys:children", Y.Array.from(children));
        if (pageId) block.set("prop:pageId", pageId);
        if (text !== undefined) block.set("prop:text", text);
        blocks.set(id, block);
      }
    });
    return Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64");
  } finally { doc.destroy(); }
}

function readPropertyRecords(snapshot) {
  const doc = new Y.Doc();
  try {
    if (snapshot) Y.applyUpdate(doc, Buffer.from(snapshot, "base64"));
    return Object.fromEntries([...doc.share.keys()].map(id => [id, doc.getMap(id).toJSON()]));
  } finally { doc.destroy(); }
}

async function createRealtimeFixture({ workspaceId = "workspace-ux", rootSnapshot, listDocsResponse } = {}) {
  let currentRootSnapshot = rootSnapshot;
  const documentSnapshots = new Map();
  const documentLoadErrors = new Map();
  const explicitMissing = new Map();
  const documentLoads = [];
  let pushMode = "success";
  let pushSnapshotOverride;
  let pushCount = 0;
  let connectionCount = 0;
  let currentUser = { id: "row-creator-A" };
  let currentUserQueries = 0;
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });

  wss.on("connection", socket => {
    connectionCount += 1;
    socket.send(`0${JSON.stringify({
      sid: "engine-ux",
      upgrades: [],
      pingInterval: 25_000,
      pingTimeout: 20_000,
      maxPayload: 1_000_000,
    })}`);

    socket.on("message", message => {
      const packet = String(message);
      if (packet === "2") {
        socket.send("3");
        return;
      }
      if (packet.startsWith("40")) {
        socket.send(`40${JSON.stringify({ sid: "socket-ux" })}`);
        return;
      }
      if (!packet.startsWith("42")) return;

      const dataStart = packet.indexOf("[");
      if (dataStart < 0) return;
      const ackId = packet.slice(2, dataStart);
      const data = JSON.parse(packet.slice(dataStart));
      const event = data[0];
      const payload = data[1] || {};
      if (event === "space:join") {
        socket.send(`43${ackId}[]`);
        return;
      }
      if (event === "space:push-doc-update") {
        pushCount += 1;
        if (pushMode !== "error") {
          const doc = new Y.Doc();
          try {
            const snapshot = payload.docId === workspaceId ? currentRootSnapshot : documentSnapshots.get(payload.docId);
            if (snapshot) Y.applyUpdate(doc, Buffer.from(snapshot, "base64"));
            Y.applyUpdate(doc, Buffer.from(payload.update, "base64"));
            const updated = pushSnapshotOverride ?? Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64");
            if (payload.docId === workspaceId) currentRootSnapshot = updated;
            else documentSnapshots.set(payload.docId, updated);
          } finally { doc.destroy(); }
        }
        const ack = pushMode === "success"
          ? { data: { accepted: true, timestamp: 2 } }
          : pushMode === "unconfirmed" ? { data: { timestamp: 2 } }
          : { error: { name: "SYNC_FAILED", message: "journal write acknowledgement failed" } };
        socket.send(`43${ackId}${JSON.stringify([ack])}`);
        return;
      }
      if (event !== "space:load-doc") return;

      documentLoads.push(payload.docId);
      const readError = documentLoadErrors.get(payload.docId);
      if (readError) {
        socket.send(`43${ackId}${JSON.stringify([{ error: readError }])}`);
        return;
      }
      const snapshot = payload.docId === workspaceId
        ? currentRootSnapshot
        : documentSnapshots.get(payload.docId);
      const loaded = snapshot === undefined ? {} : { missing: snapshot };
      if (snapshot !== undefined && explicitMissing.get(payload.docId)) loaded.notFound = true;
      const ack = snapshot === undefined && explicitMissing.has(payload.docId)
        ? { error: { name: "DOC_NOT_FOUND", message: "Document does not exist" } } : { data: loaded };
      socket.send(`43${ackId}${JSON.stringify([ack])}`);
    });
  });

  await new Promise((resolve, reject) => {
    wss.once("listening", resolve);
    wss.once("error", reject);
  });
  const address = wss.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const endpoint = `http://127.0.0.1:${port}/api/graphql`;
  const gql = {
    endpoint,
    baseUrl: "https://affine.example/custom-base",
    async getConnectionAuth() {
      return { endpoint, cookie: "", bearer: "", headers: {} };
    },
    async request(query) {
      if (query.includes("query ListDocs")) return listDocsResponse;
      assert.match(query, /currentUser\s*\{\s*id\s*\}/);
      currentUserQueries += 1;
      if (currentUser instanceof Error) throw currentUser;
      return { currentUser };
    },
  };
  const registry = new ToolRegistry();
  registerDocTools(registry, gql, { workspaceId });
  registerPropertyTools(registry, gql, { workspaceId });
  registerOrganizeTools(registry, gql, { workspaceId });
  registerIconTools(registry, gql, { workspaceId });

  return {
    registry,
    endpoint,
    documentLoads,
    get rootSnapshot() { return currentRootSnapshot; },
    setRootSnapshot(snapshot) {
      currentRootSnapshot = snapshot;
    },
    setDocumentSnapshot(docId, snapshot) {
      documentSnapshots.set(docId, snapshot);
    },
    setDocumentLoadError(docId, error) {
      if (error) documentLoadErrors.set(docId, error);
      else documentLoadErrors.delete(docId);
    },
    documentSnapshot(docId) {
      return documentSnapshots.get(docId);
    },
    requireExplicitMissing(docId, { conflictWithContent = false } = {}) {
      explicitMissing.set(docId, conflictWithContent);
    },
    setCurrentUser(value) {
      currentUser = value;
    },
    setPushMode(mode) {
      pushMode = mode;
    },
    setPushSnapshotOverride(snapshot) {
      pushSnapshotOverride = snapshot;
    },
    get pushCount() { return pushCount; },
    get connectionCount() { return connectionCount; },
    get currentUserQueries() { return currentUserQueries; },
    async close() {
      for (const client of wss.clients) client.terminate();
      await new Promise(resolve => wss.close(resolve));
    },
  };
}

async function testMissingAndEmptyWorkspaceRoots() {
  const fixture = await createRealtimeFixture();
  const affected = [
    ["list_tags", { workspaceId: "workspace-ux" }],
    ["search_docs", { workspaceId: "workspace-ux", query: "Task" }],
    ["find_doc_by_title", { workspaceId: "workspace-ux", title: "Task" }],
    ["list_docs_by_tag", { workspaceId: "workspace-ux", tag: "urgent" }],
    ["list_workspace_tree", { workspaceId: "workspace-ux" }],
    ["get_orphan_docs", { workspaceId: "workspace-ux" }],
    ["list_children", { workspaceId: "workspace-ux", docId: "doc-1" }],
  ];

  try {
    for (const [name, args] of affected) {
      await assert.rejects(
        fixture.registry.tools.get(name).handler(args),
        error => error?.code === "workspace_root_unavailable",
        `${name} must fail closed when the workspace root is absent`,
      );
    }

    const emptyRoot = encodeWorkspaceRoot([]);
    fixture.setRootSnapshot(emptyRoot);
    fixture.requireExplicitMissing("doc-1");
    const emptyResults = [
      ["list_tags", { workspaceId: "workspace-ux" }, result => result.totalTags === 0 && result.tags.length === 0],
      ["search_docs", { workspaceId: "workspace-ux", query: "Task" }, result => result.totalCount === 0 && result.results.length === 0 && result.hasMore === false],
      ["find_doc_by_title", { workspaceId: "workspace-ux", title: "Task" }, result => result.workspaceDocCount === 0 && result.matches.length === 0],
      ["list_docs_by_tag", { workspaceId: "workspace-ux", tag: "urgent" }, result => result.totalDocs === 0 && result.docs.length === 0],
      ["list_workspace_tree", { workspaceId: "workspace-ux" }, result => result.totalDocs === 0 && result.tree.length === 0],
      ["get_orphan_docs", { workspaceId: "workspace-ux" }, result => result.count === 0 && result.orphans.length === 0],
      ["list_children", { workspaceId: "workspace-ux", docId: "doc-1" }, result => result.count === 0 && result.children.length === 0],
    ];
    for (const [name, args, isEmpty] of emptyResults) {
      const result = parseResult(await fixture.registry.tools.get(name).handler(args));
      assert.equal(isEmpty(result), true, `${name} must preserve a genuinely empty root as an empty result`);
    }
  } finally {
    await fixture.close();
  }
}

async function testUpdateDocTitleRejectsMissingDoc() {
  const fixture = await createRealtimeFixture({
    rootSnapshot: encodeWorkspaceRoot([{ id: "doc-1", title: "Task" }]),
  });
  try {
    await assert.rejects(
      fixture.registry.tools.get("update_doc_title").handler({
        workspaceId: "workspace-ux",
        docId: "ghost",
        title: "Renamed",
      }),
      /Document ghost is not present in workspace workspace-ux/,
      "update_doc_title must not report success for a doc that does not exist",
    );
  } finally {
    await fixture.close();
  }
}

async function testUpdateDocTitleRejectsIncompleteOrAmbiguousSnapshots() {
  const docId = "rename-doc";
  const root = encodeWorkspaceRoot([{ id: docId, title: "Sidebar title" }]);
  const fixture = await createRealtimeFixture({ rootSnapshot: root });
  try {
    const page = new Y.Doc();
    Y.applyUpdate(page, Buffer.from(encodeDocBlocks([
      ["page", { flavour: "affine:page" }],
    ]), "base64"));
    page.getMap("blocks").get("page").set("prop:title", new Y.Text("Page title"));
    const fullPage = Buffer.from(Y.encodeStateAsUpdate(page)).toString("base64");
    page.destroy();

    const dependent = new Y.Doc();
    dependent.getMap("fixture").set("base", true);
    const vector = Y.encodeStateVector(dependent);
    dependent.getMap("fixture").set("delta", true);
    const missingDependency = Y.encodeStateAsUpdate(dependent, vector);
    dependent.destroy();
    const incomplete = snapshot => Buffer.from(Y.mergeUpdates([
      Buffer.from(snapshot, "base64"), missingDependency,
    ])).toString("base64");

    const update = fixture.registry.tools.get("update_doc_title").handler;
    for (const [rootSnapshot, pageSnapshot, title] of [
      [incomplete(root), fullPage, "Sidebar title"],
      [root, incomplete(fullPage), "Page title"],
      [root, encodeDocBlocks([["note", { flavour: "affine:note" }]]), "No page root"],
      [root, encodeDocBlocks([["one", { flavour: "affine:page" }], ["two", { flavour: "affine:page" }]]), "Two page roots"],
    ]) {
      fixture.setRootSnapshot(rootSnapshot);
      fixture.setDocumentSnapshot(docId, pageSnapshot);
      await assert.rejects(update({ docId, title }), { code: "doc_title_snapshot_unconfirmed" });
      assert.equal(fixture.rootSnapshot, rootSnapshot);
      assert.equal(fixture.documentSnapshot(docId), pageSnapshot);
    }
    assert.equal(fixture.pushCount, 0);

    fixture.setRootSnapshot(root);
    fixture.setDocumentSnapshot(docId, undefined);
    const metadataOnly = parseResult(await update({ docId, title: "Renamed in sidebar" }));
    assert.equal(metadataOnly.updated, true, "a temporarily unavailable page retains the metadata-only rename contract");
  } finally {
    await fixture.close();
  }
}

async function testIncompleteSnapshotReadPolicy() {
  const docId = "source";
  const toParentDocId = "destination";
  const root = encodeWorkspaceRoot([{ id: docId, title: "Source" }, { id: toParentDocId, title: "Destination" }]);
  const fullPage = encodeDocBlocks([
    ["page", { flavour: "affine:page", children: ["note"] }],
    ["note", { flavour: "affine:note", children: ["body"] }],
    ["body", { text: "Visible text" }],
  ]);
  const dependent = new Y.Doc();
  dependent.getMap("fixture").set("base", true);
  const vector = Y.encodeStateVector(dependent);
  dependent.getMap("fixture").set("delta", true);
  const missingDependency = Y.encodeStateAsUpdate(dependent, vector);
  dependent.destroy();
  const incomplete = snapshot => Buffer.from(Y.mergeUpdates([
    Buffer.from(snapshot, "base64"), missingDependency,
  ])).toString("base64");
  const fixture = await createRealtimeFixture({ rootSnapshot: root });
  const flag = "AFFINE_READ_DOC_ALLOW_INCOMPLETE_ROOT";
  const saved = process.env[flag];
  try {
    const read = fixture.registry.tools.get("read_doc").handler;
    fixture.setDocumentSnapshot(docId, fullPage);
    const normal = parseResult(await read({ docId }));
    assert.ok(normal.revision);
    fixture.setRootSnapshot(incomplete(root));
    delete process.env[flag];
    await assert.rejects(read({ docId }), {
      code: "document_snapshot_unavailable", message: /workspace root.*incomplete/, recoveryGuidance: /administrator/,
    });

    process.env[flag] = "true";
    const partial = parseResult(await read({ docId, includeMarkdown: true }));
    const { toolOutputSchemaFor } = await import("../dist/toolOutputSchemas.js");
    toolOutputSchemaFor("read_doc").parse(partial);
    assert.equal(partial.workspaceMetadataAvailable, false);
    assert.equal(partial.revision, null);
    assert.equal("tags" in partial, false);
    assert.match(partial.warning, /metadata/);
    assert.equal(partial.plainText, "Visible text");
    assert.match(partial.markdown, /Visible text/);

    const compact = parseResult(await read({ docId, view: "compact", blockIds: ["body", "missing"] }));
    toolOutputSchemaFor("read_doc").parse(compact);
    assert.deepEqual(compact.blocks.map(block => block.id), ["body"]);
    assert.deepEqual(compact.missingBlockIds, ["missing"]);
    assert.equal(compact.workspaceMetadataAvailable, false);
    assert.equal(compact.revision, null);
    assert.equal("tags" in compact, false);
    assert.equal(compact.warning, partial.warning);

    const unavailable = { code: "document_snapshot_unavailable" };
    const beforeRootRead = fixture.documentLoads.length;
    await assert.rejects(read({ docId: "workspace-ux" }), unavailable);
    assert.deepEqual(fixture.documentLoads.slice(beforeRootRead), ["workspace-ux"]);
    await assert.rejects(read({ docId: "unknown" }), unavailable);
    fixture.setDocumentSnapshot(docId, "AQ==");
    await assert.rejects(read({ docId }), { ...unavailable, message: /page.*malformed/ });
    fixture.setDocumentSnapshot(docId, encodeDocBlocks([["note", { flavour: "affine:note" }]]));
    await assert.rejects(read({ docId }), unavailable);
    fixture.setDocumentSnapshot(docId, incomplete(fullPage));
    await assert.rejects(read({ docId }), unavailable);
    fixture.setDocumentSnapshot(docId, fullPage);
    fixture.setDocumentLoadError(docId, { name: "FORBIDDEN", message: "Access denied" });
    await assert.rejects(read({ docId }), /Access denied/);
    fixture.setDocumentLoadError(docId, undefined);

    // A delete set can depend on an unseen insertion even without pending structs.
    const deleted = new Y.Doc();
    deleted.getMap("fixture").set("key", true);
    const beforeDelete = Y.encodeStateVector(deleted);
    deleted.getMap("fixture").delete("key");
    fixture.setRootSnapshot(Buffer.from(Y.encodeStateAsUpdate(deleted, beforeDelete)).toString("base64"));
    deleted.destroy();
    assert.equal(parseResult(await read({ docId })).workspaceMetadataAvailable, false);

    fixture.setRootSnapshot("AQ==");
    await assert.rejects(read({ docId }), unavailable);
    fixture.setRootSnapshot(root);
    fixture.setDocumentLoadError("workspace-ux", { name: "FORBIDDEN", message: "Access denied" });
    await assert.rejects(read({ docId }), /Access denied/);
    fixture.setDocumentLoadError("workspace-ux", undefined);
    assert.deepEqual(parseResult(await read({ docId })), normal);

    // A page used to be saved before updating the timestamp exposed a broken root.
    const { isWriteNotApplied } = await import("../dist/util/writeOutcome.js");
    const edit = { blockId: "body", text: "Do not save" };
    for (const enabled of ["true", "false"]) {
      process.env[flag] = enabled;
      for (const [rootBytes, pageBytes, cause] of [
        [undefined, fullPage, /workspace root.*missing/],
        ["", fullPage, /workspace root.*missing/],
        [incomplete(root), fullPage, /workspace root.*incomplete/],
        ["AQ==", fullPage, /workspace root.*malformed/],
        [root, incomplete(fullPage), /page.*incomplete/],
        [root, "AQ==", /page.*malformed/],
      ]) {
        fixture.setRootSnapshot(rootBytes);
        fixture.setDocumentSnapshot(docId, pageBytes);
        for (const [tool, params] of [["update_block", edit], ["update_blocks", { updates: [edit] }]]) {
          await assert.rejects(fixture.registry.tools.get(tool).handler({ docId, ...params }), error =>
            error.code === unavailable.code && cause.test(error.message) && isWriteNotApplied(error), tool);
        }
        assert.equal(fixture.pushCount, 0);
        assert.equal(fixture.rootSnapshot, rootBytes);
        assert.equal(fixture.documentSnapshot(docId), pageBytes);
      }
    }

    // A legacy page needs its registration for the timestamp update. Preserve
    // stale-revision errors so a deleted page cannot be accidentally revived.
    fixture.setRootSnapshot(emptyWorkspaceRoot());
    fixture.setDocumentSnapshot(docId, fullPage);
    const change = fixture.registry.tools.get("update_block").handler;
    const stale = parseResult(await change({ docId, ...edit, expectedRevision: normal.revision }));
    assert.equal(stale.code, "STALE_DOCUMENT_REVISION");
    await assert.rejects(change({ docId, ...edit }), error =>
      error.code === "document_registration_unavailable" && isWriteNotApplied(error));
    assert.equal(fixture.pushCount, 0);
    assert.equal(fixture.documentSnapshot(docId), fullPage);

    // All other tools must remain strict with the opt-in enabled.
    process.env[flag] = "true";
    fixture.setDocumentSnapshot(toParentDocId, fullPage);
    for (const [rootSnapshot, pageSnapshot] of [[root, incomplete(fullPage)], [incomplete(root), fullPage]]) {
      fixture.setRootSnapshot(rootSnapshot);
      fixture.setDocumentSnapshot(docId, pageSnapshot);
      for (const [tool, params] of [
        ["get_doc_revision", { docId }],
        ["find_blocks", { docId, query: "Visible" }],
        ["export_doc_markdown", { docId }],
        ["export_with_fidelity_report", { docId }],
        ["analyze_doc_fidelity", { docId }],
        ["inspect_template_structure", { templateDocId: docId }],
        ["instantiate_template_native", { templateDocId: docId }],
        ["move_doc", { docId, toParentDocId }],
      ]) {
        await assert.rejects(fixture.registry.tools.get(tool).handler(params), { code: "document_snapshot_unavailable" }, tool);
      }
      assert.equal(fixture.rootSnapshot, rootSnapshot);
      assert.equal(fixture.documentSnapshot(docId), pageSnapshot);
    }
    assert.equal(fixture.pushCount, 0);
  } finally {
    if (saved === undefined) delete process.env[flag];
    else process.env[flag] = saved;
    await fixture.close();
  }
}

async function testHierarchyRequiresReadableInventoryAndParent() {
  const root = new Y.Doc();
  const pages = new Y.Array();
  root.getMap("meta").set("pages", pages);
  const baseline = Y.encodeStateVector(root);
  pages.push([new Y.Map([["id", "registered-child"]])]);
  const incomplete = Buffer.from(Y.encodeStateAsUpdate(root, baseline)).toString("base64");
  root.destroy();
  const wrongShape = new Y.Doc();
  wrongShape.getMap("meta").set("pages", new Y.Map());
  const malformed = Buffer.from(Y.encodeStateAsUpdate(wrongShape)).toString("base64");
  wrongShape.destroy();
  const fixture = await createRealtimeFixture();
  const call = async (name, args = {}) => parseResult(await fixture.registry.tools.get(name).handler(args));
  try {
    for (const brokenRoot of [emptyWorkspaceRoot(), incomplete, malformed, "not-valid-base64!", encodeWorkspaceRoot([]) + "!"]) {
      fixture.setRootSnapshot(brokenRoot);
      for (const [name, args] of [["list_workspace_tree", {}], ["get_orphan_docs", {}], ["list_children", { docId: "parent" }]]) {
        await assert.rejects(call(name, args), { code: "workspace_root_unavailable" });
      }
    }

    fixture.setRootSnapshot(encodeWorkspaceRoot([{ id: "registered-child", title: "Registered" }]));
    fixture.setDocumentSnapshot("unregistered-parent", encodeDocBlocks([
      ["known", { flavour: "affine:embed-linked-doc", pageId: "registered-child" }],
      ["unknown", { flavour: "affine:embed-linked-doc", pageId: "unregistered-child" }],
    ]));
    const linked = await call("list_children", { docId: "unregistered-parent" });
    assert.equal(linked.count, 1);
    assert.deepEqual(linked.children.map(({ docId, title }) => ({ docId, title })),
      [{ docId: "registered-child", title: "Registered" }]);

    fixture.requireExplicitMissing("unregistered-parent", { conflictWithContent: true });
    await assert.rejects(call("list_children", { docId: "unregistered-parent" }), { code: "workspace_hierarchy_incomplete" });
    fixture.requireExplicitMissing("absent-parent");
    assert.deepEqual(await call("list_children", { docId: "absent-parent" }),
      { docId: "absent-parent", count: 0, children: [] });
    await assert.rejects(call("list_children", { docId: "unconfirmed-parent" }), { code: "workspace_hierarchy_incomplete" });
    fixture.setDocumentSnapshot("unconfirmed-parent", "not-valid-base64!");
    await assert.rejects(call("list_children", { docId: "unconfirmed-parent" }), { code: "workspace_hierarchy_incomplete" });
  } finally { await fixture.close(); }
}

async function testWorkspaceTreeCyclesAndLimits() {
  const links = new Map([
    ["root", ["left", "right"]],
    ["left", ["right"]],
    ["right", ["left"]],
    ["self", ["self"]],
    ["closed-first", ["closed-second"]],
    ["closed-second", ["closed-first"]],
  ]);
  const pages = ids => [...ids].map(id => ({ id, title: id }));
  const fixture = await createRealtimeFixture({ rootSnapshot: encodeWorkspaceRoot(pages(links.keys())) });
  const setLinks = (id, targets) => fixture.setDocumentSnapshot(id, encodeDocBlocks(
    targets.map((pageId, index) => [`embed-${index}`, { flavour: "affine:embed-linked-doc", pageId }]),
  ));

  try {
    for (const [id, targets] of links) setLinks(id, targets);
    const list = fixture.registry.tools.get("list_workspace_tree").handler;
    const tree = parseResult(await list({ depth: 20 }));
    assert.equal(tree.totalDocs, 6);
    assert.equal(tree.rootCount, 3);
    assert.equal(tree.truncated, undefined);
    assert.deepEqual(tree.tree.map(node => node.docId), ["root", "self", "closed-first"]);
    const [root, self, closed] = tree.tree;
    assert.deepEqual(root.children.map(node => node.docId), ["left", "right"]);
    assert.equal(root.children[0].children[0].docId, "right");
    assert.deepEqual(root.children[0].children[0].children, []);
    assert.deepEqual(self.children, []);
    assert.equal(closed.children[0].docId, "closed-second");
    assert.deepEqual(closed.children[0].children, []);
    const orphans = parseResult(await fixture.registry.tools.get("get_orphan_docs").handler({}));
    assert.deepEqual(orphans.orphans.map(node => node.docId), ["root", "self"]);

    const layers = Array.from({ length: 13 }, (_, index) => [`layer-${index}-left`, `layer-${index}-right`]);
    fixture.setRootSnapshot(encodeWorkspaceRoot(pages(["root", ...layers.flat()])));
    setLinks("root", layers[0]);
    layers.forEach((layer, index) => {
      for (const id of layer) setLinks(id, layers[index + 1] ?? []);
    });
    const bounded = parseResult(await list({ depth: 20 }));
    assert.equal(bounded.truncated, true);
    const pending = [...bounded.tree];
    let nodes = 0;
    while (pending.length) {
      const node = pending.pop();
      nodes++;
      pending.push(...node.children);
    }
    assert.equal(nodes, 10_000);
    assert.equal(bounded.totalDocs, 27);
  } finally { await fixture.close(); }
}

async function testReadDocIterationAndParents() {
  const fixture = await createRealtimeFixture({
    rootSnapshot: encodeWorkspaceRoot([{ id: "doc-1", title: "Blocks" }]),
  });
  try {
    const read = fixture.registry.tools.get("read_doc").handler;
    fixture.setDocumentSnapshot("doc-1", encodeDocBlocks([
      ["page", { flavour: "affine:page", children: ["note"] }],
      ["note", { flavour: "affine:note", children: [["first", "second"], "explicit"] }],
      ["second", { children: [["shared"]] }],
      ["first", { children: ["shared", "explicit"] }],
      ["shared", {}],
      ["explicit", { parentId: "second" }],
      ["orphan", {}],
    ]));
    const result = parseResult(await read({ docId: "doc-1" }));
    assert.deepEqual(result.blocks.map(block => [block.id, block.parentId]), [
      ["page", null], ["note", "page"], ["first", "note"], ["shared", "second"],
      ["explicit", "second"], ["second", "note"], ["orphan", null],
    ]);
    const tail = parseResult(await read({ docId: "doc-1", tail: 2 }));
    assert.deepEqual(tail.blocks.map(block => block.id), ["shared", "explicit", "second", "orphan"]);

    const reference = { reference: { type: "LinkedPage", pageId: "linked-doc" } };
    const deltas = [{ insert: "Linked content" }, { insert: " ", attributes: reference }];
    const nativeText = new Y.Text();
    nativeText.applyDelta(deltas);
    fixture.setDocumentSnapshot("doc-1", encodeDocBlocks([
      ["legacy-text", { text: deltas }],
      ["native-text", { text: nativeText }],
    ]));
    const linked = parseResult(await read({ docId: "doc-1" }));
    assert.deepEqual(linked.blocks.map(({ id, text, deltas: blockDeltas, linkedDocIds }) => ({
      id, text, deltas: blockDeltas, linkedDocIds,
    })), ["legacy-text", "native-text"].map(id => ({
      id, text: "Linked content ", deltas, linkedDocIds: ["linked-doc"],
    })));
    assert.equal(linked.plainText, "Linked content \nLinked content ");
    const find = fixture.registry.tools.get("find_blocks").handler;
    const matching = parseResult(await find({ docId: "doc-1", query: "Linked content", linkedPageId: "linked-doc" }));
    assert.deepEqual(matching.blocks.map(({ id, snippet }) => [id, snippet]), [
      ["legacy-text", "Linked content "], ["native-text", "Linked content "],
    ]);

    const original = "Ｃａｆｅ\u0301 [office] 한";
    const longText = "ﬃ".repeat(140) + original + " tail".repeat(80);
    fixture.setDocumentSnapshot("doc-1", encodeDocBlocks([
      ["normalized", { text: new Y.Text(longText) }],
      ["different", { text: new Y.Text("Cafe [office] 한") }],
    ]));
    const found = parseResult(await find({ docId: "doc-1", query: "café [office] 한" }));
    assert.equal(found.blocks.length, 1);
    const [hit] = found.blocks;
    assert.equal(hit.id, "normalized");
    assert.ok(hit.snippet.length <= 160);
    assert.ok(hit.snippet.includes(original), "normalized offsets must map back to the original block");
    assert.ok(longText.includes(hit.snippet));

    const partial = new Y.Doc();
    partial.getText("content").insert(0, "base");
    const initialState = Y.encodeStateVector(partial);
    partial.getText("content").insert(4, " delta");
    fixture.setDocumentSnapshot("doc-1", Buffer.from(Y.encodeStateAsUpdate(partial, initialState)).toString("base64"));
    partial.destroy();
    await assert.rejects(read({ docId: "doc-1" }), { code: "document_snapshot_unavailable" });
    await assert.rejects(find({ docId: "doc-1", query: "delta" }), { code: "document_snapshot_unavailable" });

    const chainLength = 8_000;
    fixture.setDocumentSnapshot("doc-1", encodeDocBlocks([
      ["page", { flavour: "affine:page", children: ["note"] }],
      ["note", { flavour: "affine:note", children: ["0"] }],
      ...Array.from({ length: chainLength }, (_, index) => [
        String(index), { children: index + 1 < chainLength ? [String(index + 1)] : [], text: "p" + index },
      ]),
    ]));
    const limited = parseResult(await read({ docId: "doc-1", limit: 1 }));
    assert.equal(limited.totalBlockCount, chainLength + 2);
    assert.deepEqual(limited.blocks.map(block => [block.id, block.parentId]), [["0", "note"]]);
    const expected = Array.from({ length: chainLength }, (_, index) => "p" + index).join("\n");
    const included = parseResult(await read({ docId: "doc-1", includeMarkdown: true, view: "outline" }));
    assert.equal(included.markdown, expected);
    for (const tool of ["export_doc_markdown", "export_with_fidelity_report"]) {
      const result = parseResult(await fixture.registry.tools.get(tool).handler({ docId: "doc-1" }));
      assert.equal(result.markdown, expected, tool);
    }
  } finally { await fixture.close(); }
}

async function testMoveDocWithDanglingLinks() {
  const workspace = ids => encodeWorkspaceRoot(ids.map(id => ({ id, title: id })));
  const linkedTo = pageId => encodeDocBlocks([
    ["embed", { flavour: "affine:embed-linked-doc", pageId }],
  ]);
  const fixture = await createRealtimeFixture({ rootSnapshot: workspace(["moving", "destination"]) });
  const missing = { name: "DOC_NOT_FOUND", message: "Document was not found." };
  fixture.setDocumentSnapshot("moving", linkedTo("descendant"));
  fixture.setDocumentSnapshot("destination", linkedTo("moving"));

  try {
    const move = fixture.registry.tools.get("move_doc").handler;
    const args = { docId: "moving", toParentDocId: "destination" };
    fixture.setDocumentLoadError("descendant", missing);
    const result = parseResult(await move(args));
    assert.equal(result.status, "linked");
    assert.equal(result.addedToNewParent, false);

    fixture.setRootSnapshot(workspace(["moving", "destination", "descendant"]));
    await assert.rejects(move(args), /Document descendant was not found/, "registered missing doc must not be skipped");
    fixture.setRootSnapshot(workspace(["moving", "destination"]));

    fixture.setDocumentLoadError("descendant", { name: "ACCESS_DENIED", message: "Permission denied." });
    await assert.rejects(move(args), /Permission denied/, "denied reads must not be skipped");
    fixture.setDocumentLoadError("descendant", null);
    await assert.rejects(move(args), /Document descendant was not found/, "ambiguous empty reads must not be skipped");

    fixture.setDocumentSnapshot("descendant", linkedTo("destination"));
    await assert.rejects(move(args), /would create a document cycle/, "existing unregistered descendants still participate in cycle checks");
    assert.equal(fixture.pushCount, 0);

    const reference = pageId => ({ type: "LinkedPage", pageId });
    const inlineLink = pageId => [{ insert: " ", attributes: { reference: reference(pageId) } }];
    fixture.setRootSnapshot(workspace(["moving", "destination", "source"]));
    fixture.setDocumentSnapshot("moving", encodeDocBlocks([["paragraph", { text: inlineLink("destination") }]]));
    await assert.rejects(move(args), /would create a document cycle/, "legacy inline references participate in cycle checks");
    assert.equal(fixture.pushCount, 0);

    fixture.setDocumentSnapshot("moving", encodeDocBlocks([]));
    const destinationSnapshot = encodeDocBlocks([["paragraph", { text: inlineLink("moving") }]]);
    fixture.setDocumentSnapshot("destination", destinationSnapshot);
    fixture.setDocumentSnapshot("source", encodeDocBlocks([
      ["paragraph", { text: [
        { insert: "Leading " },
        ...inlineLink("moving"),
        { insert: "Kept label", attributes: { reference: reference("moving"), bold: true } },
        ...inlineLink("another"),
      ] }],
      ["single-delta", { text: inlineLink("moving")[0] }],
    ]));
    const moved = parseResult(await move({ ...args, fromParentDocId: "source" }));
    assert.equal(moved.addedToNewParent, false, "existing legacy destination references prevent duplicate links");
    assert.equal(moved.removedFromParent, true);
    const saved = new Y.Doc();
    try {
      Y.applyUpdate(saved, Buffer.from(fixture.documentSnapshot("source"), "base64"));
      const blocks = saved.getMap("blocks");
      assert.deepEqual(blocks.get("paragraph").get("prop:text"), [
        { insert: "Leading " },
        { insert: "Kept label", attributes: { bold: true } },
        ...inlineLink("another"),
      ]);
      assert.equal(blocks.get("single-delta").get("prop:text"), "");
    } finally { saved.destroy(); }
    assert.equal(fixture.documentSnapshot("destination"), destinationSnapshot);
  } finally { await fixture.close(); }
}

async function testMarkdownReplacementRejectsRootReferences() {
  const fixture = await createRealtimeFixture({
    rootSnapshot: encodeWorkspaceRoot([{ id: "doc-1", title: "Blocked replacement" }]),
  });
  try {
    const replace = fixture.registry.tools.get("replace_doc_with_markdown").handler;
    for (const target of ["page", "surface", "note", "other-note"]) {
      const snapshot = encodeDocBlocks([
        ["page", { flavour: "affine:page", children: ["note", "other-note", "surface"] }],
        ["note", { flavour: "affine:note", children: ["paragraph"] }],
        ["paragraph", { text: "Before replacement", children: [target] }],
        ["other-note", { flavour: "affine:note" }],
        ["surface", { flavour: "affine:surface" }],
      ]);
      fixture.setDocumentSnapshot("doc-1", snapshot);
      await assert.rejects(replace({ docId: "doc-1", markdown: "", allowEmpty: true }), /descendants reference a document root or note/);
      assert.equal(fixture.documentSnapshot("doc-1"), snapshot);
    }
    assert.equal(fixture.pushCount, 0);
  } finally { await fixture.close(); }
}

async function testAppendBlockOperationDispatchBoundary() {
  if (!process.getuid) return;
  const workspaceId = "workspace-ux";
  const docId = "append-operation-document";
  const fixture = await createRealtimeFixture({ workspaceId, rootSnapshot: encodeWorkspaceRoot([{ id: docId, title: "Page" }]) });
  try {
    const full = encodeDocBlocks([
      ["page", { flavour: "affine:page", children: ["note"] }],
      ["note", { flavour: "affine:note", children: [], parentId: "page" }],
    ]);
    const malformed = new Y.Doc();
    Y.applyUpdate(malformed, Buffer.from(full, "base64"));
    malformed.getMap("blocks").get("note").set("sys:children", ["existing"]);
    const badPlacement = Buffer.from(Y.encodeStateAsUpdate(malformed)).toString("base64");
    malformed.destroy();
    const partial = new Y.Doc();
    partial.getMap("fixture").set("base", true);
    const vector = Y.encodeStateVector(partial);
    partial.getMap("fixture").set("delta", true);
    const missingDependency = Y.encodeStateAsUpdate(partial, vector);
    partial.destroy();
    fixture.setDocumentSnapshot(docId, Buffer.from(Y.mergeUpdates([Buffer.from(full, "base64"), missingDependency])).toString("base64"));

    const operations = createOperationRegistry({ directory: testTempPath("append-operation"), scope: "append-test-caller" });
    const tool = fixture.registry.tools.get("append_block");
    const coordinated = coordinateTool("append_block", tool.definition.inputSchema, tool.handler, {
      endpoint: "http://127.0.0.1/api/graphql", workspaceId,
    });
    const { handler } = operations.wrap("append_block", coordinated.inputSchema, coordinated.handler);
    const args = { operationId: randomUUID(), workspaceId, docId, type: "paragraph", text: "Fixture append" };
    const before = fixture.pushCount;
    const rejected = await handler(args, {});
    assert.equal(rejected.isError, true);
    assert.match(rejected.structuredContent.error, /incomplete Yjs snapshot/);
    assert.equal(rejected.structuredContent.operation.state, "not_applied");
    assert.equal((await operations.status(args.operationId)).state, "not_applied");
    assert.equal(fixture.pushCount, before);

    fixture.setDocumentSnapshot(docId, badPlacement);
    const placementArgs = { ...args, operationId: randomUUID(), placement: { parentId: "note" } };
    const placementRejected = await handler(placementArgs, {});
    assert.equal(placementRejected.isError, true);
    assert.match(placementRejected.structuredContent.error, /malformed sys:children/);
    assert.equal((await operations.status(placementArgs.operationId)).state, "not_applied");
    assert.equal(fixture.pushCount, before);
    assert.equal(fixture.documentSnapshot(docId), badPlacement);

    fixture.setDocumentSnapshot(docId, full);
    const connections = fixture.connectionCount;
    const duplicate = await handler(args, {});
    assert.equal(duplicate.structuredContent.code, "operation_not_applied");
    assert.equal(fixture.connectionCount, connections, "a rejected operation ID must not dispatch again");
    const applied = await handler({ ...args, operationId: randomUUID() }, {});
    assert.equal(applied.structuredContent.operation.state, "applied", applied.structuredContent.error);
    assert.equal(applied.structuredContent.appended, true);

    fixture.setPushMode("unconfirmed");
    const unconfirmedArgs = { ...args, operationId: randomUUID(), text: "Saved without confirmation" };
    const beforeUnconfirmed = fixture.pushCount;
    const unconfirmed = await handler(unconfirmedArgs, {});
    assert.equal(unconfirmed.structuredContent.code, "write_ack_uncertain");
    assert.equal(unconfirmed.structuredContent.operation.state, "uncertain");
    assert.equal((await operations.status(unconfirmedArgs.operationId)).state, "uncertain");
    const persisted = new Y.Doc();
    try {
      Y.applyUpdate(persisted, Buffer.from(fixture.documentSnapshot(docId), "base64"));
      assert.ok([...persisted.getMap("blocks").values()].some(block =>
        block.get("prop:text")?.toString() === unconfirmedArgs.text
      ));
    } finally {
      persisted.destroy();
    }
    const blocked = await handler(unconfirmedArgs, {});
    assert.equal(blocked.structuredContent.code, "operation_outcome_uncertain");
    assert.equal(fixture.pushCount, beforeUnconfirmed + 1, "the same ID cannot repeat the unconfirmed write");
  } finally {
    await fixture.close();
  }
}

async function testDocPropertyToolsRejectMissingDoc() {
  const fixture = await createRealtimeFixture({
    rootSnapshot: encodeWorkspaceRoot([{ id: "doc-1", title: "Task" }]),
  });
  try {
    for (const [name, args] of [
      ["list_doc_properties", { workspaceId: "workspace-ux", docId: "ghost" }],
      ["clear_doc_property", { workspaceId: "workspace-ux", docId: "ghost", property: "Status" }],
    ]) {
      await assert.rejects(
        fixture.registry.tools.get(name).handler(args),
        /docId ghost is not present in workspace workspace-ux/,
        `${name} must reject a doc that does not exist`,
      );
    }
  } finally {
    await fixture.close();
  }
}

async function testCheckboxPropertyRejectsUnrecognizedValues() {
  const fixture = await createRealtimeFixture({
    rootSnapshot: encodeWorkspaceRoot([{ id: "doc-1", title: "Task" }]),
  });
  const info = new Y.Doc();
  const definition = info.getMap("prop-done");
  definition.set("id", "prop-done");
  definition.set("name", "Done");
  definition.set("type", "checkbox");
  fixture.setDocumentSnapshot(
    "db$workspace-ux$docCustomPropertyInfo",
    Buffer.from(Y.encodeStateAsUpdate(info)).toString("base64"),
  );
  try {
    await assert.rejects(
      fixture.registry.tools.get("set_doc_property").handler({
        workspaceId: "workspace-ux",
        docId: "doc-1",
        property: "Done",
        value: "on",
      }),
      /checkbox property requires true or false, got "on"/,
      "an unrecognized checkbox value must not be stored as false",
    );
  } finally {
    await fixture.close();
  }
}

async function testCustomPropertyRecordIdentity() {
  const docId = "doc-1";
  const fixture = await createRealtimeFixture({
    rootSnapshot: encodeWorkspaceRoot([{ id: docId, title: "Task" }]),
  });
  const propertiesId = "db$workspace-ux$docProperties";
  const definitionsId = "db$workspace-ux$docCustomPropertyInfo";
  const call = (name, args) => fixture.registry.tools.get(name).handler(args);
  fixture.setDocumentSnapshot(definitionsId, encodePropertyRecords({
    "legacy-key": { id: "amount-id", name: "Amount", type: "number", index: "a0Z" },
    "later-id": { id: "later-id", name: "Later", type: "text", index: "a0a" },
  }));
  try {
    for (const value of ["", " \t"]) {
      await assert.rejects(call("set_doc_property", { docId, property: "Amount", value }),
        /number property requires a numeric value/);
    }
    for (const [record, expectedError] of [
      [{ id: "another-doc", "custom:amount-id": "2" }, /conflicting id property/],
      [{ id: docId, "custom:amount-id": "2", "$$DELETED": true }, /deleted properties record/],
    ]) {
      const snapshot = encodePropertyRecords({ [docId]: record });
      fixture.setDocumentSnapshot(propertiesId, snapshot);
      await assert.rejects(call("set_doc_property", { docId, property: "Amount", value: 3 }), expectedError);
      await assert.rejects(call("clear_doc_property", { docId, property: "Amount" }), expectedError);
      assert.equal(fixture.documentSnapshot(propertiesId), snapshot);
    }
    const listed = parseResult(await call("list_doc_properties", { docId }));
    assert.deepEqual(listed.definitions.map(definition => definition.id), ["amount-id", "later-id"]);
    assert.ok(listed.definitions.every(definition => !Object.hasOwn(definition, "key")));
    assert.ok(listed.properties.every(row => row.set === false && row.value === null));
    assert.equal(fixture.pushCount, 0, "invalid edits and reads leave the property records untouched");

    const deleted = parseResult(await call("delete_custom_property", { property: "Amount" }));
    assert.equal(deleted.propertyId, "amount-id");
    const stored = readPropertyRecords(fixture.documentSnapshot(definitionsId));
    assert.equal(stored["legacy-key"].isDeleted, true);
    assert.equal(stored["amount-id"], undefined);
    assert.deepEqual(parseResult(await call("list_doc_properties", { docId })).definitions.map(definition => definition.id), ["later-id"]);
  } finally {
    await fixture.close();
  }
}

async function testTemplateVariablesTagsAndCanvasOwnership() {
  const fixture = await createRealtimeFixture({ rootSnapshot: emptyWorkspaceRoot() });
  const call = async (name, args) => parseResult(await fixture.registry.tools.get(name).handler(args));
  try {
    const source = await call("create_doc", {
      title: "Template",
      content: "Hello {{name}} and {{constructor}}.",
    });
    fixture.setRootSnapshot(encodeWorkspaceRoot([{ id: source.docId, title: "Template", tags: ["template-tag"] }]));
    const document = new Y.Doc();
    try {
      Y.applyUpdate(document, Buffer.from(fixture.documentSnapshot(source.docId), "base64"));
      const blocks = document.getMap("blocks");
      const blockByFlavour = (all, flavour) => [...all.values()].find(block => block.get("sys:flavour") === flavour);
      const page = blockByFlavour(blocks, "affine:page");
      const noteId = blockByFlavour(blocks, "affine:note").get("sys:id");
      const surface = blockByFlavour(blocks, "affine:surface");
      const sourceText = blockByFlavour(blocks, "affine:paragraph").get("prop:text");
      sourceText.insertEmbed(sourceText.length, { referencedBlockId: noteId }, { bold: true });
      surface.get("prop:elements").get("value").set("group-source", new Y.Map([
        ["id", "group-source"],
        ["type", "group"],
        ["children", new Y.Map([[noteId, true]])],
      ]));
      blocks.set("frame-source", new Y.Map([
        ["sys:id", "frame-source"],
        ["sys:flavour", "affine:frame"],
        ["prop:childElementIds", new Y.Map([[noteId, true], ["group-source", true]])],
      ]));
      surface.get("sys:children").push(["frame-source"]);
      fixture.setDocumentSnapshot(source.docId, Buffer.from(Y.encodeStateAsUpdate(document)).toString("base64"));
      assert.equal((await call("inspect_template_structure", { templateDocId: source.docId })).nativeCloneSupported, true);
      const native = await call("instantiate_template_native", {
        templateDocId: source.docId,
        variables: { name: "$&" },
        preserveTags: false,
      });
      assert.equal(native.mode, "native");
      assert.ok(native.unresolvedVariables.includes("{{constructor}}"));
      assert.match((await call("read_doc", { docId: native.docId })).plainText, /Hello \$& and \{\{constructor\}\}\./);
      const cloneDoc = new Y.Doc();
      try {
        Y.applyUpdate(cloneDoc, Buffer.from(fixture.documentSnapshot(native.docId), "base64"));
        const clonedBlocks = cloneDoc.getMap("blocks");
        const clonedNoteId = blockByFlavour(clonedBlocks, "affine:note").get("sys:id");
        const clonedFrame = blockByFlavour(clonedBlocks, "affine:frame");
        const clonedGroup = blockByFlavour(clonedBlocks, "affine:surface")
          .get("prop:elements").get("value").get("group-source");
        assert.notEqual(clonedNoteId, noteId);
        assert.deepEqual(clonedFrame.get("prop:childElementIds").toJSON(), { [clonedNoteId]: true, "group-source": true });
        assert.deepEqual(clonedGroup.get("children").toJSON(), { [clonedNoteId]: true });
        const clonedText = blockByFlavour(clonedBlocks, "affine:paragraph").get("prop:text");
        assert.deepEqual(clonedText.toDelta().at(-1), {
          insert: { referencedBlockId: clonedNoteId },
          attributes: { bold: true },
        });
      } finally {
        cloneDoc.destroy();
      }
      page.set("prop:opaque", new Uint8Array([1, 2]));
      fixture.setDocumentSnapshot(source.docId, Buffer.from(Y.encodeStateAsUpdate(document)).toString("base64"));
    } finally {
      document.destroy();
    }
    assert.equal((await call("inspect_template_structure", { templateDocId: source.docId })).nativeCloneSupported, false);
    for (const preserveTags of [true, false]) {
      const clone = await call("instantiate_template_native", {
        templateDocId: source.docId,
        variables: { name: "$&", constructor: "Account" },
        preserveTags,
      });
      assert.equal(clone.mode, "markdown_fallback");
      assert.deepEqual(clone.unfilledVariables, []);
      assert.deepEqual(clone.preservedTags, preserveTags ? ["template-tag"] : []);
      const content = await call("read_doc", { docId: clone.docId });
      assert.match(content.plainText, /Hello \$& and Account\./);
      assert.deepEqual(content.tags, preserveTags ? ["template-tag"] : []);
    }
  } finally {
    await fixture.close();
  }
}

async function testSemanticPageExplicitlyEmptySections() {
  const fixture = await createRealtimeFixture({ rootSnapshot: emptyWorkspaceRoot() });
  const call = async (name, args) => parseResult(await fixture.registry.tools.get(name).handler(args));
  try {
    const blank = await call("create_semantic_page", { title: "Blank page", sections: [] });
    assert.equal(blank.sectionCount, 0);
    assert.deepEqual(blank.sectionHeadingIds, []);
    assert.ok(fixture.documentSnapshot(blank.docId), "the page content was stored");
    const content = await call("read_doc", { docId: blank.docId });
    assert.equal(content.title, "Blank page");
    assert.ok(content.blocks.every(block => block.type !== "h2"));

    const defaults = await call("create_semantic_page", { pageType: "meeting_notes" });
    assert.equal(defaults.sectionCount, 4);
  } finally {
    await fixture.close();
  }
}

async function testNativeJournalRoundTrip() {
  const fixture = await createRealtimeFixture({
    rootSnapshot: encodeWorkspaceRoot([{ id: "doc-1", title: "Task" }]),
  });
  const propertiesId = "db$workspace-ux$docProperties";
  const original = {
    "doc-1": { id: "doc-1", createdBy: "creator", icon: "😀", customJournal: "2025-01-05", "custom:journal-custom": "2025-01-02" },
    "other-doc": { id: "other-doc", journal: "2025-01-03" },
  };
  fixture.setDocumentSnapshot(propertiesId, encodePropertyRecords(original));
  fixture.setDocumentSnapshot("db$docProperties", encodePropertyRecords({ "doc-1": { journal: "2025-01-04" } }));
  try {
    const { definition, handler } = fixture.registry.tools.get("set_doc_journal");
    assert.equal(definition.inputSchema.date.safeParse(null).success, true);
    assert.equal(definition.inputSchema.date.safeParse(undefined).success, false);
    const set = parseResult(await handler({ docId: "doc-1", date: " 2026-10-06 " }));
    assert.deepEqual(set, { workspaceId: "workspace-ux", docId: "doc-1", date: "2026-10-06", updated: true });
    assert.deepEqual(readPropertyRecords(fixture.documentSnapshot(propertiesId)), {
      ...original, "doc-1": { ...original["doc-1"], journal: "2026-10-06" },
    });
    const pushes = fixture.pushCount;
    assert.equal(parseResult(await handler({ docId: "doc-1", date: "2026-10-06" })).updated, false);
    assert.equal(fixture.pushCount, pushes, "setting the same journal date must not push");

    assert.equal(parseResult(await handler({ docId: "doc-1", date: "2024-02-29" })).updated, true);
    assert.equal(readPropertyRecords(fixture.documentSnapshot(propertiesId))["doc-1"].journal, "2024-02-29");
    assert.deepEqual(parseResult(await handler({ docId: "doc-1", date: null })), {
      workspaceId: "workspace-ux", docId: "doc-1", date: null, updated: true,
    });
    assert.deepEqual(readPropertyRecords(fixture.documentSnapshot(propertiesId)), original, "clearing must preserve every unrelated property and record");
    const clearPushes = fixture.pushCount;
    assert.equal(parseResult(await handler({ docId: "doc-1", date: null })).updated, false);
    assert.equal(fixture.pushCount, clearPushes, "clearing an absent journal date must not push");
    assert.deepEqual(readPropertyRecords(fixture.documentSnapshot("db$docProperties")), { "doc-1": { journal: "2025-01-04" } }, "native journal writes must not migrate retained legacy properties");

    fixture.setDocumentSnapshot(propertiesId, encodePropertyRecords({ "other-doc": original["other-doc"] }));
    const absentPushes = fixture.pushCount;
    assert.equal(parseResult(await handler({ docId: "doc-1", date: null })).updated, false);
    assert.equal(fixture.pushCount, absentPushes);
    assert.deepEqual(readPropertyRecords(fixture.documentSnapshot(propertiesId)), { "other-doc": original["other-doc"] }, "clear must not create a document property record");
    assert.equal(parseResult(await handler({ docId: "doc-1", date: "2026-10-06" })).updated, true);
    assert.deepEqual(readPropertyRecords(fixture.documentSnapshot(propertiesId)), {
      "other-doc": original["other-doc"], "doc-1": { id: "doc-1", journal: "2026-10-06" },
    }, "set must create the native record id when the record is absent");
    for (const idFields of [{}, { id: "" }, { id: "   " }]) {
      fixture.setDocumentSnapshot(propertiesId, encodePropertyRecords({ "doc-1": { ...idFields, journal: "2026-10-06", createdBy: "creator" } }));
      assert.equal(parseResult(await handler({ docId: "doc-1", date: "2026-10-06" })).updated, true);
      assert.deepEqual(readPropertyRecords(fixture.documentSnapshot(propertiesId)), {
        "doc-1": { id: "doc-1", journal: "2026-10-06", createdBy: "creator" },
      }, "set must repair missing or empty ids without losing other fields");
    }
  } finally { await fixture.close(); }
}

async function testNativeJournalFailsClosed() {
  const fixture = await createRealtimeFixture({
    rootSnapshot: encodeWorkspaceRoot([{ id: "doc-1", title: "Task" }]),
  });
  const propertiesId = "db$workspace-ux$docProperties";
  try {
    const handler = fixture.registry.tools.get("set_doc_journal").handler;
    for (const date of ["not-a-date", "2026-1-02", "2026-02-30", "2026-02-29", "2026-04-31", "2026-10-06T00:00:00Z"]) {
      await assert.rejects(handler({ docId: "doc-1", date }), /date|YYYY-MM-DD/i);
    }
    assert.equal(fixture.connectionCount, 0, "invalid dates must fail before connecting");
    assert.equal(fixture.pushCount, 0);

    for (const docId of ["ghost", "workspace-ux"]) {
      await assert.rejects(handler({ docId, date: "2026-10-06" }));
    }
    for (const flags of [{ trash: true }, { inTrash: true }, { trash: false, inTrash: true }, { trashDate: 1 }]) {
      fixture.setRootSnapshot(encodeWorkspaceRoot([{ id: "doc-1", title: "Task", ...flags }]));
      await assert.rejects(handler({ docId: "doc-1", date: "2026-10-06" }));
    }
    fixture.setRootSnapshot(undefined);
    await assert.rejects(handler({ docId: "doc-1", date: "2026-10-06" }));
    fixture.setRootSnapshot(emptyWorkspaceRoot());
    await assert.rejects(handler({ docId: "doc-1", date: "2026-10-06" }));
    fixture.setRootSnapshot(encodeWorkspaceRoot([{ id: "doc-1", title: "Task" }]));
    for (const record of [{ id: "different-doc", journal: "2025-01-02" }, { id: "doc-1", "$$DELETED": true, journal: "2025-01-02" }]) {
      fixture.setDocumentSnapshot(propertiesId, encodePropertyRecords({ "doc-1": record }));
      for (const date of ["2026-10-06", null]) {
        await assert.rejects(handler({ docId: "doc-1", date }));
        assert.deepEqual(readPropertyRecords(fixture.documentSnapshot(propertiesId)), { "doc-1": record });
      }
    }
    assert.equal(fixture.pushCount, 0, "invalid document or property metadata must not be written");

    fixture.setDocumentSnapshot(propertiesId, encodePropertyRecords({ "doc-1": { id: "doc-1" } }));
    fixture.setRootSnapshot(encodeWorkspaceRoot([{ id: "doc-1", title: "Task", trash: true, inTrash: false }]));
    assert.equal(parseResult(await handler({ docId: "doc-1", date: "2026-10-06" })).updated, true, "explicit inTrash=false must take precedence over trash=true");
  } finally { await fixture.close(); }
}

async function testNativeJournalWriteAcknowledgements() {
  const fixture = await createRealtimeFixture({
    rootSnapshot: encodeWorkspaceRoot([{ id: "doc-1", title: "Task" }]),
  });
  const propertiesId = "db$workspace-ux$docProperties";
  const original = { "doc-1": { id: "doc-1", createdBy: "creator", "custom:journal-custom": "2025-01-02" } };
  fixture.setDocumentSnapshot(propertiesId, encodePropertyRecords(original));
  try {
    const handler = fixture.registry.tools.get("set_doc_journal").handler;
    fixture.setPushMode("error");
    await assert.rejects(handler({ docId: "doc-1", date: "2026-10-06" }), error => error?.code === "doc_journal_write_failed");
    assert.deepEqual(readPropertyRecords(fixture.documentSnapshot(propertiesId)), original);

    fixture.setPushMode("persist-error");
    const recovered = parseResult(await handler({ docId: "doc-1", date: "2026-10-06" }));
    assert.deepEqual(recovered, { workspaceId: "workspace-ux", docId: "doc-1", date: "2026-10-06", updated: true });
    assert.equal(fixture.pushCount, 2, "readback recovery must not blindly retry an uncertain write");
    assert.deepEqual(readPropertyRecords(fixture.documentSnapshot(propertiesId)), {
      "doc-1": { ...original["doc-1"], journal: "2026-10-06" },
    });
    fixture.setPushMode("error");
    await assert.rejects(handler({ docId: "doc-1", date: null }), error => error?.code === "doc_journal_write_failed");
    assert.deepEqual(readPropertyRecords(fixture.documentSnapshot(propertiesId)), {
      "doc-1": { ...original["doc-1"], journal: "2026-10-06" },
    }, "a failed clear must preserve the persisted journal date");
    fixture.setPushMode("persist-error");
    assert.equal(parseResult(await handler({ docId: "doc-1", date: null })).updated, true, "a persisted clear with failed acknowledgement must be verified by readback");
    assert.deepEqual(readPropertyRecords(fixture.documentSnapshot(propertiesId)), original);
    fixture.setPushSnapshotOverride(encodePropertyRecords({
      "doc-1": { ...original["doc-1"], id: "different-doc", journal: "2026-10-06" },
    }));
    await assert.rejects(handler({ docId: "doc-1", date: "2026-10-06" }), error => error?.code === "doc_journal_write_failed", "the requested journal date with a conflicting id must not confirm an uncertain write");
  } finally { await fixture.close(); }
}

async function testSearchContinuationAndBrowserUrls() {
  const pages = Array.from({ length: 205 }, (_, index) => ({
    id: `doc-${String(index).padStart(3, "0")}`,
    title: `Task ${String(index).padStart(3, "0")}`,
    createDate: index + 1,
    updatedDate: index + 1,
    tags: index % 2 === 0 ? ["Priority"] : ["Backlog"],
    inTrash: index === 204,
  }));
  const fixture = await createRealtimeFixture({ rootSnapshot: encodeWorkspaceRoot(pages) });
  try {
    const tool = fixture.registry.tools.get("search_docs");
    const { handler } = tool;
    const first = parseResult(await handler({ workspaceId: "workspace-ux", query: "Task", limit: 200, offset: 0 }));
    const second = parseResult(await handler({ workspaceId: "workspace-ux", query: "Task", limit: 200, offset: 200 }));
    const combined = [...first.results, ...second.results];
    const ids = combined.map(result => result.docId);

    assert.equal(first.totalCount, 205);
    assert.equal(first.limit, 200);
    assert.equal(first.results.length, 200);
    assert.equal(first.hasMore, true);
    assert.equal(first.truncated, true);
    assert.equal(first.nextOffset, 200);
    assert.equal(second.results.length, 5);
    assert.equal(second.hasMore, false);
    assert.equal(second.truncated, false);
    assert.equal(second.nextOffset, null);
    assert.equal(new Set(ids).size, 205, "paged search results must not duplicate documents");
    assert.equal(new Set(ids).size, ids.length, "continuation pages must be disjoint");
    assert.ok(first.results.every(result => result.url.startsWith("https://affine.example/custom-base/workspace/")));
    assert.ok(first.results.every(result => !result.url.includes("/api/graphql")));

    const view = tool.definition.inputSchema.view.parse("compact");
    const compact = parseResult(await handler({ query: "Task", limit: 200, view }));
    assert.deepEqual(compact, {
      ...first,
      results: first.results.map(({ docId, title, inTrash }) => ({ docId, title, inTrash })),
    });
    assert.equal(compact.results[0].inTrash, true);
    assert.ok(Buffer.byteLength(JSON.stringify(compact)) < Buffer.byteLength(JSON.stringify(first)) / 2);

    const filters = { query: "Task", tag: "RiOr", offset: 1, limit: 2, sortBy: "updatedAt", sortDirection: "asc" };
    const tagged = parseResult(await handler(filters));
    assert.equal(tagged.totalCount, 103);
    assert.deepEqual(tagged.results.map(({ docId, tags }) => ({ docId, tags })), [
      { docId: "doc-002", tags: ["Priority"] },
      { docId: "doc-004", tags: ["Priority"] },
    ]);
    assert.deepEqual(parseResult(await handler({ ...filters, view })), {
      ...tagged,
      results: tagged.results.map(({ docId, title, inTrash }) => ({ docId, title, inTrash })),
    });
  } finally {
    await fixture.close();
  }
}

async function testListDocsRequiresInventory() {
  const missing = await createRealtimeFixture({ listDocsResponse: { workspace: null } });
  try {
    const list = missing.registry.tools.get("list_docs").handler;
    await assert.rejects(list({}), { code: "workspace_doc_inventory_unavailable" });
    assert.equal(missing.documentLoads.length, 0);
  } finally { await missing.close(); }
  const connection = { totalCount: 0, edges: [], pageInfo: { hasNextPage: false, endCursor: null } };
  const empty = await createRealtimeFixture({
    listDocsResponse: { workspace: { docs: connection } }, rootSnapshot: encodeWorkspaceRoot([]),
  });
  try {
    const list = empty.registry.tools.get("list_docs").handler;
    const result = parseResult(await list({}));
    assert.equal(result.totalCount, 0);
    assert.deepEqual(result.edges, []);
  } finally { await empty.close(); }
}

async function testUnicodeTitleDiscovery() {
  const fixture = await createRealtimeFixture({ rootSnapshot: encodeWorkspaceRoot([
    { id: "greek", title: "ΟΣΑ" }, { id: "exact-greek", title: "ΟΣ" }, { id: "full-width", title: "Ｐｌａｎ" },
  ]) });
  try {
    const search = fixture.registry.tools.get("search_docs").handler;
    const find = fixture.registry.tools.get("find_doc_by_title").handler;
    assert.deepEqual(parseResult(await search({ query: "ΟΣ" })).results.map(hit => hit.docId), ["exact-greek", "greek"]);
    assert.deepEqual(parseResult(await search({ query: "plan" })).results.map(hit => hit.docId), ["full-width"]);
    assert.deepEqual(parseResult(await find({ title: "οσ", caseInsensitive: true })).matches.map(hit => hit.id), ["exact-greek"]);
  } finally { await fixture.close(); }
}

async function testDiscoveryWithMalformedWorkspaceTimestamps() {
  const boundary = 8_640_000_000_000_000;
  const pages = [
    { id: "invalid-update", title: "Task", createDate: 1000, updatedDate: boundary + 1 },
    { id: "invalid-dates", title: "Task", createDate: -boundary - 1, updatedDate: Infinity },
    { id: "boundary", title: "Task", createDate: boundary, updatedDate: NaN },
  ];
  const fixture = await createRealtimeFixture({ rootSnapshot: encodeWorkspaceRoot(pages) });
  try {
    const workspaceId = "workspace-ux";
    const search = fixture.registry.tools.get("search_docs").handler;
    const result = parseResult(await search({ workspaceId, query: "Task", sortBy: "updatedAt" }));
    assert.deepEqual(result.results.map(({ docId, updatedAt }) => [docId, updatedAt]), [
      ["boundary", new Date(boundary).toISOString()],
      ["invalid-update", new Date(1000).toISOString()],
      ["invalid-dates", null],
    ]);

    const find = fixture.registry.tools.get("find_doc_by_title").handler;
    const exact = parseResult(await find({ workspaceId, title: "Task" }));
    assert.deepEqual(exact.matches.map(({ id, createdAt, updatedAt }) => [id, createdAt, updatedAt]), [
      ["invalid-update", new Date(1000).toISOString(), new Date(1000).toISOString()],
      ["invalid-dates", null, null],
      ["boundary", new Date(boundary).toISOString(), new Date(boundary).toISOString()],
    ]);
  } finally {
    await fixture.close();
  }
}

async function testPartialWorkspaceRecoveryReceipt() {
  let createRequests = 0;
  let currentUser = null;
  let requestHeaders;
  const server = createServer(async (_request, response) => {
    if (_request.method === "POST") {
      createRequests += 1;
      requestHeaders = _request.headers;
    }
    for await (const _chunk of _request) {
      // Consume the multipart request before returning the GraphQL result.
    }
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({
      data: {
        createWorkspace: {
          id: "workspace-created",
          public: false,
          enableAi: false,
          createdAt: "2026-09-11T00:00:00.000Z",
        },
      },
    }));
  });
  await new Promise((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
    server.listen(0, "127.0.0.1");
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const endpoint = `http://127.0.0.1:${port}/api/graphql`;
  const gql = {
    endpoint,
    baseUrl: "https://affine.example/custom-base",
    async request(query) {
      assert.match(query, /currentUser/);
      return { currentUser };
    },
    async getConnectionAuth() {
      return {
        endpoint, cookie: "", bearer: "",
        headers: { "Content-Type": "application/json", "x-affine-version": "test-version" },
      };
    },
  };
  const registry = new ToolRegistry();
  registerWorkspaceTools(registry, gql);

  try {
    const unidentified = await registry.tools.get("create_workspace").handler({ name: "No identity" });
    assert.equal(unidentified.isError, true, "missing creator identity must fail before workspace creation");
    assert.equal(createRequests, 0, "identity lookup failure must not create a workspace");
    currentUser = { id: "workspace-creator" };
    const result = await registry.tools.get("create_workspace").handler({ name: "UX recovery" });
    assert.match(requestHeaders["content-type"], /^multipart\/form-data; boundary=[^,]+$/);
    assert.equal(requestHeaders["x-affine-version"], "test-version");
    const receipt = parseResult(result);
    assert.equal(result.isError, undefined, "partial workspace creation must remain an OK receipt");
    assert.equal(receipt.ok, true);
    assert.equal(receipt.status, "partial");
    assert.equal(receipt.syncStatus, "partial");
    assert.equal(receipt.id, "workspace-created");
    assert.equal(receipt.workspaceId, "workspace-created");
    assert.equal(typeof receipt.firstDocId, "string");
    assert.equal(receipt.requiresManualRepair, true);
    assert.match(receipt.message, /No automatic retry is scheduled/i);
    assert.match(receipt.recoveryGuidance, /read workspace .*document .* before/i);
    assert.match(receipt.recoveryGuidance, /timed-out write may have persisted/i);
    assert.match(receipt.recoveryGuidance, /do not call create_workspace again/i);
    assert.match(receipt.url, /https:\/\/affine\.example\/custom-base\/workspace\/workspace-created/);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

async function testCollectionRulesOnlyReadRequiredLegacyTitles() {
  const workspaceId = "workspace-ux";
  const fixture = await createRealtimeFixture({
    rootSnapshot: encodeWorkspaceRoot([
      { id: "canonical", title: "Current title", tags: ["Reviewed"] },
      { id: "legacy", title: null, tags: ["Reviewed"] },
      { id: "inaccessible", title: null, tags: ["Draft"] },
      { id: "untitled", title: "", tags: ["Reviewed"] },
    ]),
  });
  for (const id of ["canonical", "inaccessible", "untitled"]) {
    fixture.setDocumentLoadError(id, { name: "ACCESS_DENIED", message: "Snapshot is unavailable" });
  }
  const legacyDoc = new Y.Doc();
  legacyDoc.getMap("meta").set("title", "Legacy title");
  fixture.setDocumentSnapshot("legacy", Buffer.from(Y.encodeStateAsUpdate(legacyDoc)).toString("base64"));
  legacyDoc.destroy();

  const call = async (name, input) => parseResult(await fixture.registry.tools.get(name).handler(input));
  const tag = { field: "tag", operator: "equals", value: "Reviewed" };
  const title = { field: "title", operator: "contains", value: "title" };
  try {
    const { id: collectionId } = await call("create_collection", { name: "Reviewed docs" });
    const update = (match, filters) => call("update_collection_rules", { collectionId, rules: { match, filters } });

    fixture.documentLoads.length = 0;
    const byTagAndId = await update("all", [
      tag, { field: "docId", operator: "in", value: ["canonical", "legacy"] },
    ]);
    assert.deepEqual(byTagAndId.allowList, ["canonical", "legacy"]);
    assert.deepEqual(fixture.documentLoads, [workspaceId, workspaceId]);

    fixture.documentLoads.length = 0;
    assert.deepEqual((await update("all", [])).allowList, []);
    assert.deepEqual(fixture.documentLoads, [workspaceId, workspaceId]);

    fixture.documentLoads.length = 0;
    assert.deepEqual((await update("all", [tag, title])).allowList, ["canonical", "legacy"]);
    assert.deepEqual(fixture.documentLoads, [workspaceId, "legacy", workspaceId]);

    fixture.documentLoads.length = 0;
    const inaccessibleId = { field: "docId", operator: "equals", value: "inaccessible" };
    assert.deepEqual((await update("any", [inaccessibleId, tag, title])).allowList,
      ["canonical", "legacy", "inaccessible", "untitled"]);
    assert.deepEqual(fixture.documentLoads, [workspaceId, workspaceId]);

    fixture.documentLoads.length = 0;
    const beforeFailure = fixture.pushCount;
    await assert.rejects(() => update("all", [title]), /snapshot is unavailable/i);
    assert.deepEqual(fixture.documentLoads, [workspaceId, "legacy", "inaccessible"]);
    assert.equal(fixture.pushCount, beforeFailure, "required but unavailable title must not partially change the allow-list");
    const stored = await call("get_collection", { collectionId });
    assert.deepEqual(stored.allowList, ["canonical", "legacy", "inaccessible", "untitled"]);
  } finally { await fixture.close(); }
}

async function testOrganizerDoesNotCreateDanglingOrUnconfirmedRecords() {
  const workspaceId = "workspace-ux";
  const page = { id: "doc-1", title: "Launch notes" };
  const fixture = await createRealtimeFixture();
  const call = async (name, input) => parseResult(await fixture.registry.tools.get(name).handler(input));
  try {
    await assert.rejects(call("create_collection", { name: "Launch" }), { code: "workspace_root_unavailable" });
    assert.equal(fixture.pushCount, 0);
    fixture.setRootSnapshot(encodeWorkspaceRoot([page]));
    const rules = { filters: [{ field: "title", operator: "startsWith", value: "Launch" }] };
    const collection = await call("create_collection", { name: "Launch", rules });
    assert.deepEqual(collection.allowList, [page.id]);
    const before = fixture.pushCount;
    await assert.rejects(call("add_doc_to_collection", { collectionId: collection.id, docId: "ghost" }), {
      code: "organize_target_not_found",
    });
    await call("add_doc_to_collection", { collectionId: collection.id, docId: page.id });
    assert.equal(fixture.pushCount, before, "invalid or already satisfied membership must not write");
    fixture.setPushSnapshotOverride(fixture.rootSnapshot);
    await assert.rejects(call("update_collection", { collectionId: collection.id, name: "Stale write" }), {
      code: "collection_write_unconfirmed",
    });
    fixture.setPushSnapshotOverride();

    const folder = await call("create_folder", { name: "Launch" });
    for (const type of ["doc", "tag", "collection"]) {
      await assert.rejects(call("add_organize_link", { type, folderId: folder.id, targetId: "ghost" }), {
        code: "organize_target_not_found",
      });
    }
    const link = await call("add_organize_link", { type: "doc", folderId: folder.id, targetId: page.id });
    assert.equal(link.data, page.id);
    fixture.setPushSnapshotOverride(fixture.documentSnapshot(`db$${workspaceId}$folders`));
    await assert.rejects(call("rename_folder", { folderId: folder.id, name: "Stale rename" }), {
      code: "organize_write_unconfirmed",
    });
    fixture.setPushSnapshotOverride();
    await assert.rejects(call("update_doc_icon", { docId: "ghost", icon: "🧪" }), { code: "explorer_icon_target_not_found" });
    await assert.rejects(call("update_folder_icon", { folderId: link.id, icon: "🧪" }), /folder .* was not found/i);
    const iconDocId = `db$${workspaceId}$explorerIcon`;
    const beforeIcon = fixture.pushCount;
    await assert.rejects(call("get_doc_icon", { docId: page.id }), { code: "explorer_icon_snapshot_unconfirmed" });
    await assert.rejects(call("update_doc_icon", { docId: page.id, icon: null }), { code: "explorer_icon_snapshot_unconfirmed" });
    assert.equal(fixture.pushCount, beforeIcon);
    fixture.requireExplicitMissing(iconDocId);
    assert.equal((await call("get_doc_icon", { docId: page.id })).icon, null);
    assert.equal((await call("update_doc_icon", { docId: page.id, icon: null })).cleared, true);
    assert.equal(fixture.pushCount, beforeIcon, "clearing an explicitly absent icon does not initialize storage");
    fixture.setPushMode("applied-error");
    assert.equal((await call("update_doc_icon", { docId: page.id, icon: "🧪" })).icon.unicode, "🧪");
    fixture.setPushMode("success");
    const fullIcon = fixture.documentSnapshot(iconDocId);
    const fullRoot = fixture.rootSnapshot;
    fixture.setPushSnapshotOverride(fullIcon);
    await assert.rejects(call("update_doc_icon", { docId: page.id, icon: "💡" }), { code: "explorer_icon_write_unconfirmed" });
    assert.equal((await call("get_doc_icon", { docId: page.id })).icon.unicode, "🧪");

    const partial = new Y.Doc();
    partial.getMap("unrelated").set("first", true);
    const vector = Y.encodeStateVector(partial);
    partial.getMap("unrelated").set("second", true);
    const missingDependency = Y.encodeStateAsUpdate(partial, vector);
    partial.destroy();
    const incompleteIcon = Buffer.from(missingDependency).toString("base64");
    const incompleteRoot = Buffer.from(Y.mergeUpdates([Buffer.from(fullRoot, "base64"), missingDependency])).toString("base64");

    const beforePartial = fixture.pushCount;
    fixture.setDocumentSnapshot(iconDocId, incompleteIcon);
    await assert.rejects(call("update_doc_icon", { docId: page.id, icon: null }), { code: "explorer_icon_snapshot_unconfirmed" });
    fixture.setDocumentSnapshot(iconDocId, fullIcon);
    fixture.setRootSnapshot(incompleteRoot);
    await assert.rejects(call("update_doc_icon", { docId: page.id, icon: null }), { code: "workspace_root_unavailable" });
    assert.equal(fixture.pushCount, beforePartial, "missing Yjs dependencies must block writes");
    fixture.setRootSnapshot(fullRoot);

    fixture.setPushSnapshotOverride(incompleteIcon);
    await assert.rejects(call("update_doc_icon", { docId: page.id, icon: null }), { code: "explorer_icon_write_unconfirmed" });
    fixture.setPushSnapshotOverride();
    fixture.setDocumentSnapshot(iconDocId, fullIcon);
    assert.equal((await call("get_doc_icon", { docId: page.id })).icon.unicode, "🧪");
  } finally { await fixture.close(); }
}

async function testPropertiesRejectIncompleteSnapshotsBeforeAndAfterWrites() {
  const workspaceId = "workspace-ux";
  const docId = "doc-1";
  const propertyId = "status";
  const propertiesId = `db$${workspaceId}$docProperties`;
  const fixture = await createRealtimeFixture({ rootSnapshot: encodeWorkspaceRoot([{ id: docId, title: "Task" }]) });
  const props = new Y.Doc();
  let complete;
  let incomplete;
  try {
    const record = props.getMap(docId);
    record.set("id", docId);
    record.set(`custom:${propertyId}`, "Approved");
    complete = Buffer.from(Y.encodeStateAsUpdate(props)).toString("base64");
    const previous = Y.encodeStateVector(props);
    record.set("journal", "2026-12-14");
    incomplete = Buffer.from(Y.encodeStateAsUpdate(props, previous)).toString("base64");
    const observed = new Y.Doc();
    try {
      Y.applyUpdate(observed, Buffer.from(incomplete, "base64"));
      assert.ok(observed.store.pendingStructs);
    } finally { observed.destroy(); }
  } finally { props.destroy(); }

  const clear = () => fixture.registry.tools.get("clear_doc_property").handler({ docId, property: propertyId });
  try {
    fixture.setDocumentSnapshot(propertiesId, incomplete);
    await assert.rejects(clear(), { code: "doc_property_snapshot_unconfirmed" });
    assert.equal(fixture.pushCount, 0);
    fixture.setDocumentSnapshot(propertiesId, complete);
    fixture.setPushSnapshotOverride(incomplete);
    await assert.rejects(clear(), { code: "doc_property_write_unconfirmed" });
    assert.equal(fixture.pushCount, 1);
  } finally { await fixture.close(); }
}

async function testPropertyDeleteRangeAcrossNativeHistory() {
  const { applySnapshot, recoverPropertyDependencies } = await import("../dist/propertySnapshot.js");
  const guid = "db$workspace-ux$docProperties";
  const writer = new Y.Doc();
  const recovered = new Y.Doc();
  const incomplete = new Y.Doc();
  const base64 = bytes => Buffer.from(bytes).toString("base64");
  try {
    // One writer crosses tables. A single delete range now covers the
    // missing legacy id and an overwrite already present in native history.
    const row = writer.getMap("page");
    row.set("id", "page");
    const legacy = base64(Y.encodeStateAsUpdate(writer));
    const base = Y.encodeStateVector(writer);
    row.set("id", "page");
    const first = Y.encodeStateAsUpdate(writer, base);
    row.set("updatedBy", "u0");
    const middle = Y.encodeStateVector(writer);
    row.set("id", "page");
    row.set("updatedBy", "u1");
    applySnapshot(recovered, guid, base64(Y.encodeStateAsUpdate(writer, base)));
    const patch = recoverPropertyDependencies(recovered, guid, legacy);
    assert.deepEqual(recovered.getMap("page").toJSON(), { id: "page", updatedBy: "u1" });
    const { structs } = Y.decodeUpdate(patch);
    assert.equal(structs.length, 1);
    assert.ok(structs[0].content instanceof Y.ContentDeleted);
    assert.equal(structs[0].length, 1);

    // Omit the first updatedBy write from the middle of the native range.
    const sparse = Y.mergeUpdates([first, Y.encodeStateAsUpdate(writer, middle)]);
    applySnapshot(incomplete, guid, base64(sparse));
    assert.throws(() => recoverPropertyDependencies(incomplete, guid, legacy),
      { code: "doc_property_snapshot_unconfirmed" });
  } finally {
    writer.destroy();
    recovered.destroy();
    incomplete.destroy();
  }
}

async function testPropertyRepairCommand() {
  const workspaceId = "workspace-ux";
  const scopedId = `db$${workspaceId}$docProperties`;
  const docId = "doc-1";
  const fixture = await createRealtimeFixture({ rootSnapshot: encodeWorkspaceRoot([{ id: docId }]) });
  const old = new Y.Doc();
  const native = new Y.Doc();
  const { repairDocProperties } = await import("../dist/propertyRepair.js");
  const options = { workspaceId, endpoint: fixture.endpoint };
  const run = async (...args) => {
    const { stdout } = await promisify(execFile)(process.execPath, [
      "dist/index.js", "repair-doc-properties", "--workspace-id", workspaceId, ...args,
    ], {
      timeout: 15000,
      env: {
        PATH: process.env.PATH, XDG_CONFIG_HOME: testTempPath("repair-cli"),
        AFFINE_BASE_URL: new URL(fixture.endpoint).origin, AFFINE_API_TOKEN: "ut_fixture_token",
        AFFINE_GRAPHQL_PATH: new URL(fixture.endpoint).pathname,
        AFFINE_WS_JOIN_MODE: "legacy",
      },
    });
    return JSON.parse(stdout);
  };
  try {
    old.getMap(docId).set("id", docId);
    old.getMap(docId).set("custom:obsolete", "Legacy only");
    const savedLegacy = Buffer.from(Y.encodeStateAsUpdate(old)).toString("base64");
    fixture.setDocumentSnapshot("db$docProperties", savedLegacy);
    Y.applyUpdate(native, Y.encodeStateAsUpdate(old));
    const base = Y.encodeStateVector(native);
    native.getMap(docId).set("id", docId);
    native.getMap(docId).set("custom:status", "Draft");
    native.getMap(docId).set("id", docId);
    native.getMap(docId).set("custom:status", "Ready");
    const gapped = Buffer.from(Y.encodeStateAsUpdate(native, base)).toString("base64");
    fixture.setDocumentSnapshot(scopedId, gapped);
    const preview = await run();
    assert.equal(preview.dryRun, true);
    assert.equal(fixture.pushCount, 0, "preview must not write");
    assert.equal(preview.needsRepair, true);
    assert.match(preview.revision, /^[a-f0-9]{64}$/);
    assert.deepEqual(preview.changes.find(c => c.key === "custom:status"),
      { docId, key: "custom:status", wasSet: false, isSet: true, after: "Ready" });
    assert.equal(preview.changes.some(c => c.key === "custom:obsolete"), false);
    const apply = () => repairDocProperties({ ...options, expectedRevision: preview.revision });
    native.getMap(docId).set("custom:status", "Updated");
    fixture.setDocumentSnapshot(scopedId, Buffer.from(Y.encodeStateAsUpdate(native, base)).toString("base64"));
    await assert.rejects(apply(), { code: "property_repair_stale" });
    assert.equal(fixture.pushCount, 0);
    fixture.setDocumentSnapshot(scopedId, gapped);
    fixture.setPushSnapshotOverride(encodePropertyRecords({ [docId]: { id: docId, "custom:status": "Ready" } }));
    await assert.rejects(apply(), { code: "property_repair_unconfirmed" });
    assert.equal(fixture.pushCount, 1, "do not retry an unconfirmed push");
    fixture.setPushSnapshotOverride();
    fixture.setDocumentSnapshot(scopedId, gapped);
    const applied = await run("--apply", "--expected-revision", preview.revision);
    assert.equal(applied.applied, true);
    assert.deepEqual(applied.changes, preview.changes);
    assert.deepEqual(readPropertyRecords(fixture.documentSnapshot(scopedId)), {
      [docId]: { id: docId, "custom:status": "Ready" },
    });
    assert.equal(fixture.documentSnapshot("db$docProperties"), savedLegacy);
    fixture.setDocumentLoadError("db$docProperties", { name: "DOC_ACTION_DENIED" });
    assert.equal((await apply()).needsRepair, false);
    assert.equal(fixture.pushCount, 2, "repeat repair is a no-op");
    const clear = fixture.registry.tools.get("clear_doc_property").handler;
    await clear({ docId, property: "status" });
    assert.equal(fixture.pushCount, 3, "native writes resume after repair");

    // A client still holding the pre-3.8.4 record can open a second gap by
    // overwriting the old value after the earlier id repair.
    fixture.setDocumentLoadError("db$docProperties", undefined);
    const editor = new Y.Doc();
    try {
      const repaired = Buffer.from(fixture.documentSnapshot(scopedId), "base64");
      Y.applyUpdate(editor, Buffer.from(savedLegacy, "base64"));
      Y.applyUpdate(editor, repaired);
      const start = Y.encodeStateVector(editor);
      editor.getMap(docId).set("custom:obsolete", "Current");
      const delta = Y.encodeStateAsUpdate(editor, start);
      fixture.setDocumentSnapshot(scopedId, Buffer.from(Y.mergeUpdates([repaired, delta])).toString("base64"));
      const next = await repairDocProperties(options);
      assert.equal(next.needsRepair, true);
      assert.equal((await repairDocProperties({ ...options, expectedRevision: next.revision })).applied, true);
      assert.deepEqual(readPropertyRecords(fixture.documentSnapshot(scopedId)), {
        [docId]: { id: docId, "custom:obsolete": "Current" },
      });
    } finally { editor.destroy(); }
  } finally {
    old.destroy();
    native.destroy();
    await fixture.close();
  }
}

async function testListDocPropertiesFillsGapFromUnscopedDocument() {
  const workspaceId = "workspace-ux";
  const docId = "doc-1";
  const scopedId = `db$${workspaceId}$docProperties`;
  const fixture = await createRealtimeFixture({ rootSnapshot: encodeWorkspaceRoot([{ id: docId, title: "Task" }, { id: "doc-2", title: "Other" }]) });
  const unscoped = new Y.Doc();
  const scoped = new Y.Doc();
  try {
    const defs = encodePropertyRecords({ status: { id: "status", type: "text", name: "Status" } });
    fixture.setDocumentSnapshot(`db$${workspaceId}$docCustomPropertyInfo`, defs);
    fixture.setDocumentSnapshot("db$docCustomPropertyInfo", defs);
    unscoped.getMap("doc-2").set("id", "doc-2");
    unscoped.getMap("doc-2").set("custom:archived", "Old");
    unscoped.getMap(docId).set("custom:status", "Draft");
    unscoped.getMap(docId).set("custom:old", "Retired");
    const unscopedUpdate = Y.encodeStateAsUpdate(unscoped);
    Y.applyUpdate(scoped, unscopedUpdate);
    const base = Y.encodeStateVector(scoped);
    scoped.getMap("doc-2").set("id", "doc-2");
    scoped.getMap("doc-2").set("updatedBy", "u0");
    scoped.getMap("doc-2").set("id", "doc-2");
    scoped.getMap("doc-2").set("updatedBy", "u1");
    scoped.getMap("doc-2").set("custom:status", "Approved");
    const gapped = Buffer.from(Y.encodeStateAsUpdate(scoped, base)).toString("base64");
    const probe = new Y.Doc();
    try {
      Y.applyUpdate(probe, Buffer.from(gapped, "base64"));
      assert.ok(probe.store.pendingStructs);
    } finally { probe.destroy(); }

    const list = () => fixture.registry.tools.get("list_doc_properties").handler({ docId });
    fixture.setDocumentSnapshot(scopedId, gapped);
    await assert.rejects(list(), { code: "doc_property_snapshot_unconfirmed" });

    fixture.setDocumentSnapshot("db$docProperties", Buffer.from(unscopedUpdate).toString("base64"));
    fixture.setDocumentLoadError("db$docProperties", { name: "DOC_ACTION_DENIED", message: "Access denied" });
    await assert.rejects(list(), { code: "doc_property_snapshot_unconfirmed" });
    fixture.setDocumentLoadError("db$docProperties", undefined);
    const native = parseResult(await list());
    assert.equal(native.properties[0].set, false);
    assert.deepEqual(native.orphanValues, []);
    const inspect = args => fixture.registry.tools.get("list_doc_properties").handler(args).then(parseResult);
    const both = await inspect({ docId, includeLegacy: true });
    assert.equal(both.properties[0].value, null);
    assert.equal(both.legacy.properties[0].value, "Draft");
    assert.deepEqual(both.legacy.orphanValues, [{ propertyId: "old", value: "Retired" }]);
    const recovered = await inspect({ docId: "doc-2" });
    assert.equal(recovered.properties[0].value, "Approved");
    assert.deepEqual(recovered.orphanValues, []);
    assert.equal(fixture.documentSnapshot(scopedId), gapped);
    assert.equal(fixture.pushCount, 0);

    await assert.rejects(
      fixture.registry.tools.get("clear_doc_property").handler({ docId, property: "status" }),
      { code: "doc_property_snapshot_unconfirmed" },
    );
    assert.equal(fixture.pushCount, 0);

    // A delete-only delta also needs the retired id, but not the adjacent value.
    const deleting = new Y.Doc();
    try {
      Y.applyUpdate(deleting, unscopedUpdate);
      deleting.getMap("doc-2").delete("id");
      fixture.setDocumentSnapshot(scopedId, Buffer.from(Y.encodeStateAsUpdate(deleting, base)).toString("base64"));
      assert.deepEqual((await inspect({ docId: "doc-2" })).orphanValues, []);
    } finally { deleting.destroy(); }
    fixture.setDocumentSnapshot(scopedId, gapped);
    for (const malformed of ["AAA=!", "AAAA", "AQ=="]) {
      fixture.setDocumentSnapshot(scopedId, malformed);
      await assert.rejects(list(), { code: "doc_property_snapshot_unconfirmed" });
    }
    fixture.setDocumentSnapshot(scopedId, gapped);
    fixture.requireExplicitMissing("db$docProperties", { conflictWithContent: true });
    await assert.rejects(list(), { code: "doc_property_snapshot_unconfirmed" });
    fixture.requireExplicitMissing("db$docProperties");
    fixture.setDocumentSnapshot("db$docProperties", gapped);
    await assert.rejects(list(), { code: "doc_property_snapshot_unconfirmed" });
  } finally {
    unscoped.destroy();
    scoped.destroy();
    await fixture.close();
  }
}

async function testWorkspaceMetadataReadbackAndIncompleteHierarchy() {
  const workspaceId = "workspace-ux";
  const docId = "doc-1";
  const fixture = await createRealtimeFixture({ rootSnapshot: encodeWorkspaceRoot([{ id: docId, title: "Task" }]) });
  const call = async (name, input) => parseResult(await fixture.registry.tools.get(name).handler(input));
  try {
    fixture.setPushMode("applied-error");
    assert.equal((await call("add_tag_to_doc", { docId, tag: "Reviewed" })).added, true);
    fixture.setPushMode("success");
    fixture.setPushSnapshotOverride(fixture.rootSnapshot);
    await assert.rejects(call("remove_tag_from_doc", { docId, tag: "Reviewed" }), {
      code: "workspace_tag_write_unconfirmed",
    });
    fixture.setPushSnapshotOverride();
    const property = await call("create_custom_property", { name: "Status", type: "text" });
    fixture.setPushMode("applied-error");
    const args = { docId, property: property.propertyId, value: "Ready" };
    assert.equal((await call("set_doc_property", args)).updated, true);
    const before = fixture.pushCount;
    assert.equal((await call("set_doc_property", args)).updated, false);
    assert.equal(fixture.pushCount, before);

    fixture.setPushMode("success");
    fixture.setPushSnapshotOverride(fixture.documentSnapshot(`db$${workspaceId}$docProperties`));
    await assert.rejects(call("set_doc_property", { ...args, value: "Changed" }), { code: "doc_property_write_unconfirmed" });
    await assert.rejects(call("set_doc_journal", { docId, date: "2026-12-14" }), { code: "doc_journal_write_failed" });
    assert.equal((await call("list_doc_properties", { docId })).properties[0].value, "Ready");

    fixture.setDocumentLoadError(docId, { name: "ACCESS_DENIED", message: "Snapshot is unavailable" });
    assert.equal((await call("list_workspace_tree", {})).truncated, true);
    await assert.rejects(call("get_orphan_docs", {}), { code: "workspace_hierarchy_incomplete" });
    fixture.setDocumentLoadError(docId);
    fixture.setDocumentSnapshot(docId, encodeDocBlocks([["self", { flavour: "affine:embed-linked-doc", pageId: docId }]]));
    assert.deepEqual((await call("list_children", { docId })).children, []);
  } finally { await fixture.close(); }
}

async function testTagMutationSurvivesUnavailableDocumentSnapshot() {
  const fixture = await createRealtimeFixture({
    rootSnapshot: encodeWorkspaceRoot([{ id: "doc-1", title: "Task" }]),
  });
  const args = { docId: "doc-1", tag: "Reviewed" };
  const call = async (tool, input) => parseResult(await fixture.registry.tools.get(tool).handler(input));
  fixture.setDocumentLoadError("doc-1", { name: "ACCESS_DENIED", message: "Snapshot is unavailable" });
  try {
    const added = await call("add_tag_to_doc", args);
    assert.equal(added.added, true);
    assert.equal(added.docMetaSynced, false);
    assert.match(added.warning, /snapshot could not be read/);
    assert.deepEqual(added.tags, ["Reviewed"]);
    assert.equal((await call("list_docs_by_tag", { tag: args.tag })).docs[0].id, args.docId);

    const removed = await call("remove_tag_from_doc", args);
    assert.equal(removed.removed, true);
    assert.equal(removed.docMetaSynced, false);
    assert.match(removed.warning, /snapshot could not be read/);
    assert.deepEqual(removed.tags, []);
    assert.equal((await call("list_docs_by_tag", { tag: args.tag })).totalDocs, 0);
    assert.equal(fixture.pushCount, 2);
  } finally { await fixture.close(); }
}

function encodeWorkspaceTags({ pages, options, corrupt }) {
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, Buffer.from(encodeWorkspaceRoot(pages), "base64"));
    const meta = doc.getMap("meta");
    const properties = new Y.Map();
    const tags = new Y.Map();
    meta.set("properties", properties);
    properties.set("tags", tags);
    if (options) tags.set("options", Y.Array.from(options));
    corrupt?.(meta, tags);
    return Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64");
  } finally { doc.destroy(); }
}

async function testTagNormalizationUsesExactOptionIds() {
  const rootSnapshot = encodeWorkspaceTags({
    pages: [
      { id: "legacy", title: "Legacy", tags: ["TAG-A", "Reviewed"] },
      { id: "distinct", title: "Distinct", tags: ["TAG-B", "Current"] },
    ],
    options: [
      { id: "tag-a", value: "Reviewed" },
      { id: "tag-b", value: "Current" },
      { id: "TAG-B", value: "Distinct option" },
    ],
  });
  const fixture = await createRealtimeFixture({ rootSnapshot });
  const call = async (name, input) => parseResult(await fixture.registry.tools.get(name).handler(input));
  try {
    const normalized = await call("add_tag_to_doc", { docId: "legacy", tag: "Reviewed" });
    assert.equal(normalized.added, false);
    assert.deepEqual(normalized.tags, ["Reviewed"]);
    const duplicate = await call("add_tag_to_doc", { docId: "legacy", tag: "Reviewed" });
    assert.deepEqual(duplicate.tags, ["Reviewed"]);
    assert.equal(fixture.pushCount, 1);
    const distinct = await call("add_tag_to_doc", { docId: "distinct", tag: "Current" });
    assert.deepEqual(distinct.tags, ["Distinct option", "Current"]);
    const persisted = new Y.Doc();
    try {
      Y.applyUpdate(persisted, Buffer.from(fixture.rootSnapshot, "base64"));
      const pages = persisted.getMap("meta").get("pages");
      assert.deepEqual(pages.get(0).get("tags").toArray(), ["tag-a"]);
      assert.deepEqual(pages.get(1).get("tags").toArray(), ["TAG-B", "tag-b"]);
    } finally { persisted.destroy(); }
  } finally { await fixture.close(); }
}

async function testDeleteTagRequiresCompleteNativeReadback() {
  const pages = [{ id: "doc-1", title: "Task", tags: ["tag-a"] }];
  const options = [{ id: "tag-a", value: "Reviewed" }];
  const rootSnapshot = encodeWorkspaceTags({ pages, options });
  const fixture = await createRealtimeFixture({ rootSnapshot });
  const remove = () => fixture.registry.tools.get("delete_tag").handler({ tag: "Reviewed" });
  try {
    const invalidReadbacks = [
      emptyWorkspaceRoot(),
      encodeWorkspaceTags({ pages: [] }),
      encodeWorkspaceTags({ pages: [], options: [], corrupt: (meta) => meta.delete("pages") }),
      encodeWorkspaceTags({ pages: [], options: [], corrupt: (meta) => meta.set("pages", []) }),
      encodeWorkspaceTags({ pages: [], options: [], corrupt: (_meta, tags) => tags.set("options", []) }),
      encodeWorkspaceTags({ pages: [], options: [{ id: "tag-a" }] }),
      encodeWorkspaceTags({ pages: [], options: [], corrupt: (meta) => meta.get("pages").push([new Y.Map()]) }),
      encodeWorkspaceTags({ pages, options: [], corrupt: (meta) => meta.get("pages").get(0).set("tags", {}) }),
    ];
    for (const invalid of invalidReadbacks) {
      fixture.setRootSnapshot(rootSnapshot);
      fixture.setPushSnapshotOverride(invalid);
      await assert.rejects(remove(), { code: "workspace_tag_write_unconfirmed" });
    }

    fixture.setRootSnapshot(rootSnapshot);
    fixture.setPushSnapshotOverride();
    const deleted = parseResult(await remove());
    assert.equal(deleted.deleted, true);
    assert.equal(deleted.affectedDocs, 1);
    const persisted = new Y.Doc();
    try {
      Y.applyUpdate(persisted, Buffer.from(fixture.rootSnapshot, "base64"));
      const meta = persisted.getMap("meta");
      assert.deepEqual(meta.get("properties").get("tags").get("options").toArray(), []);
      assert.deepEqual(meta.get("pages").get(0).get("tags").toArray(), []);
    } finally { persisted.destroy(); }

    fixture.setRootSnapshot(encodeWorkspaceTags({ pages: [], options }));
    const empty = parseResult(await remove());
    assert.equal(empty.deleted, true);
    assert.equal(empty.affectedDocs, 0);
  } finally { await fixture.close(); }
}

async function testDeleteTagRejectsMalformedInventoryBeforeWriting() {
  const pages = [
    { id: "first", title: "Task", tags: ["tag-a"] },
    { id: "second", title: "Another task" },
  ];
  const options = [{ id: "tag-a", value: "Reviewed" }];
  const fixture = await createRealtimeFixture();
  const remove = () => fixture.registry.tools.get("delete_tag").handler({ tag: "Reviewed" });
  try {
    for (const corrupt of [
      meta => meta.get("pages").get(1).set("tags", ["tag-a"]),
      meta => meta.get("pages").get(1).set("tags", Y.Array.from(["tag-a", 42])),
      meta => meta.get("pages").get(1).set("tags", null),
      meta => meta.get("pages").get(1).delete("id"),
      (_meta, tags) => tags.get("options").push([{ id: "unreadable" }]),
    ]) {
      const root = encodeWorkspaceTags({ pages, options, corrupt });
      fixture.setRootSnapshot(root);
      await assert.rejects(remove(), { code: "tag_storage_invalid" });
      assert.equal(fixture.pushCount, 0);
      assert.equal(fixture.rootSnapshot, root, "a malformed inventory must not remove the registry option or any page reference");
    }
  } finally { await fixture.close(); }
}

async function testRemoveDocumentTagRejectsMalformedStorage() {
  const options = [{ id: "tag-a", value: "Reviewed" }];
  const pages = [{ id: "doc-1", title: "Task", tags: ["tag-a"] }];
  const valid = encodeWorkspaceTags({ pages, options });
  const fixture = await createRealtimeFixture();
  const remove = () => fixture.registry.tools.get("remove_tag_from_doc").handler({ docId: "doc-1", tag: "Reviewed" });
  try {
    const malformed = [
      encodeWorkspaceTags({ pages, options, corrupt: meta => meta.get("pages").get(0).set("tags", ["tag-a"]) }),
      encodeWorkspaceTags({ pages, options, corrupt: meta => meta.get("pages").get(0).set("tags", null) }),
      encodeWorkspaceTags({ pages, options, corrupt: meta => meta.get("pages").get(0).set("tags", Y.Array.from([42])) }),
    ];
    for (const root of malformed) {
      fixture.setRootSnapshot(root);
      await assert.rejects(remove(), { code: "tag_storage_invalid" });
      assert.equal(fixture.pushCount, 0);
    }
    for (const root of [...malformed, valid]) {
      fixture.setRootSnapshot(valid);
      fixture.setPushSnapshotOverride(root);
      const before = fixture.pushCount;
      await assert.rejects(remove(), { code: "workspace_tag_write_unconfirmed" });
      assert.equal(fixture.pushCount, before + 1, "uncertain removal must not replay the write");
    }

    const absent = encodeWorkspaceTags({ pages: [{ id: "doc-1", title: "Task" }], options });
    fixture.setRootSnapshot(valid);
    fixture.setPushSnapshotOverride(absent);
    assert.equal(parseResult(await remove()).removed, true, "an absent tag field can confirm removal");
    assert.equal(parseResult(await remove()).removed, false, "removing from a page with no tags is a no-op");
  } finally { await fixture.close(); }
}

async function testWorkspaceBlueprintCommitsOneCompleteSubtree() {
  const fixture = await createRealtimeFixture();
  const create = fixture.registry.tools.get("create_workspace_blueprint").handler;
  const list = fixture.registry.tools.get("list_organize_nodes").handler;
  const request = { rootFolderName: "Plan", childFolderNames: ["Second", "First", "Second"] };
  const storageDocId = "db$workspace-ux$folders";
  try {
    fixture.setPushMode("error");
    const failure = parseResult(await create(request));
    assert.equal(failure.ok, false);
    assert.equal(failure.retryable, false);
    assert.match(failure.recoveryGuidance, /list_organize_nodes/);
    assert.equal(failure.storageDocId, storageDocId);
    assert.equal(typeof failure.rootFolderId, "string");
    assert.equal(fixture.pushCount, 1);
    assert.deepEqual(parseResult(await list({})).nodes, [], "a rejected write leaves no partial root");

    fixture.setPushMode("success");
    const result = parseResult(await create(request));
    assert.equal(fixture.pushCount, 2, "a successful blueprint needs only one additional write");
    assert.equal(result.storageDocId, storageDocId);
    assert.equal(result.childFolderCount, 2);
    assert.deepEqual(result.childFolders.map(child => child.data), ["Second", "First"]);
    const nodes = parseResult(await list({})).nodes;
    assert.equal(nodes.length, 3);
    assert.deepEqual(nodes.filter(node => node.parentId === result.rootFolderId).map(node => node.data), ["Second", "First"]);

    fixture.setPushMode("applied-error");
    const uncertain = parseResult(await create({ ...request, rootFolderName: "Second Plan" }));
    assert.equal(uncertain.ok, false);
    assert.equal(uncertain.retryable, false);
    assert.equal(fixture.pushCount, 3, "an unconfirmed write must never retry automatically");
    const after = parseResult(await list({})).nodes;
    assert.equal(after.find(node => node.id === uncertain.rootFolderId)?.data, "Second Plan");
    assert.deepEqual(after.filter(node => node.parentId === uncertain.rootFolderId).map(node => node.data), ["Second", "First"]);
  } finally { await fixture.close(); }
}

function testMultipartHeaderFramingIsCaseInsensitive() {
  assert.deepEqual(buildMultipartHeaders({
    Authorization: "Bearer test",
    "X-Trace": "request",
    "CoNtEnT-Length": "1",
    "Content-Type": "application/json",
    "Transfer-Encoding": "chunked",
  }, { "content-type": "multipart/form-data; boundary=generated" }), {
    Authorization: "Bearer test",
    "X-Trace": "request",
    "content-type": "multipart/form-data; boundary=generated",
  });
}

async function testDatabaseRowCreators() {
  const workspaceId = "workspace-row-creators";
  const docId = "row-creator-doc";
  const fixture = await createRealtimeFixture({
    workspaceId,
    rootSnapshot: encodeWorkspaceRoot([{ id: docId, title: "Row creators" }]),
  });
  const page = new Y.Doc();
  const blocks = page.getMap("blocks");
  for (const [id, flavour, childIds] of [
    ["page", "affine:page", ["note"]],
    ["note", "affine:note", []],
  ]) {
    const block = new Y.Map();
    block.set("sys:id", id);
    block.set("sys:flavour", flavour);
    block.set("sys:version", 1);
    const children = new Y.Array();
    children.push(childIds);
    block.set("sys:children", children);
    blocks.set(id, block);
  }
  fixture.setDocumentSnapshot(docId, Buffer.from(Y.encodeStateAsUpdate(page)).toString("base64"));
  page.destroy();

  const call = async (name, args) => parseResult(await fixture.registry.tools.get(name).handler({ workspaceId, docId, ...args }));
  const withPage = callback => {
    const doc = new Y.Doc();
    try {
      Y.applyUpdate(doc, Buffer.from(fixture.documentSnapshot(docId), "base64"));
      return callback(doc);
    } finally { doc.destroy(); }
  };
  const rowMetadata = id => withPage(doc => {
    const row = doc.getMap("blocks").get(id);
    return { creator: row.get("prop:meta:createdBy"), createdAt: row.get("prop:meta:createdAt") };
  });
  const assertCreator = (id, creator, earliest) => {
    const metadata = rowMetadata(id);
    assert.equal(metadata.creator, creator, `${id} uses the identity at row creation`);
    assert.equal(typeof metadata.createdAt, "number", `${id} has native creation time`);
    assert.ok(metadata.createdAt >= earliest && metadata.createdAt <= Date.now(), `${id} creation time is from this operation`);
    return metadata;
  };

  try {
    const database = await call("append_block", { type: "database" });
    const databaseBlockId = database.blockId;
    for (const identity of [null, { id: 42 }, new Error("identity lookup failed")]) {
      fixture.setCurrentUser(identity);
      for (const [name, args] of [
        ["add_database_row", { databaseBlockId, cells: { title: "Must not exist" } }],
        ["compose_database_from_intent", { intent: "task_board", seedRows: [{ title: "Must not exist" }] }],
        ["append_block", { type: "paragraph", text: "Must not exist", placement: { parentId: databaseBlockId } }],
        ["append_markdown", { markdown: "Must not exist", strict: true, placement: { parentId: databaseBlockId } }],
        ["append_markdown", { markdown: "Must not exist", strict: false, placement: { parentId: databaseBlockId } }],
      ]) {
        const before = fixture.documentSnapshot(docId);
        const pushesBefore = fixture.pushCount;
        await assert.rejects(call(name, args), /identity|authenticated|current.*user|creator/i);
        assert.equal(fixture.documentSnapshot(docId), before, `${name} identity failure preserves the page, including database count`);
        assert.equal(fixture.pushCount, pushesBefore, `${name} identity failure persists no partial row or empty database`);
      }
    }

    const queriesBeforeEmpty = fixture.currentUserQueries;
    const empty = await call("compose_database_from_intent", { intent: "task_board", seedRows: [] });
    assert.deepEqual(empty.rowBlockIds, [], "columns-only composition remains supported without creator identity");
    assert.equal(fixture.currentUserQueries, queriesBeforeEmpty, "columns-only composition does not resolve an unused creator");

    fixture.setCurrentUser({ id: "row-creator-A" });
    let earliest = Date.now();
    const direct = await call("add_database_row", { databaseBlockId, cells: { title: "Direct row" } });
    const original = assertCreator(direct.rowBlockId, "row-creator-A", earliest);
    earliest = Date.now();
    const linked = await call("add_database_row", { databaseBlockId, cells: {}, linkedDocId: "linked-page" });
    assertCreator(linked.rowBlockId, "row-creator-A", earliest);
    earliest = Date.now();
    const composed = await call("compose_database_from_intent", {
      intent: "task_board", seedRows: [{ title: "Composed first" }, { title: "Composed second" }],
    });
    assert.equal(composed.rowBlockIds.length, 2);
    for (const id of composed.rowBlockIds) assertCreator(id, "row-creator-A", earliest);
    earliest = Date.now();
    const appended = await call("append_block", { type: "paragraph", text: "Generic row", placement: { parentId: databaseBlockId } });
    assertCreator(appended.blockId, "row-creator-A", earliest);
    earliest = Date.now();
    const markdown = await call("append_markdown", { markdown: "First row\n\nSecond row", strict: true, placement: { parentId: databaseBlockId } });
    assert.equal(markdown.blockIds.length, 2);
    for (const id of markdown.blockIds) assertCreator(id, "row-creator-A", earliest);

    fixture.setCurrentUser({ id: "row-creator-B" });
    await call("update_database_row", { databaseBlockId, rowBlockId: direct.rowBlockId, cells: { title: "Updated by B" } });
    assert.deepEqual(rowMetadata(direct.rowBlockId), original, "ordinary updates preserve creator and original creation time");
    await call("move_block", { blockId: direct.rowBlockId, placement: { parentId: "note" } });
    assert.deepEqual(rowMetadata(direct.rowBlockId), original, "moving an existing row preserves creation metadata");
    earliest = Date.now();
    const afterSwitch = await call("add_database_row", { databaseBlockId, cells: { title: "Created by B" } });
    assertCreator(afterSwitch.rowBlockId, "row-creator-B", earliest);

    withPage(doc => {
      const row = doc.getMap("blocks").get(afterSwitch.rowBlockId);
      row.delete("prop:meta:createdBy");
      row.delete("prop:meta:createdAt");
      fixture.setDocumentSnapshot(docId, Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64"));
    });
    await call("update_database_row", { databaseBlockId, rowBlockId: afterSwitch.rowBlockId, cells: { title: "Legacy row edited" } });
    assert.deepEqual(rowMetadata(afterSwitch.rowBlockId), { creator: undefined, createdAt: undefined }, "editing legacy rows never backfills creation metadata");
  } finally { await fixture.close(); }
}

async function testDatabaseNativeCreationCells() {
  const workspaceId = "workspace-native-creation-cells";
  const docId = "native-creation-cells";
  const databaseBlockId = "database";
  const fixture = await createRealtimeFixture({ workspaceId });
  const page = new Y.Doc();
  const map = values => new Y.Map(Object.entries(values));
  const array = values => {
    const result = new Y.Array();
    result.push(values);
    return result;
  };
  const blocks = page.getMap("blocks");
  const cells = new Y.Map();
  const rowIds = [];
  const expected = new Map();
  const creator = "original-user-id";
  const createdAt = 1_700_000_000_000;
  const addRow = (id, metadata, rowCells) => {
    rowIds.push(id);
    const title = new Y.Text();
    title.insert(0, id, { bold: true });
    blocks.set(id, map({
      "sys:id": id,
      "sys:flavour": "affine:paragraph",
      "sys:children": array([]),
      "prop:text": title,
      ...metadata,
    }));
    if (rowCells !== undefined) cells.set(id, rowCells);
  };
  const nativeEntries = [
    ["no-row-cells", undefined],
    ["null-row-cells", null],
    ["empty-row-cells", new Y.Map()],
    ["null-entry", map({ author: null, created: null })],
    ["empty-entry", map({ author: new Y.Map(), created: {} })],
    ["null-value", map({ author: map({ value: null }), created: map({ value: null }) })],
    ["stale-value", map({ author: map({ value: "wrong-user" }), created: map({ value: 123 }) })],
  ];
  for (const [id, rowCells] of nativeEntries) {
    if (rowCells instanceof Y.Map) {
      rowCells.set("ordinary", map({ value: "manually entered text" }));
      rowCells.set("number", map({ value: 7 }));
    }
    addRow(id, { "prop:meta:createdBy": creator, "prop:meta:createdAt": createdAt }, rowCells);
    expected.set(id, [creator, createdAt]);
  }
  const metadataCases = [
    ["legacy", {}],
    ["null-metadata", { "prop:meta:createdBy": null, "prop:meta:createdAt": null }],
    ["wrong-types", { "prop:meta:createdBy": 42, "prop:meta:createdAt": String(createdAt) }],
    ["empty-creator", { "prop:meta:createdBy": "", "prop:meta:createdAt": false }],
    ["blank-creator", { "prop:meta:createdBy": " \t", "prop:meta:createdAt": NaN }],
    ["object-metadata", { "prop:meta:createdBy": { id: creator }, "prop:meta:createdAt": {} }],
    ["infinite-time", { "prop:meta:createdBy": creator, "prop:meta:createdAt": Infinity }],
    ["zero-time", { "prop:meta:createdBy": creator, "prop:meta:createdAt": 0 }],
  ];
  for (const [id, metadata] of metadataCases) {
    // Invalid/missing metadata must not fall back to stale cells or the current user.
    addRow(id, metadata, map({ author: map({ value: "stale-user" }), created: map({ value: 123 }) }));
    expected.set(id, [id === "infinite-time" || id === "zero-time" ? creator : null, id === "zero-time" ? 0 : null]);
  }
  blocks.set(databaseBlockId, map({
    "sys:id": databaseBlockId,
    "sys:flavour": "affine:database",
    "sys:children": array(rowIds),
    "prop:columns": array([
      map({ id: "title", name: "Title", type: "title", data: {} }),
      map({ id: "author", name: "Owner", type: "created-by", data: {} }),
      map({ id: "created", name: "Opened", type: "created-time", data: {} }),
      map({ id: "ordinary", name: "Created by", type: "rich-text", data: {} }),
      map({ id: "number", name: "Count", type: "number", data: {} }),
    ]),
    "prop:cells": cells,
  }));
  fixture.setDocumentSnapshot(docId, Buffer.from(Y.encodeStateAsUpdate(page)).toString("base64"));
  page.destroy();
  const before = fixture.documentSnapshot(docId);
  const call = async args => parseResult(await fixture.registry.tools.get("read_database_cells").handler({
    workspaceId, docId, databaseBlockId, ...args,
  }));
  try {
    const result = await call({});
    assert.deepEqual(result.rows.map(row => row.rowBlockId), rowIds);
    for (const row of result.rows) {
      const [expectedCreator, expectedTime] = expected.get(row.rowBlockId);
      assert.deepEqual(row.cells.Owner, { columnId: "author", type: "created-by", value: expectedCreator }, row.rowBlockId);
      assert.deepEqual(row.cells.Opened, { columnId: "created", type: "created-time", value: expectedTime }, row.rowBlockId);
      assert.equal(row.title, row.rowBlockId);
      assert.deepEqual(row.titleDeltas, [{ insert: row.rowBlockId, attributes: { bold: true } }]);
      assert.equal(row.linkedDocId, null);
      assert.equal(row.cells.Title, undefined);
    }
    const ordinary = result.rows.find(row => row.rowBlockId === "stale-value");
    assert.deepEqual(ordinary.cells["Created by"], {
      columnId: "ordinary", type: "rich-text", value: "manually entered text", deltas: [{ insert: "manually entered text" }],
    }, "native behavior is selected by type, not display name");
    assert.deepEqual(ordinary.cells.Count, { columnId: "number", type: "number", value: 7 });
    assert.equal(result.rows[0].cells.Count, undefined, "missing ordinary cells remain omitted");

    for (const columns of [["author", "created"], ["Owner", "Opened"], [" owner ", "OPENED"]]) {
      const filtered = await call({ columns, rowBlockIds: ["zero-time", "no-row-cells"] });
      assert.deepEqual(filtered.rows.map(row => row.rowBlockId), ["zero-time", "no-row-cells"]);
      for (const row of filtered.rows) {
        assert.deepEqual(Object.keys(row.cells).sort(), ["Opened", "Owner"]);
        assert.equal(row.cells.Owner.value, creator);
        assert.equal(row.cells.Opened.value, row.rowBlockId === "zero-time" ? 0 : createdAt);
      }
    }
    const titleOnly = await call({ columns: ["title"], rowBlockIds: ["stale-value"] });
    assert.deepEqual(titleOnly.rows[0].cells, {});
    assert.equal(titleOnly.rows[0].title, "stale-value");
    const ordinaryOnly = await call({ columns: ["Created by"], rowBlockIds: ["stale-value"] });
    assert.deepEqual(Object.keys(ordinaryOnly.rows[0].cells), ["Created by"]);
    assert.equal(fixture.documentSnapshot(docId), before, "reads preserve persisted metadata and cells");
    assert.equal(fixture.pushCount, 0, "reads never persist backfilled metadata");
    assert.equal(fixture.currentUserQueries, 0, "reads never substitute the authenticated user's identity");
  } finally { await fixture.close(); }
}

await testDatabaseNativeCreationCells();
await testDatabaseRowCreators();
await testMissingAndEmptyWorkspaceRoots();
await testWorkspaceTreeCyclesAndLimits();
await testHierarchyRequiresReadableInventoryAndParent();
await testReadDocIterationAndParents();
await testMoveDocWithDanglingLinks();
await testMarkdownReplacementRejectsRootReferences();
await testAppendBlockOperationDispatchBoundary();
await testUpdateDocTitleRejectsMissingDoc();
await testUpdateDocTitleRejectsIncompleteOrAmbiguousSnapshots();
await testIncompleteSnapshotReadPolicy();
await testDocPropertyToolsRejectMissingDoc();
await testCheckboxPropertyRejectsUnrecognizedValues();
await testCustomPropertyRecordIdentity();
await testTemplateVariablesTagsAndCanvasOwnership();
await testSemanticPageExplicitlyEmptySections();
await testNativeJournalRoundTrip();
await testNativeJournalFailsClosed();
await testNativeJournalWriteAcknowledgements();
await testSearchContinuationAndBrowserUrls();
await testTagMutationSurvivesUnavailableDocumentSnapshot();
await testTagNormalizationUsesExactOptionIds();
await testDeleteTagRequiresCompleteNativeReadback();
await testDeleteTagRejectsMalformedInventoryBeforeWriting();
await testRemoveDocumentTagRejectsMalformedStorage();
await testWorkspaceBlueprintCommitsOneCompleteSubtree();
await testCollectionRulesOnlyReadRequiredLegacyTitles();
await testOrganizerDoesNotCreateDanglingOrUnconfirmedRecords();
await testWorkspaceMetadataReadbackAndIncompleteHierarchy();
await testPropertiesRejectIncompleteSnapshotsBeforeAndAfterWrites();
await testListDocPropertiesFillsGapFromUnscopedDocument();
await testPropertyDeleteRangeAcrossNativeHistory();
await testPropertyRepairCommand();
testMultipartHeaderFramingIsCaseInsensitive();
await testDiscoveryWithMalformedWorkspaceTimestamps();
await testUnicodeTitleDiscovery();
await testListDocsRequiresInventory();
await testPartialWorkspaceRecoveryReceipt();
console.log("Discovery UX tests passed");
