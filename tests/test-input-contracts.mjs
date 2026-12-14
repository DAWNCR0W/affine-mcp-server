#!/usr/bin/env node
import "./require-destructive-test-safety.mjs";

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { z } from "zod/v3";
import * as Y from "yjs";

import { registerBlobTools } from "../dist/tools/blobStorage.js";
import { registerCommentTools } from "../dist/tools/comments.js";
import {
  createDocContentWarnings,
  readTableColumnWidth,
  registerDocTools,
  totalTableColumnWidth,
  writeTableColumnWidth,
} from "../dist/tools/docs.js";
import { registerHistoryTools } from "../dist/tools/history.js";
import { registerIconTools } from "../dist/tools/icons.js";
import { registerNotificationTools } from "../dist/tools/notifications.js";
import { registerUserTools } from "../dist/tools/user.js";
import { registerUserCRUDTools } from "../dist/tools/userCRUD.js";
import { registerWorkspaceTools } from "../dist/tools/workspaces.js";
import {
  BoundedHistoryTake,
  BoundedOffset,
  BoundedPageSize,
  BoundedSearchLimit,
  BoundedTreeDepth,
  requireMatchingConfirmation,
} from "../dist/util/inputSchemas.js";
import { normalizeIconInput } from "../dist/util/explorerIcon.js";

class ToolRegistry {
  tools = new Map();

  registerTool(name, definition, handler) {
    this.tools.set(name, { definition, handler });
  }
}

function parseResult(result) {
  return result?.structuredContent ?? JSON.parse(result?.content?.[0]?.text || "null");
}

function expectSchemaRejects(schema, values) {
  for (const value of values) {
    assert.equal(schema.safeParse(value).success, false, `${JSON.stringify(value)} should be rejected`);
  }
}

expectSchemaRejects(BoundedPageSize, [0, -1, 1.5, 201]);
expectSchemaRejects(BoundedOffset, [-1, 1.5, 1_000_001]);
expectSchemaRejects(BoundedSearchLimit, [0, -1, 1.5, 201]);
expectSchemaRejects(BoundedTreeDepth, [-1, 1.5, 21]);
expectSchemaRejects(BoundedHistoryTake, [0, -1, 1.5, 201]);
for (const [schema, values] of [
  [BoundedPageSize, [1, 200]],
  [BoundedOffset, [0, 1_000_000]],
  [BoundedSearchLimit, [1, 200]],
  [BoundedTreeDepth, [0, 20]],
  [BoundedHistoryTake, [1, 200]],
]) {
  for (const value of values) assert.equal(schema.safeParse(value).success, true);
}

assert.doesNotThrow(() => requireMatchingConfirmation("delete_doc", "doc-1", "doc-1"));
assert.throws(
  () => requireMatchingConfirmation("delete_doc", "doc-1", "doc-2"),
  /must exactly match "doc-1"/,
);
assert.throws(
  () => requireMatchingConfirmation("delete_doc", "doc-1", undefined),
  /must exactly match "doc-1"/,
);

let requestCount = 0;
const gql = {
  endpoint: "http://127.0.0.1:1/graphql",
  headers: {},
  cookie: undefined,
  bearer: undefined,
  async request(query) {
    requestCount += 1;
    if (query.includes("deleteBlob")) return { deleteBlob: true };
    if (query.includes("releaseDeletedBlobs")) return { releaseDeletedBlobs: true };
    if (query.includes("deleteWorkspace")) return { deleteWorkspace: true };
    throw new Error("Unexpected query in input contract test");
  },
};
const registry = new ToolRegistry();
registerBlobTools(registry, gql);
registerCommentTools(registry, gql, {});
registerDocTools(registry, gql, {});
registerHistoryTools(registry, gql, {});
registerIconTools(registry, gql, {});
registerNotificationTools(registry, gql);
registerUserCRUDTools(registry, gql);
registerWorkspaceTools(registry, gql);

function toolSchema(name) {
  const fields = registry.tools.get(name)?.definition?.inputSchema;
  assert(fields, `${name} input schema is missing`);
  return z.object(fields);
}

