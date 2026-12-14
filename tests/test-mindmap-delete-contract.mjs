#!/usr/bin/env node
import "./require-destructive-test-safety.mjs";
// Native mindmap children own shapes; connectors may reference any deleted ID.
import assert from "node:assert/strict";
import * as Y from "yjs";
import { WebSocketServer } from "ws";
import { z } from "zod/v3";
import { coordinateTool } from "../dist/toolCoordination.js";
import { registerDocTools } from "../dist/tools/docs.js";
import { toolOutputSchemaFor } from "../dist/toolOutputSchemas.js";

const workspaceId = "cascade-workspace";
const docId = "cascade-document";
const root = new Y.Doc();
const pages = new Y.Array();
const pageEntry = new Y.Map();
pageEntry.set("id", docId);
pageEntry.set("title", "Preview fixture");
pageEntry.set("createDate", 1);
pageEntry.set("updatedDate", 1);
pages.push([pageEntry]);
root.getMap("meta").set("pages", pages);
const page = new Y.Doc();
const blocks = page.getMap("blocks");
function seedBlock(id, flavour, children = []) {
  const block = new Y.Map();
  block.set("sys:id", id);
  block.set("sys:flavour", flavour);
  block.set("sys:version", 1);
  const array = new Y.Array();
  array.push(children);
  block.set("sys:children", array);
  blocks.set(id, block);
  return block;
}
seedBlock("page", "affine:page", ["note"]).set("prop:title", new Y.Text("Preview fixture"));
seedBlock("note", "affine:note", ["paragraph"]);
seedBlock("paragraph", "affine:paragraph").set("prop:text", new Y.Text("keep me"));
let pushes = 0;
let timestamp = 1;
const docs = new Map([[workspaceId, root], [docId, page]]);
const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
wss.on("connection", socket => {
  socket.send(`0${JSON.stringify({ sid: "cascade-engine", upgrades: [], pingInterval: 25000, pingTimeout: 20000, maxPayload: 1000000 })}`);
  socket.on("message", message => {
    const packet = String(message);
    if (packet === "2") { socket.send("3"); return; }
    if (packet.startsWith("40")) { socket.send('40{"sid":"cascade-socket"}'); return; }
    if (!packet.startsWith("42")) return;
    const index = packet.indexOf("[");
    const ackId = packet.slice(2, index);
    const [event, payload = {}] = JSON.parse(packet.slice(index));
    let ack;
    if (event === "space:join") ack = undefined;
    else if (event === "space:load-doc") {
      const doc = docs.get(payload.docId);
      ack = { data: doc ? { missing: Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64") } : {} };
    } else if (event === "space:push-doc-update") {
      pushes++;
      Y.applyUpdate(docs.get(payload.docId), Buffer.from(payload.update, "base64"));
      ack = { data: { accepted: true, timestamp: ++timestamp } };
    } else throw new Error(`Unexpected event ${event}`);
    socket.send(`43${ackId}${JSON.stringify(ack === undefined ? [] : [ack])}`);
  });
});
await new Promise((resolve, reject) => { wss.once("listening", resolve); wss.once("error", reject); });
const endpoint = `http://127.0.0.1:${wss.address().port}/graphql`;
const gql = { async getConnectionAuth() { return { endpoint }; } };
const tools = new Map();
registerDocTools({ registerTool(name, definition, handler) {
  tools.set(name, coordinateTool(name, definition.inputSchema, handler, { gql, endpoint, workspaceId }));
} }, gql, { workspaceId });
async function call(name, args = {}) {
  const { inputSchema, handler } = tools.get(name);
  const result = await handler(z.object(inputSchema).parse({ workspaceId, docId, ...args }));
  assert.ok(!result.isError, `${name}: ${JSON.stringify(result)}`);
  return result.structuredContent ?? JSON.parse(result.content[0].text);
}
async function read(id) { return (await call("read_doc")).blocks.find(block => block.id === id); }
async function rejectedWithoutWrite(name, args, pattern) {
  const before = pushes;
  await assert.rejects(call(name, args), pattern);
  assert.equal(pushes, before, "invalid requests must not write content or metadata");
}
try {
  // Older or corrupt snapshots can contain a plain array. Never replace
  // its existing page children with a new note or surface.
  const rootBlock = blocks.get("page");
  rootBlock.set("sys:children", ["note"]);
  await rejectedWithoutWrite("append_block", { type: "paragraph", text: "no replace" }, /malformed sys:children/);
  await rejectedWithoutWrite("append_block", { type: "frame", text: "no replace" }, /malformed sys:children/);
  assert.deepEqual(rootBlock.get("sys:children"), ["note"]);
  rootBlock.set("sys:children", Y.Array.from(["note"]));
  const map = await call("create_mindmap", { text: "Root" });
  const child = await call("add_mindmap_node", { mindmapId: map.mindmapId, parentId: map.rootId, text: "Child" });
  const grandchild = await call("add_mindmap_node", { mindmapId: map.mindmapId, parentId: child.nodeId, text: "Grandchild" });
  await rejectedWithoutWrite("delete_surface_element", { elementId: child.nodeId }, /native mindmap node/);
  const writesBeforeReads = pushes;
  const firstPage = await call("get_mindmap", { mindmapId: map.mindmapId, limit: 2 });
  assert.deepEqual(firstPage.nodes.map(node => node.nodeId), [map.rootId, child.nodeId]);
  assert.equal(firstPage.nextOffset, 2);
  const lastPage = await call("get_mindmap", { mindmapId: map.mindmapId, offset: firstPage.nextOffset, limit: 2 });
  assert.deepEqual(lastPage.nodes.map(node => node.nodeId), [grandchild.nodeId]);
  assert.equal(lastPage.nextOffset, null);
  assert.equal(pushes, writesBeforeReads);
  const pageSchema = toolOutputSchemaFor("get_mindmap");
  assert.equal(pageSchema.safeParse(lastPage).success, true);
  assert.equal(pageSchema.safeParse({ ...lastPage, nextOffset: "bad" }).success, false);
  const a = await call("add_surface_element", { type: "shape", text: "Outside A" });
  const b = await call("add_surface_element", { type: "shape", text: "Outside B" });
  const connector = (sourceId, targetId) => call("add_surface_element", { type: "connector", sourceId, targetId });
  const toRoot = await connector(a.elementId, map.rootId);
  const fromNode = await connector(child.nodeId, b.elementId);
  const toGrandchild = await connector(a.elementId, grandchild.nodeId);
  const toMap = await connector(a.elementId, map.mindmapId);
  const unrelated = await connector(a.elementId, b.elementId);
  const points = await call("add_surface_element", { type: "connector", sourcePosition: [0, 0], targetPosition: [1, 1] });
  const surface = [...blocks.values()].find(block => block.get("sys:flavour") === "affine:surface");
  const values = surface.get("prop:elements").get("value");
  // Native snapshots can store endpoint records as Y.Maps as well as objects.
  const target = values.get(toGrandchild.elementId).get("target");
  values.get(toGrandchild.elementId).set("target", new Y.Map(Object.entries(target)));
  const { blockId: frameId } = await call("append_block", { type: "frame", text: "Owner" });
  await rejectedWithoutWrite("update_frame_children", { blockId: frameId, childElementIds: [frameId] }, /cycle/);
  const { blockId: otherFrameId } = await call("append_block", { type: "frame", text: "Peer" });
  await call("update_frame_children", { blockId: otherFrameId, childElementIds: [frameId] });
  await rejectedWithoutWrite("update_frame_children", { blockId: frameId, childElementIds: [otherFrameId] }, /cycle/);
  const mixedOwner = await call("add_surface_element", { type: "group", children: [frameId] });
  await rejectedWithoutWrite("update_frame_children", { blockId: frameId, childElementIds: [mixedOwner.elementId] }, /cycle/);
  const group = await call("add_surface_element", { type: "group", children: [map.mindmapId, a.elementId, toMap.elementId] });
  const removedIds = [map.mindmapId, map.rootId, child.nodeId, grandchild.nodeId, toRoot.elementId, fromNode.elementId, toGrandchild.elementId, toMap.elementId];
  const keptIds = [a.elementId, b.elementId, unrelated.elementId, points.elementId];
  await call("update_frame_children", { blockId: frameId, childElementIds: [...removedIds, ...keptIds] });
  const removed = await call("delete_surface_element", { elementId: map.mindmapId, pruneConnectors: true });
  assert.equal(removed.deleted, true);
  assert.deepEqual([...removed.deletedNodes].sort(), [map.rootId, child.nodeId, grandchild.nodeId].sort());
  assert.deepEqual([...removed.prunedConnectors].sort(), [toRoot.elementId, fromNode.elementId, toGrandchild.elementId, toMap.elementId].sort());
  for (const id of removedIds) assert.equal(values.has(id), false, `deleted element must be absent: ${id}`);
  for (const id of keptIds) assert.equal(values.has(id), true, `unrelated element must survive: ${id}`);
  const owners = blocks.get(frameId).get("prop:childElementIds");
  assert.deepEqual([...owners.keys()].sort(), keptIds.sort(), "frame ownership removes exactly the deleted IDs");
  assert.deepEqual([...values.get(group.elementId).get("children").keys()], [a.elementId], "group ownership removes the mindmap and the pruned connector");
  const output = toolOutputSchemaFor("delete_surface_element");
  assert.ok(output.safeParse(removed).success);
  assert.equal(removed.revision, (await call("get_doc_revision")).revision);
  assert.equal(output.safeParse({ ...removed, deletedNodes: [42] }).success, false);
  const beforeMissing = pushes;
  const missing = await call("delete_surface_element", { elementId: map.mindmapId, pruneConnectors: true });
  assert.equal(missing.deleted, false);
  assert.equal(pushes, beforeMissing);
  assert.ok(output.safeParse(missing).success, "non-deletion results need not report deletedNodes");
  assert.equal(missing.revision, removed.revision, "a missing target leaves the revision unchanged");

  const noPrune = await call("create_mindmap", { text: "Keep connectors" });
  const left = await connector(noPrune.rootId, a.elementId);
  const withoutPruning = await call("delete_surface_element", { elementId: noPrune.mindmapId, pruneConnectors: false });
  assert.deepEqual(withoutPruning.prunedConnectors, []);
  assert.equal(values.has(noPrune.rootId), false);
  assert.equal(values.has(left.elementId), true, "connector pruning remains opt-in");

  // Invalid mindmap topology must not delete shapes it cannot safely own.
  const malformed = new Y.Map([["id", "malformed"], ["type", "mindmap"], ["layoutType", 0], ["children", new Y.Map([[a.elementId, {}]])]]);
  values.set("malformed", malformed);
  const boundMalformed = await connector("malformed", b.elementId);
  const preserveOutside = await connector(a.elementId, b.elementId);
  const malformedResult = await call("delete_surface_element", { elementId: "malformed", pruneConnectors: true });
  assert.deepEqual(malformedResult.deletedNodes, []);
  assert.deepEqual(malformedResult.prunedConnectors, [boundMalformed.elementId]);
  assert.equal(values.has(a.elementId), true);
  assert.equal(values.has(preserveOutside.elementId), true);
  const plain = await call("delete_surface_element", { elementId: b.elementId });
  assert.deepEqual(plain.deletedNodes, []);

  seedBlock("grouped-parent", "affine:note", [["legacy-parent", "paragraph"]]);
  seedBlock("legacy-parent", "affine:note", [["legacy-child"]]);
  seedBlock("legacy-child", "affine:edgeless-text", ["legacy-parent"]);
  const blockConnector = await connector("legacy-child", a.elementId);
  const legacyEndpoint = values.get(blockConnector.elementId).get("source");
  values.get(blockConnector.elementId).set("source", new Y.Map(Object.entries(legacyEndpoint)));
  const blockGroup = await call("add_surface_element", { type: "group", children: ["legacy-child", blockConnector.elementId, a.elementId] });
  const legacyDeleted = await call("delete_block", { blockId: "legacy-parent", pruneConnectors: true });
  assert.deepEqual(legacyDeleted.deletedIds, ["legacy-child", "legacy-parent"]);
  assert.deepEqual(legacyDeleted.prunedConnectors, [blockConnector.elementId]);
  assert.deepEqual(blocks.get("grouped-parent").get("sys:children").toArray(), [["paragraph"]], "legacy child grouping preserves the surviving member");
  assert.deepEqual([...values.get(blockGroup.elementId).get("children").keys()], [a.elementId]);

  const beforeNoop = pushes;
  const noop = await call("edit_block_text", {
    blockId: "paragraph", edits: [{ old_str: "keep me", new_str: "keep me" }],
  });
  assert.equal(noop.updated, false);
  assert.equal(noop.revision, (await call("get_doc_revision")).revision);
  assert.equal(pushes, beforeNoop);

  seedBlock("shared-wrapper", "affine:paragraph", ["paragraph"]);
  const moveTarget = { placement: { parentId: "note" } };
  for (const blockId of ["shared-wrapper", "paragraph"]) {
    await rejectedWithoutWrite("delete_block", { blockId }, /shared with another parent/);
    await rejectedWithoutWrite("move_block", { blockId, ...moveTarget }, /shared with another parent/);
  }
  assert.equal(blocks.get("paragraph").get("prop:text").toString(), "keep me");
  await call("delete_block", { blockId: "shared-wrapper", deleteChildren: false });
  assert.deepEqual(blocks.get("note").get("sys:children").toArray(), ["paragraph"]);

  const surfaceId = [...blocks].find(([, block]) => block.get("sys:flavour") === "affine:surface")[0];
  await rejectedWithoutWrite("delete_block", { blockId: surfaceId }, /surface root/);
  seedBlock("cycle", "affine:paragraph", ["cycle"]);
  await rejectedWithoutWrite("move_block", { blockId: "cycle", ...moveTarget }, /cyclic/);
  seedBlock("hole", "affine:paragraph", ["missing"]);
  await rejectedWithoutWrite("delete_block", { blockId: "hole" }, /Missing child/);
  seedBlock("malformed-parent", "affine:note").set("sys:children", ["preserve"]);
  await rejectedWithoutWrite("append_block", { type: "paragraph", text: "unsafe", placement: { parentId: "malformed-parent" } }, /malformed sys:children/);
  assert.deepEqual(blocks.get("malformed-parent").get("sys:children"), ["preserve"]);

  const database = seedBlock("db-parent", "affine:database", ["db-child"]);
  database.set("prop:cells", new Y.Map([["db-child", new Y.Map([["fee", { value: 5 }]])]]));
  seedBlock("db-child", "affine:paragraph");
  await rejectedWithoutWrite("move_block", { blockId: "db-child", ...moveTarget }, /stored database cells/);
  await rejectedWithoutWrite("delete_block", { blockId: "db-child" }, /delete_database_row/);
  assert.equal(database.get("prop:cells").get("db-child").get("fee").value, 5);
  const placement = { parentId: "db-parent" };
  const tableInput = { type: "table", rows: 2, columns: 2 };
  const newTable = await call("append_block", { ...tableInput, ...moveTarget });
  await rejectedWithoutWrite("move_block", { blockId: newTable.blockId, placement }, /Database rows must be paragraph/);
  await rejectedWithoutWrite("append_block", { ...tableInput, placement, strict: false }, /Database rows must be paragraph/);
  await rejectedWithoutWrite("append_markdown", { markdown: "First\n\n- list item", placement, strict: true }, /Database rows must be paragraph/);
  assert.deepEqual(database.get("sys:children").toArray(), ["db-child"]);
  assert.ok(blocks.get("note").get("sys:children").toArray().includes(newTable.blockId));
  await call("move_block", { blockId: "db-child", placement: { ...placement, index: 0 } });
  assert.equal(database.get("prop:cells").get("db-child").get("fee").value, 5);

  seedBlock("parent-only", "affine:note", [["retained-child"]]);
  seedBlock("retained-child", "affine:paragraph");
  const parentOnly = await call("delete_block", { blockId: "parent-only", deleteChildren: false });
  assert.deepEqual(parentOnly.deletedIds, ["parent-only"]);
  assert.equal(blocks.has("retained-child"), true);
  seedBlock("root-reference", "affine:note", [["page"]]);
  await rejectedWithoutWrite("delete_block", { blockId: "root-reference" }, /page root/);
  assert.equal(blocks.has("page"), true);
  console.log("PASS: canvas ownership, cycle guards, mindmap cascade, legacy block deletion, and connector pruning");
} finally {
  for (const socket of wss.clients) socket.terminate();
  await new Promise(resolve => wss.close(resolve));
  root.destroy(); page.destroy();
}
