#!/usr/bin/env node
import "./require-destructive-test-safety.mjs";
import assert from "node:assert/strict";
import * as Y from "yjs";
import { WebSocketServer } from "ws";
import { z } from "zod/v3";
import { registerPatchTools } from "../dist/tools/patch.js";
import { documentRevision } from "../dist/util/documentRevision.js";

// This Socket.IO fixture implements only the legacy handshake and no HTTP discovery endpoint.
process.env.AFFINE_WS_JOIN_MODE = "legacy";
const workspaceId = "patch-test-workspace";
const docId = "patch-test-page";
const workspace = new Y.Doc();
const pageMetadata = new Y.Map();
pageMetadata.set("id", docId);
const pages = new Y.Array();
pages.push([pageMetadata]);
workspace.getMap("meta").set("pages", pages);
const document = new Y.Doc();
const blocks = document.getMap("blocks");
function addBlock(id, flavour, children = [], type, value) {
  const block = new Y.Map();
  const childArray = new Y.Array();
  childArray.push(children);
  block.set("sys:id", id);
  block.set("sys:flavour", flavour);
  block.set("sys:children", childArray);
  if (type) block.set("prop:type", type);
  if (value !== undefined) block.set("prop:text", new Y.Text(value));
  blocks.set(id, block);
  return block;
}

addBlock("page", "affine:page", ["note", "surface"]);
addBlock("note", "affine:note", ["heading", "body", "image", "table", "task", "next", "tail", "database"]);
addBlock("surface", "affine:surface");
addBlock("heading", "affine:paragraph", [], "h2", "Heading");
addBlock("body", "affine:paragraph", [], "text", "Before");
const image = addBlock("image", "affine:image");
image.set("prop:sourceId", "fixture-image-blob");
const table = addBlock("table", "affine:table");
table.set("prop:cells.r:c.text", new Y.Text("Keep this cell"));
const task = addBlock("task", "affine:list", ["nested"], "todo", "Keep this label");
task.set("prop:checked", false);
addBlock("nested", "affine:list", [], "bulleted", "Keep nested");
addBlock("next", "affine:paragraph", [], "h2", "Next heading");
addBlock("tail", "affine:paragraph", [], "text", "Keep outside section");
addBlock("database", "affine:database", ["row"]);
addBlock("row", "affine:paragraph", [], "text", "Keep database row");
const documents = new Map([[workspaceId, workspace], [docId, document]]);
const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
let pushes = 0;
let dropWrite = false;
let partialSnapshot;
let partialReadback = false;
const dependent = new Y.Doc();
dependent.getMap("fixture").set("base", true);
const baseVector = Y.encodeStateVector(dependent);
dependent.getMap("fixture").set("delta", true);
const deltaWithoutBase = Y.encodeStateAsUpdate(dependent, baseVector);
dependent.destroy();
server.on("connection", socket => {
  socket.send(`0${JSON.stringify({ sid: "patch-engine", upgrades: [], pingInterval: 25000, pingTimeout: 20000, maxPayload: 1_000_000 })}`);
  socket.on("message", message => {
    const packet = String(message);
    if (packet === "2") { socket.send("3"); return; }
    if (packet.startsWith("40")) { socket.send('40{"sid":"patch-socket"}'); return; }
    if (!packet.startsWith("42")) return;
    const index = packet.indexOf("[");
    const ackId = packet.slice(2, index);
    const [event, input = {}] = JSON.parse(packet.slice(index));
    let acknowledgment;
    if (event === "space:join") acknowledgment = undefined;
    else if (event === "space:load-doc") {
      const doc = documents.get(input.docId);
      const update = doc ? Y.encodeStateAsUpdate(doc) : undefined;
      const snapshot = update && input.docId === partialSnapshot ? Y.mergeUpdates([update, deltaWithoutBase]) : update;
      acknowledgment = { data: snapshot ? { missing: Buffer.from(snapshot).toString("base64") } : {} };
    } else if (event === "space:push-doc-update") {
      const target = documents.get(input.docId);
      assert.ok(target);
      if (input.docId === docId) pushes += 1;
      if (input.docId !== docId || !dropWrite) Y.applyUpdate(target, Buffer.from(input.update, "base64"));
      if (partialReadback && input.docId === docId) partialSnapshot = docId;
      acknowledgment = { data: { accepted: true, timestamp: pushes } };
    } else throw new Error(`Unexpected socket event ${event}`);
    socket.send(`43${ackId}${JSON.stringify(acknowledgment === undefined ? [] : [acknowledgment])}`);
  });
});
await new Promise((resolve, reject) => { server.once("listening", resolve); server.once("error", reject); });