const highlightedText = [
  { insert: "plain " },
  {
    insert: "colored",
    attributes: {
      color: "var(--affine-text-highlight-foreground-blue)",
      background: "var(--affine-text-highlight-yellow)",
      futureAttribute: { enabled: true },
    },
  },
];
for (const [name, required] of [
  ["append_block", { docId: "doc-1", type: "paragraph" }],
  ["update_block", { docId: "doc-1", blockId: "block-1" }],
  ["update_table_cell", { docId: "doc-1", blockId: "table-1", row: 0, column: 0 }],
]) {
  const schema = toolSchema(name);
  const parsed = schema.safeParse({ ...required, text: highlightedText });
  assert.equal(parsed.success, true, `${name} must accept formatting-preserving text deltas`);
  assert.deepEqual(parsed.data.text, highlightedText, `${name} must preserve arbitrary inline attributes`);
  for (const invalidText of [
    { insert: "not-an-array" },
    [{ insert: 42 }],
    [{ insert: "invalid attributes", attributes: [] }],
  ]) {
    assert.equal(
      schema.safeParse({ ...required, text: invalidText }).success,
      false,
      `${name} must reject malformed text deltas`,
    );
  }
}

const updateTableCellSchema = toolSchema("update_table_cell");
expectSchemaRejects(updateTableCellSchema, [
  { docId: "doc-1", blockId: "table-1", row: -1, column: 0, text: "x" },
  { docId: "doc-1", blockId: "table-1", row: 0, column: -1, text: "x" },
  { docId: "doc-1", blockId: "table-1", row: 1.5, column: 0, text: "x" },
  { docId: "doc-1", blockId: "table-1", row: 0, column: 1.5, text: "x" },
]);

const addTableRowsSchema = toolSchema("add_table_rows");
assert.equal(addTableRowsSchema.safeParse({ docId: "doc-1", blockId: "table-1" }).success, true);
assert.equal(addTableRowsSchema.safeParse({
  docId: "doc-1",
  blockId: "table-1",
  rows: [["plain", [{ insert: "rich", attributes: { italic: true } }]], ["", []]],
}).success, true);
assert.equal(addTableRowsSchema.safeParse({
  workspaceId: "workspace-1", docId: "doc-1", blockId: "table-1", rows: [["x"]], index: 1,
}).success, true);
expectSchemaRejects(addTableRowsSchema, [
  { docId: "doc-1", blockId: "table-1", rows: [] },
  { docId: "doc-1", blockId: "table-1", rows: ["x"] },
  { docId: "doc-1", blockId: "table-1", rows: [[42]] },
  { docId: "doc-1", blockId: "table-1", rows: [[[{ insert: 42 }]]] },
  { docId: "doc-1", blockId: "table-1", rows: [["x"]], index: 0 },
  { docId: "doc-1", blockId: "table-1", rows: [["x"]], index: -1 },
  { docId: "doc-1", blockId: "table-1", rows: [["x"]], index: 1.5 },
  { docId: "", blockId: "table-1", rows: [["x"]] },
  { docId: "doc-1", blockId: "", rows: [["x"]] },
]);

const updateTableColumnWidthsSchema = toolSchema("update_table_column_widths");
assert.equal(updateTableColumnWidthsSchema.safeParse({
  docId: "doc-1",
  blockId: "table-1",
  widths: [60, null, 800],
}).success, true);
expectSchemaRejects(updateTableColumnWidthsSchema, [
  { docId: "doc-1", blockId: "table-1", widths: [] },
  { docId: "doc-1", blockId: "table-1", widths: [59] },
  { docId: "doc-1", blockId: "table-1", widths: [4097] },
  { docId: "doc-1", blockId: "table-1", widths: [Number.POSITIVE_INFINITY] },
]);

const flatDoc = new Y.Doc();
const flatTable = flatDoc.getMap("flat-table");
const preservedCell = new Y.Text();
preservedCell.applyDelta([{ insert: "Keep", attributes: { bold: true } }]);
flatTable.set("prop:cells.row-1:column-1.text", preservedCell);
writeTableColumnWidth(flatTable, "column-1", 272);
assert.equal(flatTable.get("prop:columns.column-1.width"), 272);
assert.equal(readTableColumnWidth(flatTable, "column-1"), 272);
assert.deepEqual(preservedCell.toDelta(), [{ insert: "Keep", attributes: { bold: true } }]);
writeTableColumnWidth(flatTable, "column-1", null);
assert.equal(flatTable.has("prop:columns.column-1.width"), false);
assert.equal(readTableColumnWidth(flatTable, "column-1"), null);

