import assert from "node:assert/strict";
import { z } from "zod/v3";
import { convertExternalRows } from "../dist/integrations/rows.js";
import { prepareExternalImport, registerIntegrationTools } from "../dist/tools/integrations.js";
import { createResponseFixture, databaseDocId, databaseBlockId } from "./support/response-fixture.mjs";

const issue = {
  id: 9123, node_id: "I_example", number: 34, title: "배포 확인",
  state: "OPEN", labels: [{ name: "수정" }, { name: "수정" }, { name: "urgent" }],
  html_url: "https://github.com/example/repo/issues/34", body: "첫 줄\n둘째 줄",
  user: { login: "example" },
};
const issueOptions = { keyColumn: "external", mapping: { title: "name", labels: "tags", number: "n", url: "url" } };
const converted = convertExternalRows("github_issues", { items: [issue], total_count: 3 }, issueOptions);
assert.deepEqual(converted, {
  keyColumn: "external",
  rows: [{ external: "github_issues:node:I_example", name: "배포 확인", tags: ["수정", "urgent"], n: 34,
    url: "https://github.com/example/repo/issues/34" }],
  warnings: ["The source indicates more pages. Only the supplied records were converted."],
});
const graphqlIssue = {
  data: { repository: { issues: { nodes: [{ ...issue, node_id: undefined, id: "I_example", labels: { nodes: issue.labels } }] } } },
};
assert.deepEqual(convertExternalRows("github_issues", graphqlIssue, issueOptions).rows, converted.rows);
const edgeIssue = {
  ...issue, labels: { edges: issue.labels.map(node => ({ node })), totalCount: issue.labels.length },
};
const edgeExport = { data: { repository: { issues: {
  edges: [{ node: edgeIssue }], pageInfo: { hasNextPage: false, hasPreviousPage: true },
} } } };
assert.deepEqual(convertExternalRows("github_issues", edgeExport, issueOptions), converted);
assert.throws(() => convertExternalRows("github_issues", { ...edgeExport, errors: [{ message: "partial" }] }),
  /GitHub returned errors/);
assert.throws(() => convertExternalRows("github_issues", { issues: { edges: [null] } }), /GitHub record 1/);
for (const labels of [
  { nodes: [{ name: "one" }], pageInfo: { hasPreviousPage: true } },
  { edges: [{ node: { name: "one" } }], pageInfo: { hasNextPage: true } },
  { nodes: [], totalCount: 5 }, { nodes: [null] }, { edges: [{ node: {} }] },
]) {
  const partial = convertExternalRows("github_issues", [{ ...issue, labels }], issueOptions);
  assert.equal(Object.hasOwn(partial.rows[0], "tags"), false);
  assert.equal(partial.rows[0].name, issue.title);
  assert.match(partial.warnings[0], /incomplete labels.*record 1/);
}
assert.deepEqual(convertExternalRows("github_issues", [
  { ...issue, labels: { nodes: [], totalCount: 0 } },
], issueOptions).rows[0].tags, []);
assert.deepEqual(convertExternalRows("github_issues", { structuredContent: [issue] }, issueOptions).rows, converted.rows);
assert.deepEqual(convertExternalRows("github_issues", {
  content: [{ type: "text", text: JSON.stringify({ items: [issue] }) }],
}, issueOptions).rows, converted.rows);
assert.throws(() => convertExternalRows("github_issues", { isError: true, structuredContent: [issue] }), /returned an error/);
assert.throws(() => convertExternalRows("github_issues", { content: [{ type: "text", text: "truncated" }] }), /JSON export/);
assert.throws(() => convertExternalRows("github_issues", [issue, issue]), /Duplicate external key/);
assert.throws(() => convertExternalRows("github_issues", [{ title: "Missing ID", number: 1 }]), /stable node ID/);
assert.throws(() => convertExternalRows("github_issues", [issue], { mapping: { unknown: "Description" } }), /Unsupported source field/);
assert.throws(() => convertExternalRows("github_issues", [issue], { mapping: { title: "external id" } }), /Duplicate mapped target/);
assert.throws(() => convertExternalRows("github_issues", [issue], { mapping: { title: "__proto__" } }), /Invalid target column/);
const mixed = convertExternalRows("github_issues", { items: [issue, { ...issue, pull_request: {} }] }, issueOptions);
assert.equal(mixed.rows.length, 1);
assert.match(mixed.warnings[0], /Skipped pull requests?/);
const invalidUrl = convertExternalRows("github_issues", [
  { ...issue, html_url: "ftp://example.com/issue" },
], issueOptions);
assert.equal(invalidUrl.rows[0].url, undefined);
assert.match(invalidUrl.warnings[0], /unsupported URL/);
const embeddedCredentials = convertExternalRows("github_issues", [{ ...issue, html_url: "https://user:example@github.com/issues/34" }]);
assert.equal(embeddedCredentials.rows[0].URL, undefined);
assert.equal(convertExternalRows("github_pull_requests", [{
  id: 992, number: 3, title: "Pull request", state: "open", headRefName: "feature", baseRefName: "main", isDraft: false,
}]).rows[0]["Head branch"], "feature");
const numericRelease = {
  id: 548, tag_name: "v2.0.0", name: "Release", prerelease: true, draft: false, published_at: "2026-11-04T21:00:00Z",
};
assert.deepEqual(convertExternalRows("github_releases", { releases: [numericRelease] }).rows, [{
  "External ID": "github_releases:id:548", Tag: "v2.0.0", Title: "Release", Prerelease: true,
  Draft: false, Published: "2026-11-04T21:00:00Z",
}]);