const tools = new Map();
registerPatchTools({ registerTool(name, definition, handler) { tools.set(name, { definition, handler }); } }, {
  async getConnectionAuth() { return { endpoint: `http://127.0.0.1:${server.address().port}/graphql` }; },
}, { workspaceId });
async function call(name, args = {}) {
  const { definition, handler } = tools.get(name);
  const input = z.object(definition.inputSchema).parse({ docId, ...args });
  const result = await handler(input);
  return result.structuredContent;
}

try {
  const section = { headingBlockId: "heading", markdown: "**After**\n\n- [x] Keep this label" };
  const beforeRevision = documentRevision(document);
  const preview = await call("preview_doc_changes", { section });
  assert.equal(preview.revision, beforeRevision);
  assert.equal(preview.changedCount, 2);
  assert.equal(pushes, 0);
  assert.equal(documentRevision(document), beforeRevision);
  assert.deepEqual(preview.changes.map(change => [change.blockId, change.before, change.after]), [
    ["body", "Before", "**After**"],
    ["task", "- [ ] Keep this label", "- [x] Keep this label"],
  ]);
  const complete = await call("preview_doc_changes", {
    edits: [{ blockId: "body", markdown: "x".repeat(799) + "…" }],
  });
  assert.equal(complete.changes[0].after, "x".repeat(799) + "…");
  assert.deepEqual(complete.warnings, [], "a real ellipsis is not a truncation marker");
  for (const [cluster, cut] of [["🚀", 1], ["👩🏽‍💻", 3], ["कु", 1]]) {
    const prefix = "x".repeat(799 - cut);
    const clipped = await call("preview_doc_changes", {
      edits: [{ blockId: "body", markdown: prefix + cluster + " end" }],
    });
    assert.equal(clipped.changes[0].after, prefix + "…", "preview should retain only complete characters");
    assert.match(clipped.warnings.join(" "), /shortened/);
  }
  assert.equal(pushes, 0);
  assert.equal(documentRevision(document), beforeRevision);
  const checks = preview.changes.map(({ blockId, hash }) => ({ blockId, hash }));
  assert.equal((await call("verify_doc_changes", { checks })).verified, false);
  await assert.rejects(call("replace_section", section), /expectedRevision/);
  await assert.rejects(call("preview_doc_changes", { section, edits: [{ blockId: "body", markdown: "Invalid" }] }), /exactly one/);
  await assert.rejects(call("preview_doc_changes", { edits: [{ blockId: "row", markdown: "Invalid" }] }), /not reachable/);
  await assert.rejects(call("preview_doc_changes", { edits: [{ blockId: "image", markdown: "Invalid" }] }), /not a supported/);
  await assert.rejects(call("preview_doc_changes", { edits: [{ blockId: "body", markdown: "## Unsupported heading" }] }), /same block kind/);
  await assert.rejects(call("replace_section", { ...section, markdown: "Mismatched count", expectedRevision: beforeRevision }), /one Markdown block/);
  assert.equal(pushes, 0);
  const oldText = task.get("prop:text");
  const bodyText = blocks.get("body").get("prop:text");
  const parentOrder = blocks.get("note").get("sys:children").toArray();
  const result = await call("replace_section", { ...section, expectedRevision: preview.revision });
  assert.equal(result.verified, true);
  assert.equal(result.changedCount, 2);
  assert.equal(pushes, 1);
  assert.equal(task.get("prop:text"), oldText, "checking a task in place preserves its native text object");
  assert.equal(blocks.get("body").get("prop:text"), bodyText, "text patches retain the native text object's identity");
  assert.deepEqual(blocks.get("note").get("sys:children").toArray(), parentOrder);
  assert.equal(blocks.get("image"), image);
  assert.equal(image.get("prop:sourceId"), "fixture-image-blob");
  assert.equal(blocks.get("table"), table);
  assert.equal(table.get("prop:cells.r:c.text").toString(), "Keep this cell");
  assert.equal(blocks.get("nested").get("prop:text").toString(), "Keep nested");
  assert.equal(blocks.get("tail").get("prop:text").toString(), "Keep outside section");
  assert.equal((await call("verify_doc_changes", { checks, revision: result.revision })).verified, true);

  const stale = await call("patch_doc_markdown", { expectedRevision: beforeRevision, edits: [{ blockId: "body", markdown: "Stale" }] });
  assert.equal(stale.code, "STALE_DOCUMENT_REVISION");
  assert.equal(pushes, 1);
  const noOp = await call("patch_doc_markdown", { expectedRevision: result.revision, edits: [{ blockId: "body", markdown: "**After**" }] });
  assert.equal(noOp.changedCount, 0);
  assert.equal(noOp.verified, true);
  assert.equal(pushes, 1);

  const linkedEdit = [{ blockId: "body", markdown: "[**Reference**](https://example.test/reference)" }];
  const linked = await call("patch_doc_markdown", { expectedRevision: result.revision, edits: linkedEdit });
  assert.equal(linked.verified, true);
  assert.equal(blocks.get("body").get("sys:flavour"), "affine:paragraph");
  assert.deepEqual(bodyText.toDelta(), [
    { insert: "Reference", attributes: { bold: true, link: "https://example.test/reference" } },
  ]);
  await assert.rejects(call("preview_doc_changes", {
    edits: [{ blockId: "body", markdown: "Image ![Caption](https://example.test/picture.png) inline" }],
  }), /would lose content.*images inside text/i);

  dropWrite = true;
  const unverified = await call("patch_doc_markdown", {
    expectedRevision: linked.revision, edits: [{ blockId: "body", markdown: "Not persisted" }],
  });
  assert.equal(unverified.verified, false);
  assert.match(unverified.warnings.join(" "), /acknowledged.*differs/);

  for (const id of [workspaceId, docId]) {
    partialSnapshot = id;
    const rejectIncomplete = error => error.code === "document_snapshot_incomplete";
    await assert.rejects(call("preview_doc_changes", { edits: linkedEdit }), rejectIncomplete);
    await assert.rejects(call("verify_doc_changes", { checks }), rejectIncomplete);
    await assert.rejects(call("patch_doc_markdown", { edits: linkedEdit, expectedRevision: linked.revision }), rejectIncomplete);
  }
  partialSnapshot = undefined;
  assert.equal(pushes, 3, "incomplete reads must not send a patch");

  dropWrite = false;
  partialReadback = true;
  const partial = await call("patch_doc_markdown", {
    expectedRevision: linked.revision, edits: [{ blockId: "body", markdown: "Saved but incomplete readback" }],
  });
  assert.equal(bodyText.toString(), "Saved but incomplete readback");
  assert.equal(partial.verified, false);
  assert.equal(partial.revision, null);
  assert.match(partial.warnings.join(" "), /read-back verification is unavailable/);
  partialSnapshot = undefined;
  partialReadback = false;

  addBlock("callout", "affine:callout", ["body"]);
  blocks.get("note").get("sys:children").push(["callout"]);
  await assert.rejects(call("preview_doc_changes", { edits: linkedEdit }), /not reachable/);

  addBlock("other-note", "affine:note", ["task"]);
  blocks.get("page").get("sys:children").push(["other-note"]);
  await assert.rejects(call("preview_doc_changes", {
    edits: [{ blockId: "nested", markdown: "- Would edit both notes" }],
  }), /not reachable/);
  assert.equal(blocks.get("nested").get("prop:text").toString(), "Keep nested");
  assert.equal(pushes, 4, "multiply owned blocks must not be patched");
  console.log("Markdown patch preview, revision checks, native block preservation, and read-back verification passed");
} finally {
  for (const socket of server.clients) socket.terminate();
  await new Promise(resolve => server.close(resolve));
  for (const doc of documents.values()) doc.destroy();
}