const nestedDoc = new Y.Doc();
const nestedTable = nestedDoc.getMap("nested-table");
const nestedColumns = new Y.Map();
const nestedColumn = new Y.Map();
nestedColumn.set("columnId", "column-1");
nestedColumns.set("column-1", nestedColumn);
nestedTable.set("prop:columns", nestedColumns);
writeTableColumnWidth(nestedTable, "column-1", 528);
assert.equal(readTableColumnWidth(nestedTable, "column-1"), 528);
writeTableColumnWidth(nestedTable, "column-1", null);
assert.equal(nestedColumn.has("width"), false);

const objectDoc = new Y.Doc();
const objectTable = objectDoc.getMap("object-table");
objectTable.set("prop:columns", {
  "column-1": { columnId: "column-1", order: "a0", width: 196, custom: "preserved" },
  "column-2": { columnId: "column-2", order: "a1", width: 420 },
});
assert.equal(readTableColumnWidth(objectTable, "column-1"), 196);
writeTableColumnWidth(objectTable, "column-1", 320);
assert.deepEqual(objectTable.get("prop:columns"), {
  "column-1": { columnId: "column-1", order: "a0", width: 320, custom: "preserved" },
  "column-2": { columnId: "column-2", order: "a1", width: 420 },
});
assert.equal(objectTable.has("prop:columns.column-1.width"), false);
writeTableColumnWidth(objectTable, "column-1", null);
assert.deepEqual(objectTable.get("prop:columns"), {
  "column-1": { columnId: "column-1", order: "a0", custom: "preserved" },
  "column-2": { columnId: "column-2", order: "a1", width: 420 },
});
assert.equal(readTableColumnWidth(objectTable, "column-1"), null);
assert.equal(totalTableColumnWidth([272, 528]), 800);
assert.equal(totalTableColumnWidth([272, null]), null);

for (const doc of [flatDoc, nestedDoc, objectDoc]) doc.destroy();

const appendBlockSchema = toolSchema("append_block");
const tableCell = { docId: "doc-1", type: "table", rows: 1, columns: 2 };
const tableData = [["left", "right"]];
const tableCellDeltas = [[[{ insert: "left" }], [{ insert: "right", attributes: { bold: true } }]]];
const parsedTable = appendBlockSchema.safeParse({ ...tableCell, tableData, tableCellDeltas });
assert.equal(parsedTable.success, true, "append_block must accept table cell contents");
assert.deepEqual(parsedTable.data.tableData, tableData, "append_block must preserve tableData");
assert.deepEqual(
  parsedTable.data.tableCellDeltas,
  tableCellDeltas,
  "append_block must preserve per-cell rich-text deltas",
);
for (const invalidTable of [
  { tableData: "not-an-array" },
  { tableData: ["not-a-row"] },
  { tableData: [[42]] },
  { tableCellDeltas: [[[{ insert: 42 }]]] },
  { tableCellDeltas: [[[{ insert: "bad attributes", attributes: [] }]]] },
]) {
  assert.equal(
    appendBlockSchema.safeParse({ ...tableCell, ...invalidTable }).success,
    false,
    `append_block must reject ${JSON.stringify(invalidTable)}`,
  );
}

const appendBlock = registry.tools.get("append_block").handler;
for (const [invalidCells, expected] of [
  [{ rows: 2, columns: 2, tableCellDeltas: [[[{ insert: "only-one-row" }], []]] }, /tableCellDeltas row count must match table rows/],
  [{ rows: 1, columns: 2, tableCellDeltas: [[[{ insert: "only-one-column" }]]] }, /tableCellDeltas column count must match table columns/],
]) {
  await assert.rejects(
    appendBlock({ docId: "doc-1", type: "table", ...invalidCells }),
    expected,
    "append_block must reject tableCellDeltas that do not match the table shape",
  );
}
await assert.rejects(
  appendBlock({ docId: "doc-1", type: "paragraph", tableCellDeltas: [[[{ insert: "x" }]]] }),
  /The 'tableCellDeltas' field can only be used with type='table'/,
  "append_block must reject tableCellDeltas on a non-table block",
);
assert.equal(requestCount, 0, "invalid table cell input must not reach AFFiNE");