const sheetOptions = {
  sourceId: "spreadsheet-1/sheet-2", keyField: "External ID",
  mapping: { "한글 제목": "title", "Count": "count", Active: "active", Memo: "memo" },
};
const values = [
  ["External ID", "한글 제목", "Count", "Active", "Memo"], ["ID 1", "프로젝트", 0, false, "첫 줄\n두 번째 줄, \"인용\""],
  ["ID 2", "=1+1", 3, true], [],
];
const sheets = convertExternalRows("google_sheets", { range: "작업!A1:E20", values }, sheetOptions);
assert.deepEqual(sheets.rows, [
  { "External ID": "google_sheets:spreadsheet-1%2Fsheet-2:ID%201", title: "프로젝트", count: 0, active: false, memo: "첫 줄\n두 번째 줄, \"인용\"" },
  { "External ID": "google_sheets:spreadsheet-1%2Fsheet-2:ID%202", title: "=1+1", count: 3, active: true },
]);
const sheetColumns = values[0].map((_, column) => values.map(row => row[column]));
assert.deepEqual(convertExternalRows("google_sheets", { values: sheetColumns, majorDimension: "COLUMNS" }, sheetOptions).rows, sheets.rows);
assert.deepEqual(convertExternalRows("google_sheets", { values }, { ...sheetOptions, mapping: undefined }).rows[1], {
  "External ID": "google_sheets:spreadsheet-1%2Fsheet-2:ID%202", "한글 제목": "=1+1", Count: 3, Active: true,
});
assert.throws(() => convertExternalRows("google_sheets", { values }, { keyField: "External ID" }), /sourceId/);
assert.throws(() => convertExternalRows("google_sheets", { values }, { sourceId: "id" }), /keyField/);
assert.throws(() => convertExternalRows("google_sheets", { values: [["A", "a"], ["1", "2"]] }, { sourceId: "id", keyField: "A" }), /Duplicate.*headers/);
assert.throws(() => convertExternalRows("google_sheets", { values: [values[0], values[1], values[1]] }, sheetOptions), /Duplicate external key/);
assert.throws(() => convertExternalRows("google_sheets", { values: [values[0], ["", "Missing"]] }, sheetOptions), /requires a nonblank/);
assert.throws(() => convertExternalRows("google_sheets", { values: [values[0], ["1", "x".repeat(32768)]] }, sheetOptions), /32 KiB/);
assert.throws(() => convertExternalRows("github_issues", [{ ...issue, body: "Z".repeat(2097152) }]), /2 MiB/);

const jira = {
  id: "100123", key: "TEAM-18", self: "https://example.atlassian.net/rest/api/3/issue/100123",
  fields: {
    summary: "승인 반영", status: { name: "Done" }, assignee: { displayName: "Coordinator" },
    duedate: "2026-12-15", created: "2026-12-12T03:10:06.288+0900",
    description: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "일정" },
      { type: "hardBreak" }, { type: "text", text: "12월" }] }] },
  },
};
const jiraRows = convertExternalRows("jira_issues", { issues: [jira], isLast: false });
assert.deepEqual(jiraRows.rows[0], {
  "External ID": "jira_issues:example.atlassian.net:100123", "Issue key": "TEAM-18", Title: "승인 반영",
  Status: "Done", URL: "https://example.atlassian.net/browse/TEAM-18", Assignee: "Coordinator",
  Created: "2026-12-12T03:10:06.288+09:00", Due: "2026-12-15", Description: "일정\n12월",
});
assert.match(jiraRows.warnings[0], /more pages/);
assert.equal(convertExternalRows("jira_issues", [jira, { ...jira, self: "https://other.atlassian.net/rest/api/3/issue/100123" }]).rows.length, 2);
assert.equal(convertExternalRows("jira_issues", [{
  ...jira, self: "https://api.atlassian.com/ex/jira/cloud-one/rest/api/3/issue/100123",
}]).rows[0]["External ID"], "jira_issues:cloud-one:100123");
assert.throws(() => convertExternalRows("jira_issues", [{ ...jira, self: undefined }]), /sourceId or Jira self URL/);

