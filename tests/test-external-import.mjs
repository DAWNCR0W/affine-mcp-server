import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { prepareExternalImport } from "../dist/tools/integrations.js";

const source = {
  provider: "google_sheets",
  payload: { values: [["Issue", "Label", "Estimate"], ["X-1", "리뷰", 0], ["X-2", "검증", 3]] },
  options: { sourceId: "sheet-1/0", keyField: "Issue", mapping: { Label: "Title", Estimate: "Points" } },
};
const converted = prepareExternalImport(source);
assert.equal(converted.count, 2);
assert.equal(converted.kind, "rows");
assert.equal(converted.rows[0].Points, 0);
assert.equal(converted.rows[0].Title, "리뷰");
const ids = result => result.rows.map(row => row[result.keyColumn]);
const revised = structuredClone(source);
revised.payload.values[1][1] = "완료";
assert.deepEqual(ids(prepareExternalImport(revised)), ids(converted));
revised.options.sourceId = "sheet-2/0";
assert.notDeepEqual(ids(prepareExternalImport(revised)), ids(converted));
assert.throws(() => prepareExternalImport({ ...source, options: { linkedPages: { A: "doc" } } }));
assert.throws(() => prepareExternalImport({ ...source, payload: JSON.parse('{"__proto__":{}}') }));
let nested = {};
for (let i = 0; i < 40; i++) nested = { nested };
assert.throws(() => prepareExternalImport({ ...source, payload: nested }), { code: "external_import_limit" });
assert.throws(() => prepareExternalImport({ ...source, payload: { values: ["a".repeat(2 * 1024 * 1024)] } }),
  { code: "external_import_limit" });

const home = mkdtempSync(path.join(tmpdir(), "affine-import-"));
const transport = new StdioClientTransport({
  command: process.execPath, args: ["dist/index.js"], stderr: "pipe",
  env: { XDG_CONFIG_HOME: home, AFFINE_BASE_URL: "http://127.0.0.1:9", AFFINE_TOOL_PROFILE: "migration",
    AFFINE_ALLOWED_TOOLS: "prepare_external_import" },
});
const client = new Client({ name: "affine-import-fixture", version: "1" }, { capabilities: {} });
const run = input => client.callTool({ name: "prepare_external_import", arguments: input });
try {
  await client.connect(transport);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(tool => tool.name), ["prepare_external_import"]);
  assert.equal(tools[0].annotations.readOnlyHint, true);
  assert.equal(tools[0].inputSchema.properties.provider.enum.length, 10);
  assert.deepEqual((await run(source)).structuredContent, converted);
  const request = {
    provider: "obsidian", payload: { files: [{ path: "회의록.md", markdown: "## 오늘\n\n결정 사항" }] },
  };
  const docs = (await run(request)).structuredContent;
  assert.equal(docs.kind, "documents");
  assert.equal(docs.count, 1);
  assert.match(docs.documents[0].contentSha256, /^[a-f0-9]{64}$/);
  assert.match(docs.documents[0].markdown, /결정 사항/);
  assert.deepEqual((await run(request)).structuredContent, docs);
  const wrong = await run({ ...source, options: { ...source.options, keyField: "missing" } });
  assert.equal(wrong.isError, true);
  assert.equal(wrong.structuredContent.code, "invalid_external_import");
  assert.equal((await run({ ...request, options: { keyColumn: "id" } })).isError, true);
} finally {
  await client.close();
  rmSync(home, { recursive: true, force: true });
}
console.log("Offline provider conversion, deterministic keys, MCP schema and payload boundaries passed.");