const codePreview = appendBlockSchema.safeParse({ docId: "doc-1", type: "code", language: "html", preview: true });
assert.equal(codePreview.success, true, "append_block must accept a code preview state");
assert.equal(codePreview.data.preview, true, "append_block must preserve the code preview state");
assert.equal(
  appendBlockSchema.safeParse({ docId: "doc-1", type: "code", preview: "true" }).success,
  false,
  "append_block must reject a non-boolean preview",
);
await assert.rejects(
  appendBlock({ docId: "doc-1", type: "paragraph", preview: true }),
  /The 'preview' field can only be used with type='code'/,
  "append_block must reject preview on a non-code block",
);
const updateBlockSchema = toolSchema("update_block");
const codeUpdate = updateBlockSchema.safeParse({ docId: "doc-1", blockId: "block-1", language: "html", preview: false });
assert.equal(codeUpdate.success, true, "update_block must accept code language and preview");
assert.equal(codeUpdate.data.language, "html");
assert.equal(codeUpdate.data.preview, false);
assert.equal(
  updateBlockSchema.safeParse({ docId: "doc-1", blockId: "block-1", preview: 1 }).success,
  false,
  "update_block must reject a non-boolean preview",
);
const updateBlock = registry.tools.get("update_block").handler;
await assert.rejects(
  updateBlock({ workspaceId: "w", docId: "doc-1", blockId: "block-1", language: "x".repeat(65) }),
  /Code language is too long/,
  "update_block must reject an overlong code language",
);
assert.equal(requestCount, 0, "invalid code block input must not reach AFFiNE");

assert.equal(toolSchema("list_docs").safeParse({ workspaceId: "w", first: 201 }).success, false);
assert.equal(toolSchema("search_docs").safeParse({ query: "x", limit: -1 }).success, false);
assert.equal(toolSchema("list_workspace_tree").safeParse({ depth: 21 }).success, false);

const createDocDefinition = registry.tools.get("create_doc")?.definition;
assert.match(createDocDefinition?.description ?? "", /plain-text content stored as one paragraph/);
assert.match(createDocDefinition?.inputSchema?.content?.description ?? "", /structured Markdown/);
assert.deepEqual(createDocContentWarnings("A plain paragraph."), []);
assert.deepEqual(createDocContentWarnings("## Heading\n\n- List item"), [
  "create_doc stores content as one plain paragraph; structured Markdown was detected. Use create_doc_from_markdown to preserve headings, lists, links, and code blocks.",
]);
for (const content of [
  "| Name | Status |\n| --- | --- |\n| Task | Done |",
  "Name | Status\n:--- | ---:\nTask | Done",
  "| Name |\r\n| :---: |",
  "| Name | Status |\n:--- | ---:",
  "| Name | Status |\r| --- | --- |",
  String.raw`| A \| B | C |` + "\n| --- | --- |",
  "Read [the guide](https://example.com).",
  "Read [link [foo]](/uri).",
  "Read [outer [middle [inner]]](/uri).",
  "Read [label\\]](url).",
  "\\".repeat(2) + "[label](url)",
  "[label](url\\))",
  "![diagram](https://example.com/image.png)",
  "First line.\r\n## Heading",
  "> A quote",
  "```ts\nconst value = 1;\n```",
]) {
  assert.equal(createDocContentWarnings(content).length, 1, `${content} should warn about Markdown`);
}
for (const content of [
  undefined,
  "",
  "A | B\nordinary text",
  "| A | B |\n| --- |",
  "| A | B |\n| --- || --- |",
  "A | B\n\n--- | ---",
  "    | A | B |\n    | --- | --- |",
  "\t| A | B |\n\t| --- | --- |",
  String.raw`A \| B` + "\n--- | ---",
  "[unclosed label",
  "[label](unclosed",
  "[label]()",
  "[label\n](url)",
  "[outer [inner]](unclosed",
  "[outer [inner]\n](url)",
  "\\" + "[label](url)",
  "\\".repeat(3) + "[label](url)",
  "[label\\](url)",
  "[label](url\\)",
]) {
  assert.deepEqual(createDocContentWarnings(content), [], "literal or incomplete inline-link syntax should not warn");
}