const notion = {
  object: "page", id: "12345678-abcd-ABCD-1234-abcdefABCDEF",
  properties: {
    "문서 이름": { type: "title", title: [{ plain_text: "제목 " }, { text: { content: "메모" } }] },
    Priority: { type: "select", select: { name: "중요" } },
    상태: { type: "status", status: { name: "검토" } },
    Value: { type: "number", number: 0 },
    Due: { type: "date", date: { start: "2026-12-08", end: "2026-12-12" } },
    Complete: { type: "checkbox", checkbox: false },
    Tags: { type: "multi_select", multi_select: [{ name: "회의" }] },
    Formula: { type: "formula", formula: { type: "number", number: 5 } },
    Files: { type: "files", files: [{ file: { url: "https://example.com/private" } }] },
  },
};
const notionRows = convertExternalRows("notion_database", { results: [notion], has_more: true });
assert.deepEqual(notionRows.rows[0], {
  "External ID": "notion_database:12345678abcdabcd1234abcdefabcdef", "문서 이름": "제목 메모",
  Priority: "중요", 상태: "검토", Value: 0, Due: "2026-12-08", Complete: false, Tags: ["회의"], Formula: 5,
});
assert.equal(notionRows.warnings.length, 3);
const relatedPage = (ids, hasMore = false) => ({
  ...notion, properties: {
    Name: { type: "title", title: ["Two", " ", "words"].map(content => ({ text: { content } })) },
    Links: { type: "relation", relation: ids.map(id => ({ id })), has_more: hasMore },
  },
});
const completeRelations = convertExternalRows("notion_database", [relatedPage(["one", "two"])]);
assert.equal(completeRelations.rows[0].Name, "Two words");
assert.deepEqual(completeRelations.rows[0].Links, ["one", "two"]);
assert.deepEqual(convertExternalRows("notion_database", [relatedPage([])]).rows[0].Links, []);
for (const page of [relatedPage(["one"], true), relatedPage(["one", null])]) {
  const partial = convertExternalRows("notion_database", [page]);
  assert.equal(Object.hasOwn(partial.rows[0], "Links"), false);
  assert.match(partial.warnings[0], /incomplete Notion relation 'Links'/);
  const titleOnly = convertExternalRows("notion_database", [page], { mapping: { Name: "title" } });
  assert.deepEqual(titleOnly.warnings, []);
}
assert.throws(() => convertExternalRows("notion_database", [notion, { ...notion, id: notion.id.replace(/-/g, "") }]), /Duplicate external key/);
assert.throws(() => convertExternalRows("notion_database", [{ ...notion, id: "No UUID" }]), /valid page UUID/);
assert.throws(() => convertExternalRows("unsupported", []), /Unsupported external row provider/);

const registered = new Map();
registerIntegrationTools({
  registerTool(name, definition, handler) { registered.set(name, { schema: z.object(definition.inputSchema), handler }); },
});
const externalImport = registered.get("prepare_external_import");
const callImport = async request => externalImport.handler(externalImport.schema.parse(request));
await assert.rejects(callImport({
  provider: "github_issues",
  payload: [issue],
  options: { mapping: { title: "Title", " title": "Other" } },
}), /Unsupported source field ' title'/);
assert.equal((await callImport({
  provider: "github_issues", payload: [issue], options: { mapping: { title: " Name " } },
})).structuredContent.rows[0].Name, issue.title);

