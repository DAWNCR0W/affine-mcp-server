import assert from "node:assert/strict";
import { formatDatabaseCsv, parseDatabaseCsv, unescapeDatabaseCsvText } from "../dist/databaseSyncCsv.js";
import { normalizeDatabaseNumericKey, normalizeDatabaseSyncValue } from "../dist/databaseSyncValues.js";
import { createResponseFixture, databaseDocId, databaseBlockId } from "./support/response-fixture.mjs";

assert.deepEqual(parseDatabaseCsv('\uFEFFA,B\r\n"문단\n두 번째 줄","따옴표 "" 및 쉼표,"\r\n'), [
  ["A", "B"], ["문단\n두 번째 줄", '따옴표 " 및 쉼표,'],
]);
assert.deepEqual(parseDatabaseCsv("a,b\n1,"), [["a", "b"], ["1", ""]]);
for (const invalid of ['a,"unclosed', '"a" trailing', 'bare"quote']) assert.throws(() => parseDatabaseCsv(invalid));
assert.throws(() => parseDatabaseCsv("a\n" + "a".repeat(32 * 1024 + 1)), /32 KiB/);
assert.throws(() => parseDatabaseCsv("a\n" + "a\n".repeat(201)), /200/);
function* oversizedExport() {
  for (let index = 0; index < 64; index++) yield ["x".repeat(32768)];
  assert.fail("The export must stop reading rows at the byte limit.");
}
assert.throws(() => formatDatabaseCsv(oversizedExport()), /2 MiB/);
const spreadsheetFields = ["=1+1", "\t=1+1", "'literal", "일반", -12];
const protectedFields = parseDatabaseCsv(formatDatabaseCsv([spreadsheetFields]))[0];
assert.deepEqual(protectedFields, ["'=1+1", "'\t=1+1", "''literal", "일반", "-12"]);
assert.deepEqual(protectedFields.map(unescapeDatabaseCsvText), ["=1+1", "\t=1+1", "'literal", "일반", "-12"]);
const capText = ('한"\n\\').repeat(5461) + '""';
assert.equal(Buffer.byteLength(capText), 32 * 1024);
const capField = parseDatabaseCsv(formatDatabaseCsv([["Notes"], [capText]]))[1][0];
assert.equal(normalizeDatabaseSyncValue("rich-text", capField, true), capText);
assert.equal(normalizeDatabaseSyncValue("rich-text", capText, false), capText);
assert.throws(() => normalizeDatabaseSyncValue("rich-text", capText + '"', false), /32 KiB/);
assert.equal(normalizeDatabaseSyncValue("date", 1.25, false), 1);
assert.equal(normalizeDatabaseSyncValue("date", new Date(8_640_000_000_000_000).toISOString(), true), 8_640_000_000_000_000);
assert.equal(normalizeDatabaseSyncValue("date", "2026-12-14T09:03+0900", true), Date.parse("2026-12-14T00:03Z"));
assert.equal(normalizeDatabaseNumericKey("0001.230e-1"), 0.123);
assert.equal(normalizeDatabaseNumericKey("-0.00e50"), 0);
for (const value of ["9007199254740993", "1.000000000000000001", "1e-900", 9_007_199_254_740_992]) {
  assert.throws(() => normalizeDatabaseNumericKey(value), /without rounding/);
}