// Run adversarial inputs in a killable child so a synchronous regression cannot
// hang the fast suite. The former regex took quadratic time on both forms.
const markdownDetectionRegression = spawnSync(process.execPath, [
  "--input-type=module",
  "-e",
  `import assert from "node:assert/strict";
   import { createDocContentWarnings } from ${JSON.stringify(new URL("../dist/tools/docs.js", import.meta.url).href)};
   for (const content of ["[".repeat(1048576), "[label](".repeat(131072), "A | B\\n|" + "-".repeat(1048576) + "x|", ("A | B\\n--- | invalid\\n").repeat(32768)]) {
     assert.deepEqual(createDocContentWarnings(content), []);
   }`,
], { encoding: "utf8", timeout: 5000 });
assert.ifError(markdownDetectionRegression.error);
assert.equal(
  markdownDetectionRegression.status,
  0,
  `Markdown warning detection must complete for long unmatched delimiters: ${markdownDetectionRegression.stderr}`,
);

const createDocFromMarkdownDefinition = registry.tools.get("create_doc_from_markdown")?.definition;
assert.match(createDocFromMarkdownDefinition?.description ?? "", /folderId/);
const createDocFromMarkdownSchema = toolSchema("create_doc_from_markdown");
const markdownWithFolder = createDocFromMarkdownSchema.safeParse({
  markdown: "## Heading",
  folderId: "folder-1",
});
assert.equal(markdownWithFolder.success, true, "create_doc_from_markdown must accept folderId");
assert.equal(markdownWithFolder.data.folderId, "folder-1");
assert.equal(toolSchema("list_comments").safeParse({ docId: "d", first: 1.5 }).success, false);
assert.equal(toolSchema("list_notifications").safeParse({ offset: -1 }).success, false);
assert.equal(toolSchema("list_histories").safeParse({ guid: "d", take: 0 }).success, false);

const emptyWorkspaceUpdate = parseResult(await registry.tools.get("update_workspace").handler({
  id: "workspace-1",
}));
assert.equal(emptyWorkspaceUpdate.code, "invalid_arguments");
assert.match(emptyWorkspaceUpdate.error, /requires at least one of: public, enableAi/);
assert.equal(requestCount, 0, "empty workspace update must not reach AFFiNE");

const emptyProfileUpdate = parseResult(await registry.tools.get("update_profile").handler({}));
assert.equal(emptyProfileUpdate.code, "invalid_arguments");
assert.match(emptyProfileUpdate.error, /requires at least one of: name, avatarUrl/);
assert.equal(requestCount, 0, "empty profile update must not reach AFFiNE");

const deleteDoc = registry.tools.get("delete_doc").handler;
await assert.rejects(
  deleteDoc({ workspaceId: "workspace-1", docId: "doc-1", confirmDocId: "doc-2" }),
  /must exactly match "doc-1"/,
);
assert.equal(requestCount, 0, "invalid document confirmation must not reach AFFiNE");

const deleteWorkspace = registry.tools.get("delete_workspace").handler;
const invalidWorkspace = parseResult(await deleteWorkspace({
  id: "workspace-1",
  confirmWorkspaceId: "workspace-2",
}));
assert.match(invalidWorkspace.error, /must exactly match "workspace-1"/);
assert.equal(requestCount, 0, "invalid workspace confirmation must not reach AFFiNE");

const deleteBlob = registry.tools.get("delete_blob").handler;
const invalidBlob = parseResult(await deleteBlob({
  workspaceId: "workspace-1",
  key: "blob-1",
  permanently: true,
  confirmKey: "blob-2",
}));
assert.match(invalidBlob.error, /must exactly match "blob-1"/);
assert.equal(requestCount, 0, "invalid blob confirmation must not reach AFFiNE");

const cleanupBlobs = registry.tools.get("cleanup_blobs").handler;
const invalidCleanup = parseResult(await cleanupBlobs({
  workspaceId: "workspace-1",
  confirmWorkspaceId: "workspace-2",
}));
assert.match(invalidCleanup.error, /must exactly match "workspace-1"/);
assert.equal(requestCount, 0, "invalid cleanup confirmation must not reach AFFiNE");

assert.equal(parseResult(await deleteWorkspace({
  id: "workspace-1",
  confirmWorkspaceId: "workspace-1",
})).success, true);
assert.equal(parseResult(await deleteBlob({
  workspaceId: "workspace-1",
  key: "blob-1",
  permanently: true,
  confirmKey: "blob-1",
})).success, true);
assert.equal(parseResult(await cleanupBlobs({
  workspaceId: "workspace-1",
  confirmWorkspaceId: "workspace-1",
})).success, true);
assert.equal(requestCount, 3, "valid confirmations should reach AFFiNE exactly once each");