const wideSheet = (count, prefix = "") => {
  const headers = ["K", ...Array.from({ length: 98 }, (_, index) => prefix + "Field " + index)];
  const records = Array.from({ length: count }, (_, index) => [String(index), ...Array(98).fill("x")]);
  return { provider: "google_sheets", payload: { values: [headers, ...records] }, options: { sourceId: "wide", keyField: "K" } };
};
const nearNodeLimit = prepareExternalImport(wideSheet(198));
assert.equal(nearNodeLimit.count, 198);
assert.equal(Object.keys(nearNodeLimit.rows[197]).length, 100);
assert.equal(nearNodeLimit.rows[197]["External ID"], "google_sheets:wide:197");
assert.throws(() => prepareExternalImport(wideSheet(199)), { code: "external_import_limit" });
assert.throws(() => prepareExternalImport(wideSheet(198, "h".repeat(120))), /2 MiB/);

const fixture = await createResponseFixture();
try {
  const columns = fixture.docs.get(databaseDocId).getMap("blocks").get(databaseBlockId).get("prop:columns");
  columns.push([{ id: "external", name: "External ID", type: "rich-text" }]);
  const prepared = prepareExternalImport({
    provider: "google_sheets",
    payload: { values },
    options: {
      ...sheetOptions, keyColumn: "external",
      mapping: { "한글 제목": "title", Count: "estimate", Memo: "notes" },
    },
  });
  assert.equal(prepared.nextTool, "upsert_database_rows");
  const args = { docId: databaseDocId, databaseBlockId, keyColumn: prepared.keyColumn, rows: prepared.rows };
  const preview = await fixture.call(prepared.nextTool, args);
  assert.equal(preview.created, 2);
  const save = await fixture.call(prepared.nextTool, { ...args, dryRun: false, expectedRevision: preview.revision });
  assert.equal(save.created, 2);
  const reopened = await fixture.call("read_database_cells", {
    docId: databaseDocId, databaseBlockId, rowBlockIds: save.rows.map(row => row.rowBlockId),
  });
  assert.equal(reopened.rows[0].title, "프로젝트");
  assert.equal(reopened.rows[0].cells.Notes.value, "첫 줄\n두 번째 줄, \"인용\"");
  assert.equal(reopened.rows[1].title, "=1+1");
  assert.equal((await fixture.call(prepared.nextTool, args)).unchanged, 2);

  const preparedClear = prepareExternalImport({
    provider: "google_sheets",
    payload: { values: [["External ID", "Memo"], ["ID 1", ""], ["ID 2"]] },
    options: { ...sheetOptions, keyColumn: "external", mapping: { Memo: "notes" } },
  });
  assert.equal(preparedClear.rows[0].notes, "");
  assert.equal(Object.hasOwn(preparedClear.rows[1], "notes"), false);
  const clearArgs = { ...args, rows: preparedClear.rows };
  const clearPreview = await fixture.call(preparedClear.nextTool, clearArgs);
  assert.deepEqual(clearPreview.rows.map(row => row.changedColumns), [["notes"], []]);
  await fixture.call(preparedClear.nextTool, { ...clearArgs, dryRun: false, expectedRevision: clearPreview.revision });
  const cleared = await fixture.call("read_database_cells", {
    docId: databaseDocId, databaseBlockId, rowBlockIds: [save.rows[0].rowBlockId],
  });
  assert.equal(cleared.rows[0].cells.Notes.value, null);

  // A partial selection must survive preparation, preview and the write
  // without replacing existing multi-select labels with a subset.
  async function syncLabels(title, labels, expectedChanges, expectedValues) {
    const result = prepareExternalImport({
      provider: "github_issues", payload: [{ ...issue, title, labels }],
      options: { keyColumn: "external", mapping: { title: "title", labels: "tags" } },
    });
    const sync = { ...args, rows: result.rows };
    const plan = await fixture.call(result.nextTool, sync);
    assert.deepEqual(plan.rows[0].changedColumns, expectedChanges);
    const saved = await fixture.call(result.nextTool, { ...sync, dryRun: false, expectedRevision: plan.revision });
    const after = await fixture.call("read_database_cells", {
      docId: databaseDocId, databaseBlockId, rowBlockIds: [saved.rows[0].rowBlockId],
    });
    assert.equal(after.rows[0].title, title);
    assert.deepEqual(after.rows[0].cells.Tags.value, expectedValues);
  }
  await syncLabels("First", ["open", "closed"], ["external", "title", "tags"], ["open", "closed"]);
  await syncLabels("Revised", { nodes: [{ name: "open" }], totalCount: 2 }, ["title"], ["open", "closed"]);
  await syncLabels("Revised", { edges: [], totalCount: 0 }, ["tags"], []);
} finally {
  await fixture.close();
}

console.log("PASS: offline external rows for GitHub, Sheets, Jira, and Notion");