const fixture = await createResponseFixture();
const scope = { docId: databaseDocId, databaseBlockId };
const keyed = { ...scope, keyColumn: "external-key" };
const fixtureBlocks = fixture.docs.get(databaseDocId).getMap("blocks");
const columns = fixtureBlocks.get(databaseBlockId).get("prop:columns");
columns.delete(0, 1);
columns.insert(0, [{ id: "title", name: "Row title", type: "title" }]);
columns.push([
  { id: "external-key", name: "External key", type: "rich-text" },
  { id: "approved", name: "Approved", type: "checkbox" },
  { id: "secondary-label", name: "Title", type: "rich-text" },
]);
const firstRows = [
  { "external-key": "주문-1", title: "새 주문", estimate: 3, approved: false, notes: "문장\n다음 줄" },
  { "external-key": "주문-2", Title: "두 번째 주문의 태그", estimate: -2, approved: true },
];
const preview = rows => fixture.call("upsert_database_rows", { ...keyed, rows });
const commit = (rows, expectedRevision) => fixture.call("upsert_database_rows", {
  ...keyed, rows, dryRun: false, expectedRevision,
});
try {
  const plan = await preview(firstRows);
  assert.equal(plan.dryRun, true);
  assert.equal(plan.created, 2);
  assert(plan.rows.every(row => row.action === "create" && row.rowBlockId === undefined));
  assert.match(plan.revision, /^[a-f0-9]{64}$/);
  assert.equal(fixture.pushes, 0);

  const saved = await commit(firstRows, plan.revision);
  assert.equal(saved.created, 2);
  assert(saved.rows.every(row => row.rowBlockId));
  assert.equal(fixture.pushes, 1, "a mixed keyed batch uses one document push");
  const createdAlias = (await fixture.call("read_database_cells", { ...scope, rowBlockIds: [saved.rows[1].rowBlockId] })).rows[0];
  assert.equal(createdAlias.title, null, "a regular cell named Title does not initialize the row paragraph");
  assert.equal(createdAlias.cells.Title.value, "두 번째 주문의 태그");
  const pushed = fixture.pushes;
  const replay = await commit(firstRows, saved.revision);
  assert.equal(replay.unchanged, 2);
  assert.equal(fixture.pushes, pushed, "an exact replay sends no update");

  const changed = [{ "external-key": "주문-1", estimate: 5, Title: "보조 이름" },
    { "external-key": "주문-3", title: "새 항목", estimate: 0 }];
  const dryChanged = await preview(changed);
  assert.deepEqual(dryChanged.rows.map(row => row.action), ["update", "create"]);
  assert.deepEqual(dryChanged.rows[0].changedColumns, ["estimate", "secondary-label"]);
  const applied = await commit(changed, dryChanged.revision);
  assert.equal(applied.rows[0].rowBlockId, saved.rows[0].rowBlockId);
  assert.equal(fixture.pushes - pushed, 1);
  const inspected = await fixture.call("read_database_cells", { ...scope, rowBlockIds: [saved.rows[0].rowBlockId] });
  assert.equal(inspected.rows[0].title, "새 주문");
  assert.equal(inspected.rows[0].cells.Notes.value, "문장\n다음 줄");
  assert.equal(inspected.rows[0].cells.Title.value, "보조 이름");

  const formatted = [{ "external-key": "주문-2", notes: [
    { insert: "굵", attributes: { bold: true } }, { insert: "게", attributes: { bold: true } },
  ] }];
  const rich = await preview(formatted);
  assert.equal((await commit(formatted, rich.revision)).updated, 1);
  assert.equal((await preview(formatted)).unchanged, 1, "Yjs can coalesce adjacent rich text runs");

  const upload = "external-key,title,estimate,approved,notes\r\n주문-3,,3,false,\"새로운, 메모\n다음 줄\"\r\n";
  const csvPlan = await fixture.call("import_database_csv", { ...keyed, csv: upload });
  assert.equal(csvPlan.updated, 1);
  const imported = await fixture.call("import_database_csv", {
    ...keyed, csv: upload, dryRun: false, expectedRevision: csvPlan.revision,
  });
  assert.equal(imported.updated, 1);
  const exported = await fixture.call("export_database_csv", {
    ...scope, columns: ["External key", "approved", "notes"],
  });
  assert.equal(exported.rowCount, 43);
  const decoded = parseDatabaseCsv(exported.csv);
  assert.deepEqual(decoded[0], ["external-key", "approved", "notes"]);
  assert.deepEqual(decoded.at(-1), ["주문-3", "false", "새로운, 메모\n다음 줄"]);
  const beforeInvalid = fixture.pushes;
  await assert.rejects(preview([{ "external-key": "duplicate" }, { "external-key": "duplicate" }]), /duplicate external key/i);
  await assert.rejects(preview([{ "external-key": "주문-1", estimate: "5" }]), /finite decimal number/i);
  await assert.rejects(preview([{ "external-key": "주문-1", "External key": "other" }]), /more than once/i);
  await assert.rejects(fixture.call("import_database_csv", { ...keyed, csv: "external-key,estimate\nmissing-column" }), /expected 2 fields|2 fields|expected 2/i);
  await assert.rejects(fixture.call("import_database_csv", {
    ...keyed, csv: "external-key,due\n주문-1,2026-02-30\n",
  }), /expected a valid ISO date/i);
  const current = await preview(firstRows);
  const stale = await commit(changed, plan.revision);
  assert.equal(stale.code || stale.errorCode, "STALE_DOCUMENT_REVISION");
  assert.equal(fixture.pushes, beforeInvalid);
  assert.notEqual(current.revision, plan.revision);

  const readback = [{ "external-key": "주문-1", estimate: 25 }];
  const readbackPlan = await preview(readback);
  const savedDocument = fixture.docs.get(databaseDocId);
  const originalRow = saved.rows[0].rowBlockId;
  // Modify the acknowledged Yjs state before the separate verification read.
  savedDocument.once("update", () => {
    const persisted = fixtureBlocks.get(databaseBlockId).get("prop:cells").get(originalRow);
    persisted.get("estimate").set("value", 36);
  });
  await assert.rejects(commit(readback, readbackPlan.revision), /submitted but could not be verified/i);
  const readAfterRace = await fixture.call("read_database_cells", { ...scope, rowBlockIds: [originalRow] });
  assert.equal(readAfterRace.rows[0].cells.Estimate.value, 36);

  // Simulate duplicate stored keys from an AFFiNE editor or another process.
  await fixture.call("update_database_row", { ...scope, rowBlockId: saved.rows[1].rowBlockId, cells: { "external-key": "주문-1" } });
  await assert.rejects(preview(firstRows), /duplicate external keys/i);
} finally {
  await fixture.close();
}

