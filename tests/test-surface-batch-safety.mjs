#!/usr/bin/env node
import "./require-destructive-test-safety.mjs";

import assert from "node:assert/strict";
import * as Y from "yjs";
import { WebSocketServer } from "ws";
import { z } from "zod/v3";
import { coordinateTool } from "../dist/toolCoordination.js";
import { registerDocTools } from "../dist/tools/docs.js";

// Real handlers, coordination and Yjs deltas; no live AFFiNE or credentials.
const workspaceId = "surface-safety-workspace", docId = "surface-safety-document";
const root = new Y.Doc(), page = new Y.Doc();
const pages = new Y.Array();
pages.push([new Y.Map([["id", docId], ["createDate", 1], ["updatedDate", 1]])]);
root.getMap("meta").set("pages", pages);
const blocks = page.getMap("blocks");
function seedBlock(id, flavour, children = []) {
  const block = new Y.Map();
  block.set("sys:id", id);
  block.set("sys:flavour", flavour);
  block.set("sys:version", 1);
  block.set("sys:parent", null);
  const array = new Y.Array();
  array.push(children);
  block.set("sys:children", array);
  blocks.set(id, block);
  return block;
}
seedBlock("page", "affine:page", ["surface", "note"]);
const surface = seedBlock("surface", "affine:surface", ["existing-image", "existing-canvas-text"]);
const values = new Y.Map(), wrapper = new Y.Map();
wrapper.set("type", "$blocksuite:internal:native$");
wrapper.set("value", values);
surface.set("prop:elements", wrapper);
seedBlock("note", "affine:note").set("prop:index", "Zz");
seedBlock("existing-image", "affine:image").set("prop:xywh", "[300,0,100,100]");
seedBlock("existing-canvas-text", "affine:edgeless-text").set("prop:xywh", "[500,0,120,60]");
const groupBlockIds = ["note", "existing-image", "existing-canvas-text"];
for (const type of ["frame", "attachment", "bookmark", "latex", "embed-figma", "embed-github", "embed-html",
  "embed-iframe", "embed-linked-doc", "embed-loom", "embed-synced-doc", "embed-youtube"]) {
  const id = `existing-${type}`;
  seedBlock(id, `affine:${type}`);
  groupBlockIds.push(id);
}
seedBlock("non-canvas-paragraph", "affine:paragraph");
const docs = new Map([[workspaceId, root], [docId, page]]);
let pushes = 0, timestamp = 1;
const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
wss.on("connection", socket => {
  socket.send(`0${JSON.stringify({ sid: "surface-engine", upgrades: [], pingInterval: 25000, pingTimeout: 20000, maxPayload: 1000000 })}`);
  socket.on("message", message => {
    const packet = String(message);
    if (packet === "2") { socket.send("3"); return; }
    if (packet.startsWith("40")) { socket.send('40{"sid":"surface-socket"}'); return; }
    if (!packet.startsWith("42")) return;
    const start = packet.indexOf("["), ackId = packet.slice(2, start);
    const [event, payload = {}] = JSON.parse(packet.slice(start));
    let ack;
    if (event === "space:join") ack = undefined;
    else if (event === "space:load-doc") {
      const document = docs.get(payload.docId);
      ack = { data: document ? { missing: Buffer.from(Y.encodeStateAsUpdate(document)).toString("base64") } : {} };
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
  const coordinated = coordinateTool(name, definition.inputSchema, handler, { gql, endpoint, workspaceId });
  tools.set(name, coordinated);
} }, gql, { workspaceId });
const payloadOf = result => result.structuredContent ?? JSON.parse(result.content[0].text);
async function invoke(name, args = {}) {
  const { inputSchema, handler } = tools.get(name);
  return handler(z.object(inputSchema).parse({ workspaceId, docId, ...args }), {});
}
async function call(name, args = {}) {
  const result = await invoke(name, args);
  assert.ok(!result.isError, `${name}: ${JSON.stringify(payloadOf(result))}`);
  return payloadOf(result);
}
const snapshot = () => [...docs].map(([id, doc]) => [id, Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64")]);
async function unchanged(action) {
  const before = snapshot(), beforePushes = pushes;
  await action();
  assert.equal(pushes, beforePushes, "rejected writes cannot push content or workspace metadata");
  assert.deepEqual(snapshot(), before, "rejected writes must leave every stored document unchanged");
}
const rejected = (name, args, pattern) => unchanged(() => assert.rejects(invoke(name, args), pattern));
async function stale(name, args) {
  await unchanged(async () => {
    const result = await invoke(name, args);
    assert.equal(result.isError, true);
    assert.equal(payloadOf(result).code, "STALE_DOCUMENT_REVISION");
  });
}

try {
  // Exercise the same wrapper used by index.ts, including actual revision reads.
  for (const name of ["add_surface_elements", "update_surface_elements"]) {
    assert.ok(Object.hasOwn(tools.get(name).inputSchema, "expectedRevision"), `${name} must advertise revision protection`);
  }
  const initialRevision = (await call("read_doc")).revision;
  const batch = await call("add_surface_elements", {
    expectedRevision: initialRevision,
    elements: [{ key: "a", type: "shape", text: "A" }, { key: "b", type: "shape", text: "B" },
      { type: "connector", sourceId: "a", targetId: "b" }],
  });
  const [shapeA, shapeB, connector] = batch.elements;
  const storedConnector = values.get(connector.elementId);
  assert.equal(storedConnector.get("source").id, shapeA.elementId);
  assert.equal(storedConnector.get("target").id, shapeB.elementId);
  await stale("add_surface_elements", { expectedRevision: initialRevision, elements: [{ type: "shape" }] });
  const beforeUpdate = (await call("read_doc")).revision;
  await call("update_surface_elements", { expectedRevision: beforeUpdate, updates: [{ elementId: shapeA.elementId, x: 20 }] });
  await stale("update_surface_elements", { expectedRevision: beforeUpdate, updates: [{ elementId: shapeA.elementId, x: 999 }] });
  assert.equal(JSON.parse(values.get(shapeA.elementId).get("xywh"))[0], 20);

  // A malformed stored box must not become an initialization fallback on a partial edit.
  const storedShape = values.get(shapeA.elementId);
  const originalShapeBounds = storedShape.get("xywh");
  storedShape.set("xywh", "[200,300,-100,50]");
  await rejected("update_surface_element", { elementId: shapeA.elementId, width: 120 }, /stored canvas bounds are invalid/i);
  await rejected("update_surface_elements", { updates: [
    { elementId: shapeB.elementId, x: 999 }, { elementId: shapeA.elementId, width: 120 },
  ] }, /stored canvas bounds are invalid/i);
  await call("update_surface_element", { elementId: shapeA.elementId, x: 200, y: 300, width: 120, height: 50 });
  assert.equal(storedShape.get("xywh"), "[200,300,120,50]", "all four fields can repair stored bounds");
  storedShape.delete("xywh");
  await call("update_surface_element", { elementId: shapeA.elementId, width: 120 });
  assert.equal(storedShape.get("xywh"), "[0,0,120,100]", "an absent box still uses initialization defaults");
  storedShape.set("xywh", originalShapeBounds);
  const legacyBlock = blocks.get("existing-canvas-text");
  const legacyBlockBounds = legacyBlock.get("prop:xywh");
  legacyBlock.set("prop:xywh", "[200,300,-100,50]");
  await rejected("update_edgeless_block", { blockId: "existing-canvas-text", width: 120 }, /stored canvas bounds are invalid/i);
  legacyBlock.set("prop:xywh", legacyBlockBounds);

  // Invalid coordinates cannot persist a malformed xywh or part of a batch.
  const overflowNumber = JSON.parse("1e309");
  await rejected("add_surface_element", { type: "shape", width: 0 }, /width .*positive/);
  await rejected("add_surface_elements", { elements: [{ type: "shape" }, { type: "text", height: -5 }] }, /height .*positive/);
  await rejected("update_surface_element", { elementId: shapeA.elementId, height: 0 }, /height .*positive/);
  await rejected("add_surface_element", { type: "text", fontSize: overflowNumber }, /fontSize .*finite/);
  await rejected("add_surface_element", { type: "shape", radius: -2 }, /radius .*non-negative/);
  await rejected("update_surface_element", { elementId: connector.elementId, mode: 5 }, /mode must be 0, 1 or 2/);
  await rejected("update_surface_elements", { updates: [{ elementId: shapeA.elementId, x: 77 },
    { elementId: connector.elementId, strokeWidth: -1 }] }, /strokeWidth .*non-negative/);
  await rejected("update_surface_elements", { updates: [
    { elementId: shapeA.elementId, x: 999 },
    { elementId: shapeB.elementId, y: overflowNumber },
  ] }, /y .*finite/);
  await rejected("update_edgeless_block", { blockId: "existing-canvas-text", width: -1 }, /width .*positive/);
  await rejected("update_edgeless_block", { blockId: "note", y: overflowNumber }, /y .*finite/);
  await rejected("add_surface_element", { type: "connector", sourceId: shapeA.elementId,
    targetPosition: [0, overflowNumber] }, /targetPosition .*finite/);
  await rejected("update_surface_element", { elementId: connector.elementId,
    sourcePosition: [overflowNumber, 0] }, /sourcePosition .*finite/);

  // All single/batch add/update entry points reject malformed ordering keys.
  for (const index of ["~", "a", "a00", "a0/", "a0é", "a0_"]) {
    await rejected("add_surface_element", { type: "shape", index }, /fractional-index/);
    await rejected("add_surface_elements", { elements: [{ type: "shape" }, { type: "shape", index }] }, /fractional-index/);
    await rejected("update_surface_element", { elementId: shapeA.elementId, index }, /fractional-index/);
    await rejected("update_surface_elements", { updates: [{ elementId: shapeA.elementId, x: 999 }, { elementId: shapeB.elementId, index }] }, /fractional-index/);
  }
  for (const index of ["Zz", "a0", "a0V", "b00", `a00${"z".repeat(32)}`]) {
    const added = await call("add_surface_element", { type: "shape", index });
    assert.equal(values.get(added.elementId).get("index"), index, "valid native and legacy fractional keys must be preserved");
  }
  await call("update_surface_elements", { updates: [{ elementId: shapeA.elementId, index: "a0V" }] });
  const automatic = await call("add_surface_elements", { elements: [{ type: "shape" }] });
  assert.ok(values.get(automatic.elements[0].elementId).get("index") > "b00", "failed malformed inputs cannot poison later automatic allocation");

  // A valid first item cannot leak out when a later endpoint/key is invalid.
  await rejected("add_surface_elements", { elements: [{ key: "new", type: "shape" },
    { type: "connector", sourceId: "new", targetId: "typo" }] }, /targetId.*not found/);
  await rejected("add_surface_element", { type: "connector", sourceId: "typo", targetId: shapeA.elementId }, /sourceId.*not found/);
  await rejected("update_surface_elements", { updates: [{ elementId: shapeA.elementId, x: 999 },
    { elementId: connector.elementId, targetId: "typo" }] }, /targetId.*not found/);
  await rejected("update_surface_element", { elementId: connector.elementId, sourceId: "typo" }, /sourceId.*not found/);
  await rejected("add_surface_elements", { elements: [{ type: "connector", sourceId: "later", targetId: shapeA.elementId },
    { key: "later", type: "shape" }] }, /earlier/);
  await rejected("add_surface_elements", { elements: [{ key: "same", type: "shape" }, { key: "same", type: "shape" }] }, /duplicate/);
  await rejected("update_surface_elements", { updates: [{ elementId: shapeA.elementId, x: 999 },
    { elementId: "missing", x: 1 }] }, /not found/);

  // Each native connector endpoint needs an ID or an explicit free position.
  // A valid early batch item cannot persist when the final connector is empty.
  for (const [fields, pattern] of [
    [{}, /source.*sourceId.*sourcePosition/],
    [{ sourceId: shapeA.elementId }, /target.*targetId.*targetPosition/],
    [{ targetId: shapeB.elementId }, /source.*sourceId.*sourcePosition/],
    [{ sourceId: "", targetPosition: [100, 100] }, /source.*sourceId.*sourcePosition/],
  ]) {
    await rejected("add_surface_element", { type: "connector", ...fields }, pattern);
    await rejected("add_surface_elements", { elements: [{ type: "shape", text: "Discard me" },
      { type: "connector", ...fields }] }, pattern);
  }

  // Native image and edgeless block endpoints are valid, as are absolute points.
  const blockLinks = await call("add_surface_elements", { elements: [
    { type: "connector", sourceId: shapeA.elementId, targetId: "existing-image" },
    { type: "connector", sourceId: "existing-canvas-text", targetId: shapeB.elementId },
    { type: "connector", sourcePosition: [0, 0], targetPosition: [100, 100] },
  ] });
  assert.equal(blockLinks.added, 3);
  assert.deepEqual(values.get(blockLinks.elements[2].elementId).get("source"), { position: [0, 0] });
  assert.deepEqual(values.get(blockLinks.elements[2].elementId).get("target"), { position: [100, 100] });
  const mixed = await call("add_surface_element", {
    type: "connector", sourceId: shapeA.elementId, targetPosition: [400, 0],
  });
  assert.equal(values.get(mixed.elementId).get("source").id, shapeA.elementId);
  assert.deepEqual(values.get(mixed.elementId).get("target"), { position: [400, 0] });
  await call("update_surface_elements", { updates: [
    { elementId: connector.elementId, sourceId: "existing-image", targetId: "existing-canvas-text" },
  ] });
  assert.equal(values.get(connector.elementId).get("source").id, "existing-image");
  assert.equal(values.get(connector.elementId).get("target").id, "existing-canvas-text");
  // Partial updates may omit either endpoint and must retain the stored other end.
  await call("update_surface_element", { elementId: connector.elementId, sourceId: shapeA.elementId });
  assert.equal(values.get(connector.elementId).get("target").id, "existing-canvas-text");
  await call("update_surface_elements", { updates: [{ elementId: connector.elementId, strokeWidth: 3 }] });
  assert.equal(values.get(connector.elementId).get("source").id, shapeA.elementId);
  assert.equal(values.get(connector.elementId).get("target").id, "existing-canvas-text");
  await call("update_surface_element", { elementId: connector.elementId, sourcePosition: [0.25, 0.75] });
  assert.deepEqual(storedConnector.get("source"), { id: shapeA.elementId, position: [0.25, 0.75] });
  await call("update_surface_elements", { updates: [{ elementId: connector.elementId, sourceId: "existing-image" }] });
  assert.deepEqual(storedConnector.get("source"), { id: "existing-image", position: [0.25, 0.75] });
  await rejected("update_surface_elements", { updates: [
    { elementId: shapeA.elementId, x: 999 }, { elementId: connector.elementId, sourcePosition: [10, 20] },
  ] }, /sourcePosition.*within/);
  await rejected("add_surface_element", { type: "connector", sourceId: shapeA.elementId, sourcePosition: [2, 1],
    targetId: shapeB.elementId }, /sourcePosition.*within/);
  for (const [field, pattern] of [
    ["sourceId", /source.*sourceId.*sourcePosition/],
    ["targetId", /target.*targetId.*targetPosition/],
  ]) {
    await rejected("update_surface_element", { elementId: connector.elementId, [field]: "" }, pattern);
    await rejected("update_surface_elements", { updates: [{ elementId: shapeA.elementId, x: 999 },
      { elementId: connector.elementId, [field]: "" }] }, pattern);
  }
  await call("update_surface_element", {
    elementId: connector.elementId, sourceId: "", sourcePosition: [10, 20],
  });
  assert.deepEqual(values.get(connector.elementId).get("source"), { position: [10, 20] },
    "an explicit free position can disconnect a previously bound endpoint");
  assert.equal(values.get(connector.elementId).get("target").id, "existing-canvas-text");
  await call("update_surface_elements", { updates: [{
    elementId: connector.elementId, targetId: "", targetPosition: [30, 40],
  }] });
  assert.deepEqual(values.get(connector.elementId).get("source"), { position: [10, 20] });
  assert.deepEqual(values.get(connector.elementId).get("target"), { position: [30, 40] });

  // Groups must resolve actual surface/Gfx models, and failures remain atomic.
  const children = [shapeA.elementId, ...groupBlockIds];
  const group = await call("add_surface_element", { type: "group", children });
  assert.deepEqual([...values.get(group.elementId).get("children").keys()], children);
  await rejected("add_surface_element", { type: "group", children: ["typo"] }, /Group child.*not found/);
  await rejected("add_surface_elements", { elements: [{ type: "shape" }, { type: "group", children: ["typo"] }] }, /Group child.*not found/);
  await rejected("update_surface_element", { elementId: group.elementId, children: ["non-canvas-paragraph"] }, /eligible canvas block/);
  await rejected("update_surface_elements", { updates: [{ elementId: shapeA.elementId, x: 999 },
    { elementId: group.elementId, children: ["typo"] }] }, /Group child.*not found/);
  await rejected("update_surface_element", { elementId: group.elementId, children: [group.elementId] }, /itself/);
  const parentGroup = await call("add_surface_element", { type: "group", children: [group.elementId] });
  await rejected("update_surface_elements", { updates: [{ elementId: shapeA.elementId, x: 999 },
    { elementId: group.elementId, children: [parentGroup.elementId] }] }, /cycle/);
  const frameChild = await call("add_surface_element", { type: "group", children: [] });
  blocks.get("existing-frame").set("prop:childElementIds", new Y.Map([[frameChild.elementId, true]]));
  await rejected("update_surface_element", { elementId: frameChild.elementId, children: ["existing-frame"] }, /cycle/);
  blocks.get("existing-frame").set("prop:childElementIds", { [frameChild.elementId]: true });
  await rejected("update_surface_element", { elementId: frameChild.elementId, children: ["existing-frame"] }, /cycle/);
  await call("update_surface_elements", { updates: [{ elementId: group.elementId, children: [shapeB.elementId, "existing-embed-html"] }] });
  assert.deepEqual([...values.get(group.elementId).get("children").keys()], [shapeB.elementId, "existing-embed-html"]);
  await call("update_surface_element", { elementId: group.elementId, children: [] });
  assert.equal(values.get(group.elementId).get("children").size, 0, "empty group membership remains supported");

  // Mindmap node shapes belong exclusively to their native map. Group the map
  // itself instead; sharing an individual node would invalidate native edits.
  const mindmap = await call("create_mindmap", { text: "Group-safe mindmap" });
  const childNode = await call("add_mindmap_node", { mindmapId: mindmap.mindmapId, parentId: mindmap.rootId, text: "Child" });
  for (const nodeId of [mindmap.rootId, childNode.nodeId]) {
    await rejected("add_surface_element", { type: "group", children: [nodeId] }, /mindmap.*owned|owned.*mindmap/);
    await rejected("add_surface_elements", { elements: [{ type: "shape", text: "Discard me" },
      { type: "group", children: [nodeId] }] }, /mindmap.*owned|owned.*mindmap/);
    await rejected("update_surface_element", { elementId: group.elementId, children: [nodeId] }, /mindmap.*owned|owned.*mindmap/);
    await rejected("update_surface_elements", { updates: [{ elementId: shapeA.elementId, x: 999 },
      { elementId: group.elementId, children: [nodeId] }] }, /mindmap.*owned|owned.*mindmap/);
  }
  const wholeMapGroup = await call("add_surface_element", { type: "group", children: [mindmap.mindmapId] });
  const groupedRead = await call("get_mindmap", { mindmapId: mindmap.mindmapId });
  assert.equal(groupedRead.nodeCount, 2, "grouping the entire map preserves native readback");
  await call("update_mindmap_node", { mindmapId: mindmap.mindmapId, nodeId: childNode.nodeId, text: "Still editable" });
  await call("update_surface_elements", { updates: [{ elementId: wholeMapGroup.elementId, children: [] }] });
  await call("update_surface_element", { elementId: group.elementId, children: [mindmap.mindmapId] });
  assert.equal((await call("get_mindmap", { mindmapId: mindmap.mindmapId })).nodeCount, 2,
    "single and batch group updates can still own the map itself");
  await call("update_surface_element", { elementId: group.elementId, children: [] });
  const ignoredAdd = await call("add_surface_element", { type: "shape", children: ["typo"] });
  assert.equal(values.get(ignoredAdd.elementId).has("children"), false);
  await unchanged(async () => {
    const ignoredUpdate = await call("update_surface_elements", { updates: [{ elementId: shapeA.elementId, children: ["typo"] }] });
    assert.deepEqual(ignoredUpdate.updates[0].ignored, ["children"]);
    assert.equal(ignoredUpdate.updated, 0, "children remain ignored on non-group updates");
  });

  const labelByText = await call("add_surface_element", { type: "connector",
    sourcePosition: [10, 10], targetPosition: [90, 10], text: "one line" });
  const labelValue = values.get(labelByText.elementId);
  assert.equal(labelValue.get("text").toString(), "one line");
  const initialLabelBounds = labelValue.get("labelXYWH");
  assert.equal(initialLabelBounds.length, 4);
  await call("update_surface_element", { elementId: labelByText.elementId, label: "line one\nline two" });
  const biggerLabelBounds = labelValue.get("labelXYWH");
  assert.ok(biggerLabelBounds[3] >= initialLabelBounds[3] * 2);
  await call("update_surface_element", { elementId: labelByText.elementId, targetPosition: [190, 10] });
  assert.equal(labelValue.get("labelXYWH")[0], biggerLabelBounds[0] + 50);
  await call("update_surface_element", { elementId: labelByText.elementId, text: "" });
  assert.equal(labelValue.get("text").toString(), "");
  assert.equal(labelValue.has("labelXYWH"), false);

  // An existing unlabeled connector needs a native label rectangle when edited.
  const previouslyUnlabeled = blockLinks.elements[2].elementId;
  assert.equal(values.get(previouslyUnlabeled).has("labelXYWH"), false);
  const labelUpdate = await call("update_surface_element", { elementId: previouslyUnlabeled, label: "new label", text: "fallback" });
  assert.equal(values.get(previouslyUnlabeled).get("text").toString(), "new label");
  assert.equal(labelUpdate.changed.filter(field => field === "text").length, 1);
  assert.equal(values.get(previouslyUnlabeled).get("labelXYWH").length, 4);

  // Moving a shape and the other endpoint in one batch translates a manual label
  // by the full midpoint movement in either request order.
  for (const reverse of [false, true]) {
    const shape = await call("add_surface_element", { type: "shape", x: 0, y: 0, width: 100, height: 100 });
    const attached = await call("add_surface_element", {
      type: "connector", sourceId: shape.elementId, targetPosition: [250, 40], label: "Manual offset",
    });
    const connection = values.get(attached.elementId);
    connection.set("labelXYWH", [125, 100, 50, 20]);
    const updates = [
      { elementId: shape.elementId, x: 100, y: 20 },
      { elementId: attached.elementId, targetPosition: [350, 80] },
    ];
    const receipt = await call("update_surface_elements", { updates: reverse ? updates.reverse() : updates });
    assert.equal(receipt.updates.find(update => update.elementId === attached.elementId).changed.includes("labelXYWH"), true);
    assert.deepEqual(connection.get("labelXYWH"), [225, 130, 50, 20]);
  }

  // The editor's movable label may be anchored a quarter of the way
  // from source to target. A shape-only write must follow that point too.
  const movedByItself = await call("add_surface_element", { type: "shape", x: 0, y: 0, width: 100, height: 100 });
  const innerLabelGroup = await call("add_surface_element", { type: "group", children: [movedByItself.elementId] });
  const outerLabelGroup = await call("add_surface_element", { type: "group", children: [innerLabelGroup.elementId] });
  const relatedLabels = [];
  for (const sourceId of [movedByItself.elementId, outerLabelGroup.elementId]) {
    const wire = await call("add_surface_element", {
      type: "connector", sourceId, targetPosition: [250, 40], label: "Noncentral label",
    });
    const connector = values.get(wire.elementId);
    connector.set("labelOffset", new Y.Map([["distance", 0.25]]));
    connector.set("labelXYWH", [125, 100, 50, 20]);
    relatedLabels.push(connector);
  }
  await call("update_surface_element", { elementId: movedByItself.elementId, x: 100, y: 20 });
  for (const connector of relatedLabels) {
    assert.deepEqual(connector.get("labelXYWH"), [200, 115, 50, 20]);
  }

  const labeled = await call("add_surface_element", { type: "connector", sourceId: shapeA.elementId,
    targetId: shapeB.elementId, label: "Manually positioned label" });
  const labelBounds = [411, 222, 130, 27];
  values.get(labeled.elementId).set("labelXYWH", labelBounds); // Simulate an editor drag.
  for (const read of [await call("list_surface_elements", { compact: true }), await call("get_edgeless_canvas", { compact: true })]) {
    const item = (read.elements ?? read.surfaceElements).find(element => element.id === labeled.elementId);
    assert.deepEqual(item.labelXYWH, labelBounds, "compact reads preserve native manually positioned label bounds");
    assert.equal(item.text, "Manually positioned label");
    assert.equal(Object.hasOwn(item, "labelStyle"), false);
    assert.equal(Object.hasOwn(item, "stroke"), false, "compact geometry does not reintroduce style payloads");
  }

  const positioned = await call("add_surface_element", { type: "shape", x: 120, y: 180, width: 40, height: 20 });
  const innerGroup = await call("add_surface_element", { type: "group", children: [positioned.elementId, "existing-image"] });
  const outerGroup = await call("add_surface_element", { type: "group", children: [innerGroup.elementId] });
  const frame = await call("append_block", { type: "frame", childElementIds: [outerGroup.elementId] });
  assert.equal(blocks.get(frame.blockId).get("prop:xywh"), "[80,-100,360,340]", "new frame fits the members of its nested group");
  const existingFrame = await call("append_block", { type: "frame", x: 0, y: 0, width: 40, height: 40 });
  const resized = await call("update_frame_children", { blockId: existingFrame.blockId, childElementIds: [outerGroup.elementId] });
  assert.deepEqual(resized.xywh, { x: 80, y: -100, width: 360, height: 340 });
  assert.equal(blocks.get(existingFrame.blockId).get("prop:xywh"), "[80,-100,360,340]");
  const frameWithStray = await call("update_frame_children", {
    blockId: existingFrame.blockId, childElementIds: [outerGroup.elementId, "non-canvas-paragraph"], resizeToFit: false,
  });
  assert.deepEqual(frameWithStray.ownedIds, [outerGroup.elementId]);
  assert.deepEqual(frameWithStray.missing, ["non-canvas-paragraph"]);
  await rejected("add_surface_elements", { elements: [
    { type: "shape" }, { type: "shape", x: 1e308, width: 1e308 },
  ] }, /bounds.*finite/);
  const extreme = await call("add_surface_elements", {
    elements: [{ type: "shape", x: -1e308 }, { type: "shape", x: 1e308 }],
  });
  const extremeChildren = extreme.elements.map(element => element.elementId);
  const extremeCanvas = await call("get_edgeless_canvas", { compact: true });
  assert.equal(extremeCanvas.bounds, null, "an unrepresentable aggregate must not contain null numeric fields");
  assert.ok(extremeChildren.every(id => extremeCanvas.surfaceElements.some(element => element.id === id && element.bounds)));
  await rejected("update_frame_children", { blockId: existingFrame.blockId, childElementIds: extremeChildren }, /bounds.*finite/);
  await rejected("append_block", { type: "frame", childElementIds: extremeChildren }, /bounds.*finite/);

  console.log("PASS: surface batch revisions, valid keys, group/connector membership, compact label geometry and atomic rejection");
} finally {
  for (const socket of wss.clients) socket.terminate();
  await new Promise(resolve => wss.close(resolve));
  for (const doc of docs.values()) doc.destroy();
}
