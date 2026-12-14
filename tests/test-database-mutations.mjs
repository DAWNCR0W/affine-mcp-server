import "./require-destructive-test-safety.mjs";
import assert from "node:assert/strict";
import { observeToolInvocation } from "./support/observe-tool-invocations.mjs";
import * as Y from "yjs";
import { WebSocketServer } from "ws";
import { generateKeyBetween } from "fractional-indexing";
import { z } from "zod/v3";
import { coordinateTool } from "../dist/toolCoordination.js";
import { toolOutputSchemaFor } from "../dist/toolOutputSchemas.js";
import { registerDocTools } from "../dist/tools/docs.js";

const workspaceId = "synthetic-workspace", docId = "synthetic-document";
const root = new Y.Doc(), doc = new Y.Doc();
const pages = new Y.Array();
root.getMap("meta").set("pages", pages);
pages.push([new Y.Map([["id", docId], ["updatedDate", 1]])]);
const docs = new Map([[workspaceId, root], [docId, doc]]);
const blocks = doc.getMap("blocks");
const blockPushes = [];
let timestamp = 1;

function seedBlock(id, flavour, children = []) {
  const block = new Y.Map([
    ["sys:id", id], ["sys:flavour", flavour], ["sys:version", 1],
    ["sys:children", Y.Array.from(children)],
  ]);
  blocks.set(id, block);
  return block;
}

const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
wss.on("connection", socket => {
  socket.send('0{"sid":"fixture","upgrades":[],"pingInterval":25000,"pingTimeout":20000,"maxPayload":1000000}');
  socket.on("message", message => {
    const packet = String(message);
    if (packet === "2") { socket.send("3"); return; }
    if (packet.startsWith("40")) { socket.send('40{"sid":"fixture"}'); return; }
    if (!packet.startsWith("42")) return;
    const start = packet.indexOf("["), ackId = packet.slice(2, start);
    const [event, params] = JSON.parse(packet.slice(start));
    let ack;
    if (event === "space:join") ack = [];
    else if (event === "space:load-doc") {
      const target = docs.get(params.docId);
      ack = [{ data: target ? { missing: Buffer.from(Y.encodeStateAsUpdate(target)).toString("base64") } : {} }];
    } else if (event === "space:push-doc-update") {
      assert.ok(docs.has(params.docId));
      blockPushes.push(params.docId);
      Y.applyUpdate(docs.get(params.docId), Buffer.from(params.update, "base64"));
      ack = [{ data: { accepted: true, timestamp: ++timestamp } }];
    } else {
      assert.fail(`Unexpected socket event ${event}`);
    }
    socket.send(`43${ackId}${JSON.stringify(ack)}`);
  });
});
await new Promise((resolve, reject) => { wss.once("listening", resolve); wss.once("error", reject); });
const endpoint = `http://127.0.0.1:${wss.address().port}/graphql`;
const gql = {
  async getConnectionAuth() { return { endpoint }; },
  async request(query) {
    assert.match(query, /currentUser\s*\{\s*id\s*\}/);
    return { currentUser: { id: "test-user" } };
  },
};
const tools = new Map();
registerDocTools({ registerTool(name, definition, handler) {
  tools.set(name, coordinateTool(name, definition.inputSchema, handler, { gql, endpoint, workspaceId }));
} }, gql, { workspaceId });

async function invoke(name, args = {}) {
  const { inputSchema, handler } = tools.get(name);
  return handler(z.object(inputSchema).parse({ docId, ...args }), {});
}
async function call(name, args) {
  const result = await invoke(name, args);
  assert.ok(!result.isError, JSON.stringify(result.structuredContent));
  assert.ok(toolOutputSchemaFor(name).safeParse(result.structuredContent).success, name);
  observeToolInvocation(name, result);
  return result.structuredContent;
}
async function unchanged(action) {
  const snapshots = [...docs.values()].map(doc => Y.encodeStateAsUpdate(doc));
  const before = blockPushes.length;
  await action();
  assert.equal(blockPushes.length, before, "unchanged calls must not push content or metadata");
  assert.deepEqual([...docs.values()].map(doc => Y.encodeStateAsUpdate(doc)), snapshots);
}
const rejects = (name, args, pattern) => unchanged(() => assert.rejects(invoke(name, args), pattern));
const stale = (name, args) => unchanged(async () => {
  const response = await invoke(name, args);
  assert.equal(response.isError, true);
  assert.equal(response.structuredContent.code, "STALE_DOCUMENT_REVISION");
});