// Named icons must keep `color` through the input schema and be written with
// AFFiNE's `affine-icon` discriminator (its renderer ignores `icon`).
for (const toolName of ["update_doc_icon", "update_folder_icon"]) {
  const iconField = registry.tools.get(toolName)?.definition?.inputSchema?.icon;
  assert.ok(iconField, `${toolName} must declare an icon input`);
  assert.deepEqual(
    iconField.parse({ type: "affine-icon", name: "FlagPanel", color: "#EB4C42" }),
    { type: "affine-icon", name: "FlagPanel", color: "#EB4C42" },
    `${toolName} must keep icon color`,
  );
  assert.equal(iconField.safeParse({ type: "blob", blob: {} }).success, false);
}
assert.deepEqual(
  normalizeIconInput({ type: "icon", name: " FlagPanel ", color: " #EB4C42 " }),
  { type: "affine-icon", name: "FlagPanel", color: "#EB4C42" },
);
assert.deepEqual(normalizeIconInput({ type: "affine-icon", name: "FlagPanel" }), { type: "affine-icon", name: "FlagPanel" });
assert.deepEqual(normalizeIconInput({ type: "affine-icon", name: "FlagPanel", color: "  " }), { type: "affine-icon", name: "FlagPanel" });
assert.deepEqual(normalizeIconInput("🧪"), { type: "emoji", unicode: "🧪" });
assert.equal(normalizeIconInput(null), null);
assert.throws(() => normalizeIconInput({ type: "affine-icon", name: "  " }), /non-empty `name`/);

console.log("Input contract tests passed");

{
  const comments = new ToolRegistry();
  registerCommentTools(comments, {
    async request(query, variables) {
      assert.equal(query.match(/content @include\(if: \$includeContent\)/g)?.length, 2);
      assert.equal(variables.workspaceId, "workspace-1");
      assert.equal(variables.docId, "doc-1");
      assert.equal(variables.after, "previous-comment");
      const content = variables.includeContent ? { content: { snapshot: "thread-content" } } : {};
      return { workspace: { comments: {
        totalCount: 2,
        pageInfo: { hasNextPage: true, endCursor: "comment-cursor" },
        edges: [{
          cursor: "comment-cursor",
          node: { id: "comment-1", resolved: false, ...content, replies: [{ id: "reply-1", ...content }] },
        }],
      } } };
    },
  }, { workspaceId: "workspace-1" });
  const list = comments.tools.get("list_comments").handler;
  const input = { docId: "doc-1", after: "previous-comment" };
  const full = parseResult(await list(input));
  assert.deepEqual(full.edges[0].node.content, { snapshot: "thread-content" });
  assert.deepEqual(full.edges[0].node.replies[0].content, { snapshot: "thread-content" });
  const compact = parseResult(await list({ ...input, includeContent: false }));
  assert.deepEqual(compact, {
    totalCount: 2,
    pageInfo: { hasNextPage: true, endCursor: "comment-cursor" },
    edges: [{
      cursor: "comment-cursor",
      node: { id: "comment-1", resolved: false, replies: [{ id: "reply-1" }] },
    }],
  });
}

