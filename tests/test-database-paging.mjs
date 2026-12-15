import assert from "node:assert/strict";
import * as Y from "yjs";
import { parseDatabaseCsv } from "../dist/databaseSyncCsv.js";
import { createResponseFixture, databaseDocId, databaseBlockId, reference } from "./support/response-fixture.mjs";

const fixture = await createResponseFixture();
const scope = { docId: databaseDocId, databaseBlockId };
const read = input => fixture.call("read_database_cells", { ...scope, ...input });
const csv = input => fixture.call("export_database_csv", { ...scope, ...input });
const blocks = fixture.docs.get(databaseDocId).getMap("blocks");
const db = blocks.get(databaseBlockId);

try {
  const { database } = await fixture.call("get_capabilities");
  assert.equal(database.rowPagination, true);
  assert.equal(database.csvPagination, true);
  const legacy = await read({ limit: 2 });
  assert.deepEqual(Object.keys(legacy), ["rows"]);
  assert.equal((await csv({})).rowCount, 40);
  const query = {
    where: [{ column: "Status", op: "eq", value: "open" }],
    sort: [{ column: "Due", dir: "desc" }],
    columns: ["Notes"],
    compact: true,
  };
  const expected = await read(query);
  const seen = [];
  let offset = 0, pageRevision;
  do {
    const page = await read({ ...query, limit: 7, offset, pageRevision });
    assert.equal(page.totalCount, 20);
    assert.equal(page.offset, offset);
    assert.equal(page.limit, 7);
    assert.equal(page.hasMore, offset < 14);
    assert.equal(page.nextOffset, offset < 14 ? offset + 7 : null);
    assert.match(page.pageRevision, /^[a-f0-9]{64}$/);
    pageRevision ??= page.pageRevision;
    assert.equal(page.pageRevision, pageRevision);
    seen.push(...page.rows);
    offset = page.nextOffset;
  } while (offset !== null);
  assert.deepEqual(seen, expected.rows);
  assert.deepEqual(seen.map(row => row.rowBlockId), Array.from({ length: 20 }, (_, i) => "row" + String(38 - 2 * i).padStart(2, "0")));
  assert.ok(seen.every(row => Object.keys(row.cells).join() === "Notes"));
  assert.equal(seen.at(-1).linkedDocId, reference.attributes.reference.pageId);
  const past = await read({ offset: 41, limit: 3 });
  assert.deepEqual(past.rows, []);
  assert.equal(past.totalCount, 40);
  assert.equal(past.nextOffset, null);
  assert.equal(past.hasMore, false);
  assert.equal((await read({ offset: 20, limit: 20 })).nextOffset, null);
  const requested = await read({ rowBlockIds: ["row09", "row02", "row29"], offset: 1, limit: 1 });
  assert.equal(requested.rows[0].rowBlockId, "row02");
  assert.equal(requested.totalCount, 3);
  await assert.rejects(read({ rowBlockIds: ["row01", "missing"], limit: 1 }), /not found/);
  for (const options of [{ offset: -1 }, { offset: 0.5 }, { pageRevision: "stale" }]) {
    await assert.rejects(read(options));
    await assert.rejects(csv(options));
  }
  await assert.rejects(csv({ limit: 201 }));
  await assert.rejects(csv({ limit: 0 }));

  // Legacy titles are also valid rich text. Keep the link in both response shapes.
  blocks.get("row00").set("prop:text", [{ insert: "Legacy" }, reference]);
  for (const compact of [true, false]) {
    const { rows: [first] } = await read({ compact, limit: 1 });
    assert.equal(first.linkedDocId, reference.attributes.reference.pageId);
    assert.deepEqual(first.titleDeltas, [{ insert: "Legacy" }, reference]);
  }
  await assert.rejects(read({ ...query, offset: 7, pageRevision }), e => e.code === "database_page_changed");

  const children = db.get("sys:children");
  const extra = Array.from({ length: 165 }, (_, i) => "added-" + i);
  children.push(extra);
  for (const id of extra) {
    blocks.set(id, new Y.Map([
      ["sys:id", id], ["sys:flavour", "affine:paragraph"],
      ["sys:children", new Y.Array()], ["prop:text", new Y.Text(id)],
    ]));
  }
  await assert.rejects(csv({}), /more than 200 rows/);
  const columns = ["Title", "Estimate"];
  const head = await csv({ columns, offset: 0 });
  assert.equal(head.rowCount, 200);
  assert.equal(head.totalCount, 205);
  assert.equal(head.hasMore, true);
  assert.equal(head.nextOffset, 200);
  const tail = await csv({ columns, offset: head.nextOffset, pageRevision: head.pageRevision });
  assert.equal(tail.rowCount, 5);
  assert.equal(tail.hasMore, false);
  assert.equal(tail.nextOffset, null);
  assert.deepEqual(parseDatabaseCsv(head.csv)[0], ["title", "estimate"]);
  assert.deepEqual(parseDatabaseCsv(tail.csv), [["title", "estimate"], ...extra.slice(-5).map(id => [id, ""])]);
  assert.deepEqual([...parseDatabaseCsv(head.csv).slice(41), ...parseDatabaseCsv(tail.csv).slice(1)].map(row => row[0]), extra);
  const last = await csv({ offset: 205, columns });
  assert.equal(last.rowCount, 0);
  assert.deepEqual(parseDatabaseCsv(last.csv), [["title", "estimate"]]);
  assert.equal((await csv({ limit: 11 })).nextOffset, 11);
  children.delete(0, 1);
  await assert.rejects(csv({ columns, offset: 200, pageRevision: head.pageRevision }), e => e.code === "database_page_changed");
  // A malformed option must not silently change the exported value.
  const defs = db.get("prop:columns");
  const status = defs.get(1);
  defs.delete(1, 1);
  defs.insert(1, [{ ...status, data: { options: [...status.data.options, { id: "closed-id", value: "duplicate" }] } }]);
  assert.equal((await read({ compact: true, limit: 1 })).rows[0].cells.Status, "closed");
  await assert.rejects(csv({ columns: ["status"], offset: 0, limit: 1 }), /Invalid stored value/);
  assert.equal(fixture.pushes, 0);
} finally {
  await fixture.close();
}
console.log("PASS database pagination, filtered order, CSV page boundaries, linked titles and stale pages");