try {
  seedBlock("page", "affine:page", ["database"]);
  const databaseBlockId = "database";
  const db = seedBlock(databaseBlockId, "affine:database", ["row-a", "row-b"]);
  for (const row of ["row-a", "row-b"]) {
    const r = seedBlock(row, "affine:paragraph");
    r.set("sys:parent", databaseBlockId);
    r.set("prop:text", new Y.Text(row));
  }
  const yMap = values => new Y.Map(Object.entries(values));
  const option = (id, value) => ({ id, value, color: "var(--affine-tag-blue)" });
  const columns = Y.Array.from([
    yMap({ id: "title", name: "Title", type: "title" }),
    yMap({ id: "status", name: " Current Status ", type: "select", data: yMap({
      options: Y.Array.from([yMap(option("deferred", "Deferred")), option("active", "Active")]),
    }) }),
    { id: "tags", name: "Tags", type: "multi-select", data: {
      options: [option("legacy", "Legacy"), option("keep", "Keep")],
    } },
    yMap({ id: "estimate", name: "Estimate", type: "number" }),
    yMap({ id: "notes", name: "Notes", type: "rich-text" }),
  ]);
  const viewIds = ["title", "status", "tags", "estimate", "notes"];
  const viewColumns = Y.Array.from(viewIds.map((id, i) => yMap({ id, width: 200 + i, custom: true })));
  const filter = { type: "group", op: "and", conditions: [{
    type: "filter", left: { type: "ref", name: "status" }, function: "is",
    args: [{ type: "literal", value: "active" }],
  }] };
  const sort = { sortBy: [{ ref: { type: "ref", name: "notes" }, desc: false }], manuallySort: [] };
  const tableView = yMap({
    id: "table-view", name: "Table", mode: "table", columns: viewColumns, filter, sort,
    header: { titleColumn: "title", iconColumn: "type" },
  });
  const plainView = { id: "board", name: "Board", mode: "kanban", columns: [
    { id: "title" }, { id: "status" }, { id: "estimate", hide: true, width: 360 },
  ], groupBy: { type: "groupBy", columnId: "status", name: "select" } };
  const views = Y.Array.from([tableView, plainView, { id: "implicit-table", mode: "table", columns: [] }]);
  const rich = new Y.Text();
  const formatted = [{ insert: "Keep", attributes: { bold: true, link: "https://example.com" } }];
  rich.applyDelta(formatted);
  const cell = (columnId, value) => yMap({ columnId, value });
  const rowA = yMap({
    status: cell("status", "deferred"), tags: cell("tags", Y.Array.from(["legacy", "keep"])),
    estimate: cell("estimate", 10), notes: cell("notes", rich),
  });
  const rowB = yMap({
    status: { columnId: "status", value: "active" },
    tags: { columnId: "tags", value: ["legacy"] },
    estimate: { columnId: "estimate", value: 20 },
  });
  db.set("prop:columns", columns);
  db.set("prop:views", views);
  db.set("prop:cells", yMap({ "row-a": rowA, "row-b": rowB }));

  const capabilities = await call("get_capabilities");
  assert.equal(capabilities.database.columnMutation, true);
  assert.equal(capabilities.database.viewColumnMutation, true);
  assert.equal(capabilities.database.advancedViewMutation, false);
  const read = () => call("read_database_columns", { databaseBlockId });
  const readCells = () => call("read_database_cells", { databaseBlockId });
  const revision = async () => (await call("get_doc_revision")).revision;

  await rejects("add_database_column", { databaseBlockId, name: "current status" }, /already exists/);
  await rejects("add_database_column", { databaseBlockId, name: " status " }, /matches another column's ID/);
  await rejects("add_database_column", { databaseBlockId, name: " TITLE " }, /already exists/);
  await rejects("update_database_row", {
    databaseBlockId, rowBlockId: "row-a", cells: { Estimate: "Infinity" },
  }, /expected a number/);
  for (const invalid of [null, false, "", " ", [], [12]]) {
    await rejects("update_database_row", {
      databaseBlockId, rowBlockId: "row-a", cells: { Estimate: invalid },
    }, /expected a number/);
  }
  await rejects("update_database_row", {
    databaseBlockId, rowBlockId: "row-a", cells: { Estimate: 1, estimate: 2 },
  }, /supplied more than once/);
  await rejects("add_database_row", {
    databaseBlockId, cells: { Estimate: 1, estimate: 2 },
  }, /supplied more than once/);
  await rejects("add_database_column", { databaseBlockId, name: "Malformed choices", type: "select", options: ["Todo", "Todo"] }, /nonblank and unique/);
  const initialOptions = columns.get(1).get("data").get("options");
  initialOptions.push([option("second-active", "Active")]);
  await rejects("update_database_row", {
    databaseBlockId, rowBlockId: "row-a", cells: { status: "Active" },
  }, /ambiguous/);
  initialOptions.delete(initialOptions.length - 1, 1);
  await rejects("update_database_row", {
    databaseBlockId, rowBlockId: "row-a", cells: { Tags: ["Keep", "Keep"] },
  }, /unique, nonblank option labels/);

  const movedRow = seedBlock("moved-row", "affine:paragraph");
  movedRow.set("sys:parent", databaseBlockId);
  blocks.get("page").get("sys:children").push(["moved-row"]);
  const movedTarget = { databaseBlockId, rowBlockId: "moved-row" };
  await rejects("update_database_row", { ...movedTarget, cells: { title: "Must not modify" } }, /does not belong/);
  await rejects("read_database_cells", { databaseBlockId, rowBlockIds: ["moved-row"] }, /does not belong/);
  const rowChildren = blocks.get("row-a").get("sys:children");
  rowChildren.push([databaseBlockId]);
  await rejects("delete_database_row", { databaseBlockId, rowBlockId: "row-a" }, /references its database/);
  rowChildren.delete(0, 1);
  rowChildren.push(["moved-row"]);
  await rejects("delete_database_row", { databaseBlockId, rowBlockId: "row-a" }, /another parent references block 'moved-row'/);
  rowChildren.delete(0, 1);
  const dbChildren = db.get("sys:children");
  dbChildren.push(["row-a"]);
  await rejects("delete_database_row", { databaseBlockId, rowBlockId: "row-a" }, /duplicate child references/);
  dbChildren.delete(dbChildren.length - 1, 1);
  seedBlock("packed-row", "affine:paragraph");
  const groupedRowCells = db.get("prop:cells");
  groupedRowCells.set("packed-row", { estimate: { columnId: "estimate", value: 55 } });
  dbChildren.delete(0, dbChildren.length);
  dbChildren.push([["row-a", "packed-row", "row-b"]]);
  assert.deepEqual((await readCells()).rows.map(row => row.rowBlockId), ["row-a", "packed-row", "row-b"]);
  assert.equal((await call("delete_database_row", { databaseBlockId, rowBlockId: "packed-row" })).deleted, true);
  assert.deepEqual(dbChildren.toArray(), [["row-a", "row-b"]]);
  assert.equal(blocks.has("packed-row"), false);
  assert.equal(groupedRowCells.has("packed-row"), false);
  const groupedSiblings = (await readCells()).rows;
  assert.deepEqual(groupedSiblings.map(row => row.rowBlockId), ["row-a", "row-b"]);
  assert.deepEqual(groupedSiblings.map(row => row.cells.Estimate.value), [10, 20]);
  columns.push([{ id: "estimate", name: "Duplicate ID", type: "number" }]);
  await rejects("update_database_row", { databaseBlockId, rowBlockId: "row-a", cells: { Estimate: 5 } }, /duplicate column ID 'estimate'/);
  await rejects("delete_database_column", { databaseBlockId, columnId: "estimate" }, /duplicate column ID 'estimate'/);
  columns.delete(columns.length - 1, 1);
  views.push([{ id: "board", name: "Duplicate view", mode: "kanban" }]);
  await rejects("update_database_view", { databaseBlockId, viewId: "board", hiddenColumnIds: [] }, /duplicate view ID 'board'/);
  views.delete(views.length - 1, 1);

  const [, initialBoard, implicitTable] = (await read()).views;
  assert.deepEqual(initialBoard.columnIds, ["title", "status", "estimate", "tags", "notes"]);
  assert.deepEqual(initialBoard.columns[4], { id: "notes", name: "Notes", hidden: false, width: null });
  assert.deepEqual(views.get(1).columns.map(entry => entry.id), ["title", "status", "estimate"],
    "reading implicit columns must not persist view changes");
  assert.deepEqual(implicitTable.columns.map(({ id, width }) => [id, width]),
    viewIds.map(id => [id, id === "title" ? 260 : 180]));
  const mutate = async (name, args) => {
    const before = blockPushes.filter(id => id === docId).length;
    const result = await call(name, { databaseBlockId, expectedRevision: await revision(), ...args });
    assert.equal(result.blockId, databaseBlockId);
    assert.equal(result.ok, true);
    assert.equal(result.revision, await revision());
    assert.equal(blockPushes.filter(id => id === docId).length, before + 1);
    return result;
  };
  const oldRevision = await revision();
  await rejects("update_database_column", { databaseBlockId, columnId: "notes", name: "Title" }, /already exists/);
  await rejects("update_database_column", { databaseBlockId, columnId: "notes", name: "status" }, /matches another column's ID/);
  await rejects("update_database_column", { databaseBlockId, columnId: "notes", name: "current status" }, /already exists/);
  for (const key of ["status", "CURRENT STATUS"]) {
    const { rows } = await call("read_database_cells", { databaseBlockId, columns: [key] });
    assert.deepEqual(Object.values(rows[0].cells).map(cell => cell.columnId), ["status"]);
  }
  await mutate("update_database_column", { columnId: "status", name: "Stage",
    optionChanges: [{ action: "rename", optionId: "deferred", name: "On hold" }] });
  assert.deepEqual((await read()).columns[1].options[0], option("deferred", "On hold"));
  assert.deepEqual((await readCells()).rows[0].cells.Stage, {
    columnId: "status", type: "select", value: "On hold", optionId: "deferred",
  });
  await stale("update_database_view", { databaseBlockId, viewId: "table-view", hiddenColumnIds: [], expectedRevision: oldRevision });

  const removeDeferred = { databaseBlockId, columnId: "status",
    optionChanges: [{ action: "delete", optionId: "deferred" }] };
  await rejects("update_database_column", { ...removeDeferred, name: "Must stay Stage" }, /force: true/);
  await mutate("update_database_column", { ...removeDeferred, force: true });
  assert.equal((await readCells()).rows[0].cells.Stage.value, null);
  assert.equal((await readCells()).rows[1].cells.Stage.optionId, "active");
  await rejects("update_database_column", { ...removeDeferred, force: true }, /not found/);
  await rejects("update_database_column", { ...removeDeferred, force: true,
    optionChanges: [{ action: "delete", optionId: "active" }] }, /used by view/);

  const removeLegacy = { databaseBlockId, columnId: "tags", optionChanges: [{ action: "delete", optionId: "legacy" }] };
  await rejects("update_database_column", removeLegacy, /force: true/);
  await mutate("update_database_column", { ...removeLegacy, force: true });
  const { rows } = await readCells();
  assert.deepEqual(rows[0].cells.Tags.optionIds, ["keep"]);
  assert.deepEqual(rows[1].cells.Tags.optionIds, []);
  assert.deepEqual(rows[0].cells.Notes.deltas, formatted);

  await rejects("delete_database_column", { databaseBlockId, columnId: "title" }, /title column/);
  await rejects("delete_database_column", { databaseBlockId, columnId: "status" }, /used by view/);
  await rejects("delete_database_column", { databaseBlockId, columnId: "notes" }, /used by view/);
  await mutate("delete_database_column", { columnId: "estimate" });
  assert.ok(!rowA.has("estimate") && !rowB.has("estimate"));
  assert.ok(!(await read()).views.some(view => view.columnIds.includes("estimate")));

  // Mixed Y.Map/plain column data and entirely plain columns must persist new options.
  columns.get(1).set("data", { options: [option("active", "Active")], custom: true });
  await call("update_database_row", {
    databaseBlockId, rowBlockId: "row-a", cells: { Stage: "Blocked", Tags: ["Keep", "New tag", "Other tag"] },
  });
  const newSchema = await read();
  assert.deepEqual(newSchema.columns[1].options.map(entry => entry.value), ["Active", "Blocked"]);
  assert.deepEqual(newSchema.columns[2].options.map(entry => entry.value), ["Keep", "New tag", "Other tag"]);
  assert.equal(columns.get(1).get("data").custom, true);
  const newCells = (await readCells()).rows[0].cells;
  assert.equal(newCells.Stage.value, "Blocked");
  assert.deepEqual(newCells.Tags.value, ["Keep", "New tag", "Other tag"]);
  const statusData = yMap(columns.get(1).get("data"));
  columns.get(1).set("data", statusData);
  await call("update_database_row", { databaseBlockId, rowBlockId: "row-a", cells: { Stage: "Review" } });
  assert.deepEqual(statusData.get("options").map(entry => entry.value), ["Active", "Blocked", "Review"]);
  assert.equal(statusData.get("custom"), true);

  const args = { databaseBlockId, viewId: "table-view" };
  await rejects("update_database_view", { ...args, columnOrder: ["title", "status"] }, /exactly once/);
  await rejects("update_database_view", { ...args, hiddenColumnIds: ["missing"] }, /distinct view column IDs/);
  const reordered = ["title", "notes", "tags", "status"];
  await mutate("update_database_view", { ...args, columnOrder: reordered, hiddenColumnIds: ["tags", "status"] });
  const view = (await read()).views[0];
  assert.equal(view.id, "table-view");
  assert.deepEqual(view.columnIds, reordered);
  assert.deepEqual(view.columns.map(({ width, hidden }) => [width, hidden]),
    [[200, false], [204, false], [202, true], [201, true]]);
  assert.equal(tableView.get("columns").get(1).get("custom"), true);
  assert.deepEqual(tableView.get("filter"), filter);
  assert.deepEqual(tableView.get("sort"), sort);
  await mutate("update_database_view", { ...args, hiddenColumnIds: [] });
  assert.ok((await read()).views[0].columns.every(column => !column.hidden));
  const unchangedRevision = await revision();
  await unchanged(async () => {
    assert.equal((await call("update_database_view", { ...args, hiddenColumnIds: [] })).revision, unchangedRevision);
    const noOpRename = await call("update_database_column", {
      databaseBlockId, columnId: "tags",
      optionChanges: [{ action: "rename", optionId: "keep", name: "Keep" }],
    });
    assert.equal(noOpRename.revision, unchangedRevision);
  });
  await mutate("update_database_view", { viewId: "board", columnOrder: reordered, hiddenColumnIds: ["notes"] });
  const board = (await read()).views[1];
  assert.deepEqual(board.columnIds, reordered);
  assert.equal(board.columns[1].hidden, true);
  assert.deepEqual(views.get(1).groupBy, plainView.groupBy);
  assert.deepEqual((await readCells()).rows[0].cells.Notes.deltas, formatted);
  // Older snapshots can store a row as a plain record instead of a Y.Map.
  const cellsMap = db.get("prop:cells");
  const storedStage = { columnId: "status", value: "active" };
  cellsMap.set("row-b", { status: storedStage, tags: { columnId: "tags", value: ["keep"] } });
  assert.equal((await readCells()).rows[1].cells.Stage.value, "Active");
  assert.deepEqual((await readCells()).rows[1].cells.Tags.value, ["Keep"]);
  await call("update_database_row", { databaseBlockId, rowBlockId: "row-b", cells: { Tags: [] } });
  assert.deepEqual(cellsMap.get("row-b").get("status"), storedStage);
  assert.equal((await readCells()).rows[1].cells.Stage.value, "Active");
  assert.deepEqual((await readCells()).rows[1].cells.Tags.value, []);

  const due = await call("add_database_column", { databaseBlockId, name: " Due date ", type: "date" });
  assert.equal(due.name, "Due date");
  const rowTarget = { databaseBlockId, rowBlockId: "row-a" };
  await rejects("update_database_row", { ...rowTarget, cells: { [due.columnId]: 8_640_000_000_000_001 } },
    /expected a timestamp-compatible value/);
  await rejects("update_database_row", { ...rowTarget, cells: { [due.columnId]: "2026-02-30" } },
    /expected a timestamp-compatible value/);
  const validDate = "2025-05-20T12:34:56Z";
  await call("update_database_row", { ...rowTarget, cells: { [due.columnId]: validDate } });
  assert.equal((await readCells()).rows[0].cells["Due date"].value, Date.parse(validDate));
  const approved = await call("add_database_column", { databaseBlockId, name: "Approval", type: "checkbox" });
  await rejects("update_database_row", { ...rowTarget, cells: { [approved.columnId]: "unknown" } }, /expected true or false/);
  await call("update_database_row", { ...rowTarget, cells: { [approved.columnId]: "YES" } });
  assert.equal((await readCells()).rows[0].cells.Approval.value, true);

  const customName = "__proto__";
  const custom = await call("add_database_column", { databaseBlockId, name: customName, type: "number" });
  await call("update_database_row", { ...rowTarget, cells: { [custom.columnId]: 55 } });
  const fullCustomCells = (await readCells()).rows[0].cells;
  assert.equal(Object.hasOwn(fullCustomCells, customName), true);
  assert.equal(fullCustomCells[customName].value, 55);
  const compactCustomCells = (await call("read_database_cells", {
    databaseBlockId, compact: true, columns: [custom.columnId],
  })).rows[0].cells;
  assert.deepEqual(compactCustomCells, { [customName]: 55 });

  cellsMap.delete("row-b");
  const noOpRevision = await revision();
  await unchanged(async () => {
    const singleNoOp = await call("update_database_row", { ...rowTarget, cells: {} });
    assert.equal(singleNoOp.updated, true);
    assert.equal(singleNoOp.revision, noOpRevision);
    const batchNoOp = await call("update_database_rows", {
      databaseBlockId, rows: [{ rowBlockId: "row-b", cells: {} }],
    });
    assert.equal(batchNoOp.updated, 1);
    assert.deepEqual(batchNoOp.rowBlockIds, ["row-b"]);
    assert.equal(batchNoOp.revision, noOpRevision);
    assert.equal(cellsMap.has("row-b"), false);
  });
  const beforeLink = blockPushes.filter(id => id === docId).length;
  const link = await call("update_database_rows", {
    databaseBlockId, rows: [{ rowBlockId: "row-b", cells: {}, linkedDocId: docId }],
  });
  assert.notEqual(link.revision, noOpRevision);
  assert.equal(blockPushes.filter(id => id === docId).length, beforeLink + 1);
  assert.equal((await readCells()).rows[1].linkedDocId, docId);
  assert.equal(cellsMap.has("row-b"), false, "a link-only edit does not create an empty cells map");

  await mutate("update_database_column", { columnId: "title", name: "toString" });
  const untitled = await call("add_database_row", { databaseBlockId, cells: {} });
  const namedById = await call("add_database_row", { databaseBlockId, cells: { title: "A title" } });
  const inserted = await call("read_database_cells", {
    databaseBlockId, rowBlockIds: [untitled.rowBlockId, namedById.rowBlockId],
  });
  assert.deepEqual(inserted.rows.map(row => row.title), [null, "A title"]);

  const pointsDbId = "points-database";
  const pointsDb = seedBlock(pointsDbId, "affine:database", []);
  pointsDb.set("prop:columns", Y.Array.from([
    yMap({ id: "row-name", name: "Name", type: "title" }),
    yMap({ id: "title", name: "Points", type: "number" }),
  ]));
  pointsDb.set("prop:cells", new Y.Map());
  const pointsRow = await call("add_database_row", { databaseBlockId: pointsDbId, cells: { title: 5 } });
  const readPoints = async () => (await call("read_database_cells", {
    databaseBlockId: pointsDbId, rowBlockIds: [pointsRow.rowBlockId],
  })).rows[0];
  const initialPoints = await readPoints();
  assert.equal(initialPoints.title, null, "a non-title column ID must not also populate the row title");
  assert.equal(initialPoints.cells.Points.value, 5);
  await call("update_database_row", {
    databaseBlockId: pointsDbId, rowBlockId: pointsRow.rowBlockId, cells: { Name: "Keep", title: 6 },
  });
  const updatedPoints = await readPoints();
  assert.equal(updatedPoints.title, "Keep");
  assert.equal(updatedPoints.cells.Points.value, 6);

  const attachmentDbId = "attachment-database";
  const attachmentDb = seedBlock(attachmentDbId, "affine:database", []);
  attachmentDb.set("prop:columns", Y.Array.from([
    yMap({ id: "file-column", name: "Title", type: "attachment" }),
    yMap({ id: "file-notes", name: "Notes", type: "rich-text" }),
  ]));
  attachmentDb.set("prop:cells", new Y.Map());
  const attachmentNote = seedBlock("attachment-note", "affine:note", [attachmentDbId]);
  blocks.get("page").get("sys:children").push(["attachment-note"]);
  const seedBlobReference = (id, flavour, sourceId, reachable = true) => {
    seedBlock(id, flavour).set("prop:sourceId", sourceId);
    if (reachable) attachmentNote.get("sys:children").push([id]);
  };
  const attachment = { sourceId: "blob-one", name: "one.pdf", mimeType: "application/pdf", size: 12 };
  const secondAttachment = { sourceId: "blob-two", name: "two.png" };
  const orphanAttachment = { sourceId: "blob-orphan", name: "orphan.pdf" };
  const wrongFlavour = { sourceId: "blob-wrong-flavour", name: "wrong.txt" };
  seedBlobReference("attachment-ref", "affine:attachment", attachment.sourceId);
  seedBlobReference("image-ref", "affine:image", secondAttachment.sourceId);
  seedBlobReference("orphan-ref", "affine:attachment", orphanAttachment.sourceId, false);
  seedBlobReference("paragraph-ref", "affine:paragraph", wrongFlavour.sourceId);
  const requiresReference = /attachment sourceId must reference an attachment or image block in the same document\./;
  for (const unprotected of [orphanAttachment, wrongFlavour]) {
    await rejects("add_database_row", {
      databaseBlockId: attachmentDbId, cells: { Title: unprotected },
    }, requiresReference);
  }
  await rejects("add_database_rows", {
    databaseBlockId: attachmentDbId,
    rows: [{ cells: { Title: attachment } }, { cells: { Title: orphanAttachment } }],
  }, requiresReference);
  const composeAttachmentTable = {
    intent: "table", title: "Attachment seeds", columns: [{ name: "Files", type: "attachment" }],
  };
  await rejects("compose_database_from_intent", {
    ...composeAttachmentTable, seedRows: [{ Files: attachment }, { Files: wrongFlavour }],
  }, requiresReference);
  const composed = await call("compose_database_from_intent", {
    ...composeAttachmentTable, seedRows: [{ Files: attachment }],
  });
  const composedRows = await call("read_database_cells", { databaseBlockId: composed.databaseBlockId });
  assert.deepEqual(composedRows.rows[0].cells.Files.value, [attachment]);

  const createdAttachmentRow = await call("add_database_row", {
    databaseBlockId: attachmentDbId, cells: { Title: attachment },
  });
  const attachmentRowId = createdAttachmentRow.rowBlockId;
  const attachmentCells = attachmentDb.get("prop:cells");
  const storedValue = () => attachmentCells.get(attachmentRowId).get("file-column").get("value");
  let nativeValue = storedValue();
  assert.deepEqual(Object.keys(nativeValue), ["blob-one"]);
  assert.deepEqual({ ...nativeValue["blob-one"], order: undefined }, {
    id: "blob-one", name: "one.pdf", mime: "application/pdf", size: 12, order: undefined,
  });
  assert.match(nativeValue["blob-one"].order, /^[A-Za-z0-9]+0[1-9A-Za-z]{32}$/);
  assert.doesNotThrow(() => generateKeyBetween(nativeValue["blob-one"].order.slice(0, -33), null));
  assert.equal(blocks.get(attachmentRowId).get("prop:text").toString(), "");
  const readAttachment = async (compact = false) => (await call("read_database_cells", {
    databaseBlockId: attachmentDbId, rowBlockIds: [attachmentRowId], compact,
  })).rows[0];
  assert.deepEqual((await readAttachment()).cells.Title.value, [attachment]);
  await call("update_database_row", {
    databaseBlockId: attachmentDbId, rowBlockId: attachmentRowId,
    cells: { "file-column": [attachment, secondAttachment] },
  });
  nativeValue = storedValue();
  assert.deepEqual(Object.keys(nativeValue), ["blob-one", "blob-two"]);
  assert.ok(nativeValue["blob-one"].order < nativeValue["blob-two"].order);
  assert.equal(nativeValue["blob-two"].id, "blob-two");
  assert.equal(Object.hasOwn(nativeValue["blob-two"], "mime"), false);
  assert.deepEqual((await readAttachment(true)).cells.Title, [attachment, secondAttachment]);
  assert.equal(blocks.get(attachmentRowId).get("prop:text").toString(), "");
  await rejects("update_database_row", {
    databaseBlockId: attachmentDbId, rowBlockId: attachmentRowId,
    cells: { Title: [attachment, attachment] },
  }, /duplicate attachment sourceId/);
  const batchAttachments = await call("add_database_rows", {
    databaseBlockId: attachmentDbId,
    rows: [
      { cells: { "file-column": secondAttachment } },
      { cells: { Title: attachment } },
      { cells: { Notes: "No attachment cell" } },
    ],
  });
  assert.equal(batchAttachments.rowBlockIds.length, 3);
  const rowWithoutAttachment = batchAttachments.rowBlockIds[2];
  await rejects("update_database_rows", {
    databaseBlockId: attachmentDbId,
    rows: [
      { rowBlockId: attachmentRowId, cells: { Title: [] } },
      { rowBlockId: batchAttachments.rowBlockIds[0], cells: { Title: orphanAttachment } },
    ],
  }, requiresReference);
  await call("update_database_rows", {
    databaseBlockId: attachmentDbId,
    rows: [{ rowBlockId: attachmentRowId, cells: { Title: [] } }],
  });
  assert.deepEqual(storedValue(), {});
  assert.deepEqual((await readAttachment()).cells.Title.value, []);
  const emptyAttachmentRows = await call("read_database_cells", {
    databaseBlockId: attachmentDbId, where: [{ column: "Title", op: "empty" }],
  });
  assert.deepEqual(emptyAttachmentRows.rows.map(row => row.rowBlockId), [attachmentRowId, rowWithoutAttachment]);
  await rejects("read_database_cells", {
    databaseBlockId: attachmentDbId, where: [{ column: "Title", op: "contains", value: "one.pdf" }],
  }, /attachment columns only support the empty filter/);
  await rejects("read_database_cells", {
    databaseBlockId: attachmentDbId, sort: [{ column: "Title", dir: "asc" }],
  }, /attachment columns do not support sorting/);

  seedBlobReference("earlier-ref", "affine:attachment", "earlier");
  seedBlobReference("later-ref", "affine:attachment", "later");
  attachmentCells.get(attachmentRowId).get("file-column").set("value", {
    later: { id: "later", name: "later.txt", mime: "", order: "a1" },
    earlier: { id: "earlier", name: "earlier.txt", mime: "text/plain", order: "a0" },
  });
  const nativeAttachments = (await readAttachment()).cells.Title.value;
  assert.deepEqual(nativeAttachments, [
    { sourceId: "earlier", name: "earlier.txt", mimeType: "text/plain" },
    { sourceId: "later", name: "later.txt" },
  ]);
  await call("update_database_row", {
    databaseBlockId: attachmentDbId, rowBlockId: attachmentRowId,
    cells: { Title: nativeAttachments },
  });
  assert.deepEqual((await readAttachment()).cells.Title.value, nativeAttachments);
  assert.equal(Object.hasOwn(storedValue().later, "mime"), false, "blank native MIME is omitted on round-trip");

  attachmentCells.get(attachmentRowId).get("file-column").set("value", yMap({
    native: yMap({ id: "native", name: "native.txt", order: "a0" }),
  }));
  const legacyUnprotected = [{ sourceId: "native", name: "native.txt" }];
  assert.deepEqual((await readAttachment()).cells.Title.value, legacyUnprotected);
  await call("update_database_row", {
    databaseBlockId: attachmentDbId, rowBlockId: attachmentRowId,
    cells: { Notes: "Legacy attachment kept" },
  });
  const editedLegacyRow = await readAttachment();
  assert.deepEqual(editedLegacyRow.cells.Title.value, legacyUnprotected);
  assert.equal(editedLegacyRow.cells.Notes.value, "Legacy attachment kept");
  await rejects("update_database_row", {
    databaseBlockId: attachmentDbId, rowBlockId: attachmentRowId,
    cells: { Title: legacyUnprotected },
  }, requiresReference);
  await call("update_database_row", {
    databaseBlockId: attachmentDbId, rowBlockId: attachmentRowId, cells: { Title: [] },
  });
  assert.deepEqual((await readAttachment()).cells.Title.value, []);
  attachmentCells.get(attachmentRowId).get("file-column").set("value", Y.Array.from([attachment]));
  assert.deepEqual((await readAttachment()).cells.Title.value, [attachment], "legacy array values remain readable");
  attachmentCells.get(attachmentRowId).get("file-column").set("value", {
    invalid: { id: "different", name: "bad.txt", order: "a0" },
  });
  const invalidCell = (await readAttachment()).cells.Title;
  assert.match(invalidCell.warning, /invalid native attachment entry "invalid"/);
  assert.deepEqual(invalidCell, {
    columnId: "file-column", type: "attachment", value: null, warning: invalidCell.warning,
  });
  assert.deepEqual((await readAttachment(true)).cells.Title, { value: null, warning: invalidCell.warning });
  const readWithInvalidCell = await call("read_database_cells", { databaseBlockId: attachmentDbId });
  assert.equal(readWithInvalidCell.rows.find(row => row.rowBlockId === attachmentRowId).cells.Notes.value,
    "Legacy attachment kept");
  assert.deepEqual(
    readWithInvalidCell.rows.find(row => row.rowBlockId === batchAttachments.rowBlockIds[0]).cells.Title.value,
    [secondAttachment],
  );
  const emptyRowsWithInvalidCell = await call("read_database_cells", {
    databaseBlockId: attachmentDbId, where: [{ column: "Title", op: "empty" }],
  });
  assert.deepEqual(emptyRowsWithInvalidCell.rows.map(row => row.rowBlockId), [rowWithoutAttachment]);

  attachmentDb.get("prop:columns").push([yMap({ id: "row-title", name: "Name", type: "title" })]);
  const titledAttachmentRow = await call("add_database_row", {
    databaseBlockId: attachmentDbId, cells: { Name: "Keep title", Title: attachment },
  });
  await call("update_database_row", {
    databaseBlockId: attachmentDbId, rowBlockId: titledAttachmentRow.rowBlockId,
    cells: { Title: secondAttachment },
  });
  const titledRead = await call("read_database_cells", {
    databaseBlockId: attachmentDbId, rowBlockIds: [titledAttachmentRow.rowBlockId],
  });
  assert.equal(titledRead.rows[0].title, "Keep title");
  assert.deepEqual(titledRead.rows[0].cells.Title.value, [secondAttachment]);

  const linkDbId = "link-title-alias-database";
  const linkDb = seedBlock(linkDbId, "affine:database", []);
  linkDb.set("prop:columns", Y.Array.from([
    yMap({ id: "row-title", name: "Name", type: "title" }),
    yMap({ id: "link-column", name: "Title", type: "link" }),
  ]));
  linkDb.set("prop:cells", new Y.Map());
  const originalLinkTitle = "https://example.com/original";
  const updatedLinkTitle = "https://example.com/updated";
  const linkTitleRow = await call("add_database_row", {
    databaseBlockId: linkDbId, cells: { Title: originalLinkTitle },
  });
  const readLinkTitleRow = async () => (await call("read_database_cells", {
    databaseBlockId: linkDbId, rowBlockIds: [linkTitleRow.rowBlockId],
  })).rows[0];
  const originalLinkRow = await readLinkTitleRow();
  assert.equal(originalLinkRow.title, originalLinkTitle);
  assert.equal(originalLinkRow.cells.Title.value, originalLinkTitle);
  await call("update_database_row", {
    databaseBlockId: linkDbId, rowBlockId: linkTitleRow.rowBlockId,
    cells: { Title: updatedLinkTitle },
  });
  const updatedLinkRow = await readLinkTitleRow();
  assert.equal(updatedLinkRow.title, updatedLinkTitle);
  assert.equal(updatedLinkRow.cells.Title.value, updatedLinkTitle);

  await call("update_database_row", {
    databaseBlockId: attachmentDbId, rowBlockId: titledAttachmentRow.rowBlockId,
    cells: { Title: [attachment, secondAttachment] },
  });
  const requiresReachableBlock = /last reachable attachment or image block.*still uses it/;
  await rejects("delete_block", { blockId: "attachment-ref" }, requiresReachableBlock);
  await rejects("delete_block", { blockId: "image-ref" }, requiresReachableBlock);
  seedBlock("orphan-note-for-move", "affine:note");
  await rejects("move_block", {
    blockId: "attachment-ref", placement: { parentId: "orphan-note-for-move" },
  }, requiresReachableBlock);

  seedBlock("attachment-wrapper", "affine:note", ["duplicate-attachment"]);
  seedBlock("duplicate-attachment", "affine:attachment").set("prop:sourceId", attachment.sourceId);
  blocks.get("page").get("sys:children").push(["attachment-wrapper"]);
  assert.equal((await call("delete_block", { blockId: "attachment-ref" })).deleted, true);
  await rejects("delete_block", { blockId: "attachment-wrapper" }, requiresReachableBlock);
  await rejects("delete_block", {
    blockId: "attachment-wrapper", deleteChildren: false,
  }, requiresReachableBlock);

  const owner = await call("add_database_row", { databaseBlockId: attachmentDbId, cells: {} });
  const ownedAttachment = { sourceId: "row-owned-attachment", name: "row-file.txt" };
  seedBlock("row-owned-attachment-block", "affine:image").set("prop:sourceId", ownedAttachment.sourceId);
  blocks.get(owner.rowBlockId).get("sys:children").push(["row-owned-attachment-block"]);
  await call("update_database_row", {
    databaseBlockId: attachmentDbId, rowBlockId: titledAttachmentRow.rowBlockId,
    cells: { Title: ownedAttachment },
  });
  await rejects("delete_database_row", {
    databaseBlockId: attachmentDbId, rowBlockId: owner.rowBlockId,
  }, requiresReachableBlock);
  await call("update_database_row", {
    databaseBlockId: attachmentDbId, rowBlockId: titledAttachmentRow.rowBlockId,
    cells: { Title: [] },
  });
  await call("update_database_row", {
    databaseBlockId: attachmentDbId, rowBlockId: owner.rowBlockId,
    cells: { Title: ownedAttachment },
  });
  assert.equal((await call("delete_database_row", {
    databaseBlockId: attachmentDbId, rowBlockId: owner.rowBlockId,
  })).deleted, true);

  // Isolate the original database in a second note. Replacing the main note
  // must not remove its surviving rows' image anchor.
  const mainNoteChildren = attachmentNote.get("sys:children");
  mainNoteChildren.delete(mainNoteChildren.toArray().indexOf(attachmentDbId), 1);
  const secondNote = seedBlock("surviving-attachment-db-note", "affine:note", [attachmentDbId]);
  blocks.get("page").get("sys:children").push(["surviving-attachment-db-note"]);
  await rejects("replace_doc_with_markdown", { markdown: "Replacement" }, requiresReachableBlock);
  secondNote.get("sys:children").delete(0, 1);
  mainNoteChildren.push([attachmentDbId]);
  assert.equal((await call("replace_doc_with_markdown", { markdown: "Replacement" })).replaced, true);

  console.log("PASS: database maintenance, select options, view columns, persisted deltas and stale writes");
} finally {
  for (const socket of wss.clients) socket.terminate();
  await new Promise(resolve => wss.close(resolve));
  for (const value of docs.values()) value.destroy();
}