// The supported AFFiNE comment resolvers paginate by cursor and ignore a raw offset.
{
  const comments = new ToolRegistry();
  const requests = [];
  let cursorOverride;
  registerCommentTools(comments, {
    async request(query, variables, signal) {
      requests.push({ query, signal, ...variables });
      const start = variables.after ? Number(variables.after.slice(8)) : 0;
      const end = Math.min(start + Math.min(variables.first, 100), 260);
      const edges = Array.from({ length: end - start }, (_, index) => ({
        cursor: "",
        node: { id: `comment-${start + index + 1}` },
      }));
      return { workspace: { comments: {
        totalCount: 260,
        pageInfo: { hasNextPage: edges.length > 0, endCursor: cursorOverride === undefined ? `comment-${end}` : cursorOverride },
        edges,
      } } };
    },
  }, { workspaceId: "workspace-1" });
  const list = comments.tools.get("list_comments").handler;
  const page = parseResult(await list({ docId: "doc-1", offset: 202, first: 2, includeContent: false }));
  assert.deepEqual(page.edges.map(({ node }) => node.id), ["comment-203", "comment-204"]);
  assert.equal(page.totalCount, 260);
  assert.deepEqual(page.pageInfo, { hasNextPage: true, endCursor: "comment-204" });
  assert.deepEqual(requests.map(({ first, after }) => [first, after]), [
    [200, undefined], [102, "comment-100"], [2, "comment-200"], [2, "comment-202"],
  ]);
  assert.ok(requests.slice(0, -1).every(({ query }) => !/\bcontent\b/.test(query)), "offset skipping does not fetch comment bodies");
  assert.ok(requests.slice(0, -1).every(({ signal }) => signal instanceof AbortSignal), "offset skipping uses a shared deadline");
  assert.equal(requests[0].signal, requests[1].signal);
  assert.equal(requests[0].signal, requests.at(-1).signal, "the final comment page shares the offset deadline");
  assert.equal(requests.at(-1).includeContent, false);

  requests.length = 0;
  const end = parseResult(await list({ docId: "doc-1", offset: 300, first: 2 }));
  assert.deepEqual(end, { totalCount: 260, pageInfo: { hasNextPage: false, endCursor: null }, edges: [] });
  assert.equal(requests.length, 1, "an offset at or beyond the server total stops navigation");

  requests.length = 0;
  cursorOverride = "comment-100";
  await assert.rejects(list({ docId: "doc-1", offset: 150, first: 2 }), /did not advance/i);
  assert.equal(requests.length, 2, "a repeating cursor cannot create an endless walk");

  requests.length = 0;
  cursorOverride = null;
  await assert.rejects(list({ docId: "doc-1", offset: 1, first: 2 }), /did not advance/i);
  assert.equal(requests.length, 1, "a missing cursor cannot silently repeat the first page");

  requests.length = 0;
  cursorOverride = undefined;
  const cursorPage = parseResult(await list({ docId: "doc-1", offset: 200, after: "comment-1", first: 2 }));
  assert.deepEqual(cursorPage.edges.map(({ node }) => node.id), ["comment-2", "comment-3"]);
  assert.deepEqual(requests.map(({ first, after }) => [first, after]), [[2, "comment-1"]]);
}

// Comment API acknowledgements alone do not establish renderable editor content.
{
  const calls = [];
  const comments = new ToolRegistry();
  registerCommentTools(comments, {
    async request(query, variables) {
      calls.push(variables.input);
      return query.includes("CreateComment")
        ? { createComment: { id: "comment-1", content: variables.input.content } }
        : { updateComment: true };
    },
  }, { workspaceId: "workspace-1" });
  const create = comments.tools.get("create_comment").handler;
  const update = comments.tools.get("update_comment").handler;
  await create({ docId: "doc-1", content: "Hello\nworld" });
  const content = calls[0].content;
  assert.equal(content.snapshot.type, "page");
  const paragraph = content.snapshot.blocks.children[0].children[0];
  assert.equal(paragraph.flavour, "affine:paragraph");
  assert.deepEqual(paragraph.props.text, {
    "$blocksuite:internal:text$": true, delta: [{ insert: "Hello\nworld" }],
  });
  assert.equal(content.text, undefined);
  await update({ id: "comment-1", content: { text: "Updated", preview: "target", attachments: [] } });
  assert.equal(calls[1].content.preview, "target");
  assert.deepEqual(calls[1].content.attachments, []);
  assert.equal(calls[1].content.snapshot.blocks.children[0].children[0].props.text.delta[0].insert, "Updated");
  const rich = { ...content, attachments: [{ id: "attachment-1" }], mode: "page" };
  paragraph.props.text.delta[0].attributes = { bold: true };
  await create({ docId: "doc-1", content: rich });
  assert.deepEqual(calls[2].content, rich, "native snapshot attributes and metadata must survive unchanged");
  const nonPageRoot = { snapshot: {
    ...content.snapshot, blocks: { ...content.snapshot.blocks, flavour: "affine:paragraph" },
  } };
  for (const invalid of [[], {}, { text: 1 }, { snapshot: {} }, { snapshot: { ...content.snapshot, blocks: {} } }, nonPageRoot]) {
    await assert.rejects(create({ docId: "doc-1", content: invalid }));
    const result = await update({ id: "comment-1", content: invalid });
    assert.equal(result.isError, true);
  }
  assert.equal(calls.length, 3, "malformed content must never reach a GraphQL mutation");
}