const identityFixture = await createResponseFixture();
try {
  const blocks = identityFixture.docs.get(databaseDocId).getMap("blocks");
  const database = blocks.get(databaseBlockId);
  database.get("sys:children").delete(2, 38);
  database.get("prop:columns").push([
    { id: "external-key", name: "External key", type: "rich-text" },
    { id: "choice-key", name: "Choice key", type: "select", data: { options: [] } },
  ]);
  const cells = database.get("prop:cells");
  const firstRow = cells.get("row00");
  firstRow.set("choice-key", { value: "retired-option-id" });
  const pushes = identityFixture.pushes;
  await assert.rejects(identityFixture.call("upsert_database_rows", {
    ...scope, keyColumn: "choice-key", rows: [{ "choice-key": "retired-option-id", estimate: 42 }],
  }), /Invalid stored external key on row 'row00', column 'choice-key'/);
  firstRow.get("estimate").set("value", false);
  await assert.rejects(identityFixture.call("upsert_database_rows", {
    ...scope, keyColumn: "estimate", rows: [{ estimate: 0, notes: "Must not match" }],
  }), /Invalid stored external key on row 'row00', column 'estimate'/);
  firstRow.get("estimate").set("value", 0);
  await assert.rejects(identityFixture.call("import_database_csv", {
    ...scope, keyColumn: "estimate", csv: "estimate,notes\n1.000000000000000001,Must not match\n",
  }), /without rounding/);
  assert.equal(identityFixture.pushes, pushes);

  await identityFixture.call("update_database_row", {
    ...scope, rowBlockId: "row00", cells: { "external-key": "=literal" },
  });
  await identityFixture.call("update_database_row", {
    ...scope, rowBlockId: "row01", cells: { "external-key": "'=literal" },
  });
  const ordinaryCsv = { ...keyed, csv: "external-key,notes\n'=literal,only this row\n" };
  const literalPlan = await identityFixture.call("import_database_csv", ordinaryCsv);
  assert.equal(literalPlan.rows[0].rowBlockId, "row01");
  await identityFixture.call("import_database_csv", { ...ordinaryCsv, dryRun: false, expectedRevision: literalPlan.revision });
  const escapedPlan = await identityFixture.call("import_database_csv", { ...ordinaryCsv, spreadsheetEscaped: true });
  assert.equal(escapedPlan.rows[0].rowBlockId, "row00");
  const exported = await identityFixture.call("export_database_csv", { ...scope, columns: ["external-key", "notes"] });
  const roundTrip = await identityFixture.call("import_database_csv", { ...keyed, csv: exported.csv, spreadsheetEscaped: true });
  assert.equal(roundTrip.unchanged, 2);
  assert.deepEqual(roundTrip.rows.map(row => row.rowBlockId), ["row00", "row01"]);

  firstRow.get("estimate").set("value", false);
  await assert.rejects(identityFixture.call("export_database_csv", {
    ...scope, columns: ["external-key", "estimate"],
  }), /Invalid stored value on row 'row00', column 'estimate'/);
  const repair = { ...keyed, rows: [{ "external-key": "=literal", estimate: 0, "choice-key": "retired-option-id" }] };
  const repairPlan = await identityFixture.call("upsert_database_rows", repair);
  assert.equal(repairPlan.rows[0].rowBlockId, "row00");
  assert.deepEqual(repairPlan.rows[0].changedColumns, ["estimate", "choice-key"]);
  await identityFixture.call("upsert_database_rows", { ...repair, dryRun: false, expectedRevision: repairPlan.revision });
  const readBack = await identityFixture.call("read_database_cells", { ...scope, rowBlockIds: ["row00"] });
  assert.equal(readBack.rows[0].cells.Estimate.value, 0);
  assert.equal(readBack.rows[0].cells["Choice key"].value, "retired-option-id");
  assert.notEqual(readBack.rows[0].cells["Choice key"].optionId, "retired-option-id");
  assert.equal((await identityFixture.call("upsert_database_rows", repair)).unchanged, 1);
} finally {
  await identityFixture.close();
}
console.log("PASS: keyed database previews, revision guards, one-push commits, CSV fidelity and exact replays");