// A successful HTTP/GraphQL response still needs to acknowledge the tool's result.
{
  const registry = new ToolRegistry();
  let response;
  const gql = { endpoint: "http://127.0.0.1:1/graphql", async request() { return response; } };
  registerWorkspaceTools(registry, gql);
  registerCommentTools(registry, gql, { workspaceId: "workspace-1" });
  registerHistoryTools(registry, gql, { workspaceId: "workspace-1" });
  registerUserTools(registry, gql);
  registerUserCRUDTools(registry, gql);
  const call = (name, args) => registry.tools.get(name).handler(args);

  for (response of [{}, { workspaces: null }, { workspaces: [{}] }]) {
    assert.equal((await call("list_workspaces", { includeProfile: false })).isError, true);
  }
  response = { workspaces: [] };
  assert.deepEqual(parseResult(await call("list_workspaces", { includeProfile: false })), { items: [] });
  response = { workspace: null };
  assert.equal((await call("get_workspace", { id: "workspace-1", includeProfile: false })).isError, true);
  for (const updateWorkspace of [{}, [], { id: "different", public: true }, { id: "workspace-1", public: false }]) {
    response = { updateWorkspace };
    const result = await call("update_workspace", { id: "workspace-1", public: true });
    assert.equal(result.isError, true);
    assert.equal(parseResult(result).code, "workspace_update_failed");
  }
  response = { updateWorkspace: { id: "workspace-1", public: false, enableAi: false } };
  assert.equal(parseResult(await call("update_workspace", { id: "workspace-1", public: false })).status, "updated");
  response = { createComment: { id: " " } };
  await assert.rejects(call("create_comment", { docId: "doc-1", content: "fixture" }), { code: "comment_create_failed" });
  response = { workspace: { comments: null, histories: null } };
  await assert.rejects(call("list_comments", { docId: "doc-1" }), { code: "comment_pagination_failed" });
  await assert.rejects(call("list_histories", { guid: "doc-1" }), { code: "history_list_failed" });
  response = { workspace: { comments: { totalCount: 10, pageInfo: { hasNextPage: true, endCursor: "skip" }, edges: [] } } };
  await assert.rejects(call("list_comments", { docId: "doc-1", offset: 5 }), { code: "comment_pagination_failed" });
  await assert.rejects(call("list_comments", { docId: "doc-1", first: 1 }), { code: "comment_pagination_failed" });
  response.workspace.comments.edges = [{ node: { id: "first" } }, { node: { id: "second" } }];
  await assert.rejects(call("list_comments", { docId: "doc-1", first: 1 }), { code: "comment_pagination_failed" });
  response = { workspace: { histories: [] } };
  assert.deepEqual(parseResult(await call("list_histories", { guid: "doc-1" })), { items: [] });
  const history = { id: "history-1", workspaceId: "workspace-1", timestamp: "2026-12-01T00:00:00.000Z" };
  for (const invalid of [{ ...history, workspaceId: "other" }, { ...history, timestamp: "not-a-date" }, { ...history, id: "" }]) {
    response.workspace.histories = [invalid];
    await assert.rejects(call("list_histories", { guid: "doc-1" }), { code: "history_list_failed" });
  }
  response.workspace.histories = [history];
  assert.deepEqual(parseResult(await call("list_histories", { guid: "doc-1", take: 1 })), { items: [history] });
  response = { currentUser: {} };
  await assert.rejects(call("current_user", {}), { code: "invalid_response" });
  response = { currentUser: null };
  await assert.rejects(call("current_user", {}), { code: "auth_required" });
  response = { updateProfile: { id: " " }, updateSettings: "true" };
  assert.equal((await call("update_profile", { name: "fixture" })).isError, true);
  assert.equal((await call("update_settings", { settings: { receiveCommentEmail: false } })).isError, true);
  response.updateProfile = { id: "actor", name: "unchanged", avatarUrl: null };
  assert.equal((await call("update_profile", { name: "fixture" })).isError, true);
  assert.equal((await call("update_profile", { avatarUrl: "https://example.invalid/avatar.png" })).isError, true);
  assert.equal(parseResult(await call("update_profile", { avatarUrl: "" })).id, "actor");
  response.updateProfile.name = "fixture";
  assert.equal(parseResult(await call("update_profile", { name: "fixture" })).name, "fixture");
}
