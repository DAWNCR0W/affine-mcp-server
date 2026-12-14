import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createAccessPolicy } from "../src/accessPolicy.ts";
import { assertDestructiveTestTarget } from "./live-test-safety.mjs";

assertDestructiveTestTarget({ target: "http://127.0.0.1", env: {} });

function rejected(policy, toolName, args) {
  assert.throws(
    () => policy.assertAllowed(toolName, args),
    { code: "access_denied", message: "This operation is outside the configured AFFiNE access policy." },
    toolName,
  );
}

const noPolicy = createAccessPolicy({}, "alpha");
assert.equal(noPolicy.isVisible("future_tool"), true, "an unscoped deployment keeps the normal tool filters");
noPolicy.assertAllowed("read_doc", { workspaceId: "beta", docId: "draft" });

for (const name of ["AFFINE_ALLOWED_WORKSPACES", "AFFINE_ALLOWED_DOCUMENTS", "AFFINE_ALLOWED_TOOLS"]) {
  for (const config of ["", " ", ",", "alpha,", "alpha,,beta"]) {
    assert.throws(() => createAccessPolicy({ [name]: config }, "alpha"), new RegExp(name));
  }
}
for (const entry of ["../draft", "alpha/alpha", "alpha/db$docProperties", "alpha/x/y", "alpha/%61"]) {
  assert.throws(() => createAccessPolicy({ AFFINE_ALLOWED_DOCUMENTS: entry }, "alpha"), /AFFINE_ALLOWED_DOCUMENTS/);
}
assert.throws(() => createAccessPolicy({ AFFINE_ALLOWED_DOCUMENTS: "draft" }), /AFFINE_ALLOWED_DOCUMENTS/);
assert.throws(() => createAccessPolicy({
  AFFINE_ALLOWED_WORKSPACES: "alpha",
  AFFINE_ALLOWED_DOCUMENTS: "beta/draft",
}), /AFFINE_ALLOWED_DOCUMENTS/);
assert.throws(() => createAccessPolicy({ AFFINE_ALLOWED_TOOLS: "future_tool" }), /AFFINE_ALLOWED_TOOLS/);

const toolsOnly = createAccessPolicy({ AFFINE_ALLOWED_TOOLS: " read_doc , get_capabilities, read_doc " });
assert.equal(toolsOnly.isVisible("read_doc"), true);
assert.equal(toolsOnly.isVisible("delete_doc"), false);
assert.equal(toolsOnly.isVisible("future_tool"), false);
toolsOnly.assertAllowed("read_doc", { workspaceId: "beta", docId: "draft" });
rejected(toolsOnly, "delete_doc", { workspaceId: "alpha", docId: "draft" });

// Require a fail-closed tool decision every time the shipped tool manifest grows.
const { tools: manifest } = JSON.parse(readFileSync(new URL("../tool-manifest.json", import.meta.url), "utf8"));
assert.doesNotThrow(() => createAccessPolicy({ AFFINE_ALLOWED_TOOLS: manifest.join(",") }));

const workspace = createAccessPolicy({ AFFINE_ALLOWED_WORKSPACES: "alpha, beta" }, "alpha", "https://affine.example");
workspace.assertAllowed("read_doc", { docId: "draft" });
workspace.assertAllowed("read_doc", { workspaceId: "beta", docId: "draft" });
workspace.assertAllowed("get_workspace", { id: "beta" });
workspace.assertAllowed("update_workspace", { id: "alpha", public: false });
workspace.assertAllowed("search_workspace", { query: "needle" });
workspace.assertAllowed("audit_workspace", { workspaceId: "beta" });
workspace.assertAllowed("backup_workspace", { workspaceId: "beta", docIds: ["draft"] });
workspace.assertAllowed("semantic_search", { query: "needle", docIds: ["draft"] });
workspace.assertAllowed("restore_workspace_backup", { workspaceId: "beta", dryRun: true });
workspace.assertAllowed("restore_workspace_backup", {
  workspaceId: "beta", dryRun: false, confirmWorkspaceId: "beta",
});
rejected(workspace, "backup_workspace", { workspaceId: "beta" });
rejected(workspace, "backup_workspace", { workspaceId: "beta", docIds: ["beta"] });
rejected(workspace, "semantic_search", { query: "needle" });
rejected(workspace, "restore_workspace_backup", { workspaceId: "outside", dryRun: true });
rejected(workspace, "restore_workspace_backup", { workspaceId: "beta", dryRun: false });
rejected(workspace, "restore_workspace_backup", {
  workspaceId: "beta", dryRun: false, confirmWorkspaceId: "alpha",
});
workspace.assertAllowed("native_search", { workspaceId: "alpha", query: "needle" });
rejected(workspace, "read_doc", { workspaceId: "outside", docId: "draft" });
rejected(workspace, "read_doc", { workspaceId: "alpha ", docId: "draft" });
rejected(workspace, "list_histories", { guid: "db$outside$docProperties" });
rejected(workspace, "read_doc", { docId: "alpha" });
rejected(workspace, "update_workspace", { workspaceId: "alpha", id: "outside", public: false });
rejected(workspace, "native_read_document", { workspaceId: "beta", docId: "draft" });
rejected(workspace, "read_doc", null);
rejected(workspace, "append_block", {
  docId: "draft", type: "embed_iframe", url: "https://affine.example/workspace/outside/draft",
});
rejected(workspace, "append_block", {
  docId: "draft", type: "embed_iframe", url: "https://example.com",
  iframeUrl: "https://affine.example/workspace/outside/draft",
});
for (const name of [
  "create_workspace", "list_workspaces", "list_notifications", "sign_in", "update_comment",
  "get_operation_status",
  "resolve_comment", "delete_comment", "update_profile", "future_tool",
]) {
  assert.equal(workspace.isVisible(name), false, name);
  rejected(workspace, name, { workspaceId: "alpha", docId: "draft" });
}

// Archive titles and Markdown describe the source workspace. Only the actual
// restore destination and its confirmation authorize AFFiNE access.
const migration = createAccessPolicy({ AFFINE_ALLOWED_WORKSPACES: "alpha" }, "alpha");
const crossWorkspaceBackup = {
  sourceWorkspaceId: "beta",
  documents: [
    { sourceDocId: "start", markdown: "[Other](/workspace/beta/other)" },
    { sourceDocId: "other", markdown: "Included page." },
  ],
};
for (const dryRun of [undefined, true, false]) {
  const confirmation = dryRun === false ? { confirmWorkspaceId: "alpha" } : {};
  migration.assertAllowed("restore_workspace_backup", {
    bundle: crossWorkspaceBackup, dryRun, ...confirmation,
  });
  migration.assertAllowed("restore_workspace_backup", {
    workspaceId: "alpha", bundle: crossWorkspaceBackup, dryRun, ...confirmation,
  });
  rejected(migration, "restore_workspace_backup", {
    workspaceId: "beta", bundle: crossWorkspaceBackup, dryRun, confirmWorkspaceId: "beta",
  });
}
rejected(migration, "restore_workspace_backup", {
  workspaceId: "alpha", bundle: crossWorkspaceBackup, dryRun: false, confirmWorkspaceId: "beta",
});

const restricted = createAccessPolicy({
  AFFINE_ALLOWED_WORKSPACES: "alpha,beta",
  AFFINE_ALLOWED_DOCUMENTS: "alpha/draft,alpha/reference,beta/other",
}, "alpha", "https://affine.example/self-hosted");
for (const env of [
  { AFFINE_ALLOWED_WORKSPACES: "beta" },
  { AFFINE_ALLOWED_WORKSPACES: "alpha,beta", AFFINE_ALLOWED_DOCUMENTS: "beta/other" },
]) {
  const policy = createAccessPolicy(env, "alpha");
  for (const toolName of ["native_capabilities", "native_read_document", "native_search"]) {
    assert.equal(policy.isVisible(toolName), false, toolName);
    rejected(policy, toolName, { workspaceId: "beta", docId: "other", docIds: ["other"] });
  }
}
restricted.assertAllowed("read_doc", { docId: "draft" });
restricted.assertAllowed("find_blocks", { workspaceId: "beta", docId: "other", query: "needle" });
restricted.assertAllowed("get_capabilities", { view: "summary" });
restricted.assertAllowed("validate_workspace_backup", {
  bundle: { sourceWorkspaceId: "outside", documents: [{ docId: "outside-document" }] },
});
restricted.assertAllowed("prepare_external_import", { content: "supplied by the caller" });
restricted.assertAllowed("audit_workspace", { docIds: ["draft", "reference"] });
restricted.assertAllowed("semantic_search", { query: "needle", docIds: ["draft"] });
rejected(restricted, "audit_workspace", { maxDocuments: 3 });
rejected(restricted, "audit_workspace", { docIds: ["draft", "outside"] });
rejected(restricted, "semantic_search", { query: "needle", docIds: ["reference", "outside"] });
restricted.assertAllowed("native_read_document", { docId: "reference" });
restricted.assertAllowed("native_search", { query: "needle", docIds: ["draft", "reference"] });
rejected(restricted, "native_search", { query: "needle" });
rejected(restricted, "native_search", { query: "needle", docIds: [] });
rejected(restricted, "native_search", { query: "needle", docIds: ["draft", "outside"] });
restricted.assertAllowed("inspect_template_structure", { templateDocId: "reference" });
restricted.assertAllowed("list_histories", { guid: "reference" });
restricted.assertAllowed("search_workspace", { query: "needle", docIds: ["draft", "reference"] });
restricted.assertAllowed("search_workspace", { query: "needle", mode: "scan", docIds: ["draft"] });
rejected(restricted, "read_doc", { workspaceId: "alpha", docId: "alpha" });
rejected(restricted, "read_doc", { workspaceId: "beta", docId: "draft" });
rejected(restricted, "read_doc", { workspaceId: "alpha", docId: "other" });
rejected(restricted, "read_doc", {});
rejected(restricted, "inspect_template_structure", { docId: "draft", templateDocId: "outside" });
rejected(restricted, "list_histories", { docId: "draft", guid: "outside" });
for (const mode of ["auto", "local", "hybrid"]) {
  restricted.assertAllowed("search_workspace", { query: "needle", mode, docIds: ["draft"] });
  rejected(restricted, "search_workspace", { query: "needle", mode, cursor: "opaque" });
  rejected(restricted, "search_workspace", { query: "needle", mode, docIds: ["draft", "outside"] });
}
rejected(restricted, "search_workspace", { query: "needle" });
rejected(restricted, "search_workspace", { query: "needle", docIds: [] });
rejected(restricted, "search_workspace", { query: "needle", mode: "indexed", docIds: ["draft"] });
rejected(restricted, "search_workspace", { query: "needle", mode: "scan", docIds: ["draft", "outside"] });
rejected(restricted, "native_read_document", { workspaceId: "beta", docId: "other" });

for (const name of [
  "add_tag_to_doc", "backup_workspace", "create_comment", "create_doc", "create_workspace_blueprint", "find_doc_by_title",
  "get_blob", "get_collection", "get_orphan_docs", "get_workspace", "instantiate_template_native",
  "list_children", "list_doc_properties", "list_docs", "list_docs_by_tag", "list_organize_nodes",
  "list_tags", "list_workspace_tree", "move_doc", "native_capabilities",
  "publish_doc", "read_all_notifications", "restore_workspace_backup", "search_docs", "upload_blob",
]) {
  assert.equal(restricted.isVisible(name), false, name);
  rejected(restricted, name, { workspaceId: "alpha", docId: "draft" });
}

for (const tool of [
  "preview_doc_changes", "patch_doc_markdown", "replace_section", "verify_doc_changes",
  "upsert_database_rows", "import_database_csv", "export_database_csv", "mermaid_to_canvas",
  "auto_layout_canvas", "create_doc_snapshot", "revert_doc_snapshot",
]) {
  restricted.assertAllowed(tool, { docId: "draft" });
  rejected(restricted, tool, { docId: "outside" });
}
rejected(restricted, "revert_doc_snapshot", {
  docId: "draft", confirmDocId: "outside", snapshotId: "opaque-local-id", dryRun: false,
});
restricted.assertAllowed("append_block", {
  docId: "draft", type: "embed_linked_doc", pageId: "reference", placement: { parentId: "local-block-id" },
});
restricted.assertAllowed("update_database_rows", {
  docId: "draft", rows: [{ rowBlockId: "local-row-id", linkedDocId: "reference", cells: { docId: "Ticket 42" } }],
});
rejected(restricted, "add_database_rows", { docId: "draft", rows: [{ linkedDocId: "outside" }] });
rejected(restricted, "compose_database_from_intent", { docId: "draft", seedRows: [{ linkedDocId: "outside" }] });
rejected(restricted, "append_block", { docId: "draft", type: "embed_synced_doc", pageId: "outside" });
rejected(restricted, "append_block", { docId: "draft", placement: { parentDocId: "outside" } });
const linkedText = id => [{ insert: " ", attributes: { reference: { type: "LinkedPage", pageId: id } } }];
restricted.assertAllowed("update_blocks", { docId: "draft", updates: [{ text: linkedText("reference") }] });
rejected(restricted, "update_blocks", { docId: "draft", updates: [{ text: linkedText("outside") }] });
const outsideMarkdown = "[Not allowed](LinkedPage:outside)";
for (const tool of ["preview_doc_changes", "patch_doc_markdown", "replace_section"]) {
  rejected(restricted, tool, { docId: "draft", edits: [{ blockId: "local-block", markdown: outsideMarkdown }] });
  rejected(restricted, tool, { docId: "draft", section: { headingBlockId: "local-heading", markdown: outsideMarkdown } });
  rejected(restricted, tool, { docId: "draft", headingBlockId: "local-heading", markdown: outsideMarkdown });
}
rejected(restricted, "update_database_row", { docId: "draft", cells: { Notes: linkedText("outside") } });
restricted.assertAllowed("upsert_database_rows", { docId: "draft", rows: [{ docId: "Ticket 42" }] });
rejected(restricted, "upsert_database_rows", { docId: "draft", rows: [{ Link: "affine://doc/outside" }] });
restricted.assertAllowed("import_database_csv", { docId: "draft", csv: "id,link\n1,affine://doc/reference" });
rejected(restricted, "import_database_csv", { docId: "draft", csv: 'id,link\n1,"affine://doc/outside"' });
restricted.assertAllowed("append_markdown", { docId: "draft", markdown: "[Reference][ref]\n\n[ref]: LinkedPage:reference" });
rejected(restricted, "append_markdown", { docId: "draft", markdown: "[Reference][ref]\n\n[ref]: LinkedPage:outside" });
rejected(restricted, "replace_doc_with_markdown", { docId: "draft", markdown: "[Reference](affine://doc/%6Futside)" });
rejected(restricted, "append_block", { docId: "draft", type: "bookmark", url: "AFFINE://DOC./outside" });
rejected(restricted, "append_block", { docId: "draft", type: "bookmark", url: "https://affine.example/workspace/beta/other" });
rejected(restricted, "append_block", { docId: "draft", type: "embed_html", html: "<p>Opaque HTML</p>" });
rejected(restricted, "append_block", { docId: "draft", type: "image", sourceId: "unverified-blob" });
restricted.assertAllowed("append_block", { docId: "draft", type: "bookmark", url: "https://example.com/docs/guide" });
rejected(restricted, "append_block", { docId: "draft", type: "bookmark", url: "https://AFFINE.example.:443/workspace/beta/other" });
const dotted = createAccessPolicy({ AFFINE_ALLOWED_WORKSPACES: "alpha" }, "alpha", "https://affine.example./");
rejected(dotted, "append_block", { docId: "draft", type: "bookmark", url: "https://affine.example/workspace/beta/other" });
restricted.assertAllowed("append_block", { docId: "draft", type: "bookmark", url: "https://affine.example.:8443/workspace/beta/other" });
restricted.assertAllowed("append_block", { docId: "draft", type: "bookmark", url: "https://other.example/workspace/beta/other" });
restricted.assertAllowed("append_markdown", { docId: "draft", markdown: "[Other system](https://other.example/workspace/beta/other)" });
rejected(restricted, "append_block", { docId: "draft", type: "bookmark", url: "https://affine.example/self-hosted/workspace/beta/other" });
rejected(restricted, "append_markdown", { docId: "draft", markdown: "[Outside](/workspace/beta/other)" });

const implicit = createAccessPolicy({ AFFINE_ALLOWED_DOCUMENTS: "draft" }, "alpha");
implicit.assertAllowed("read_doc", { docId: "draft" });
rejected(implicit, "read_doc", { workspaceId: "beta", docId: "draft" });
const explicit = createAccessPolicy({
  AFFINE_ALLOWED_WORKSPACES: "alpha",
  AFFINE_ALLOWED_DOCUMENTS: "draft",
  AFFINE_ALLOWED_TOOLS: "read_doc",
});
explicit.assertAllowed("read_doc", { workspaceId: "alpha", docId: "draft" });
rejected(explicit, "read_doc", { docId: "draft" });
assert.equal(explicit.isVisible("append_block"), false);

// Exercise the production guard and public response across real MCP I/O. The
// synthetic AFFiNE server should see only the call whose coordinates are allowed.
const configDir = mkdtempSync(join(tmpdir(), "affine-access-policy-"));
const requests = [];
const upstream = createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk.toString();
  requests.push({ method: req.method, url: req.url, body });
  res.writeHead(200, { "Content-Type": "application/json" });
  const doc = requests.length === 1
    ? { id: "draft", workspaceId: "alpha", title: "Allowed draft" }
    : { id: "draft", workspaceId: "outside", title: "Unexpected document" };
  res.end(JSON.stringify({ data: { workspace: { doc } } }));
});
upstream.listen(0, "127.0.0.1");
await once(upstream, "listening");
const baseUrl = "http://127.0.0.1:" + upstream.address().port;
assertDestructiveTestTarget({ target: baseUrl, env: {} });
const client = new Client({ name: "access-policy-fixture", version: "1.0.0" });
const transport = new StdioClientTransport({
  command: process.execPath,
  args: ["--import", "tsx", "src/index.ts"],
  env: {
    XDG_CONFIG_HOME: configDir,
    MCP_TRANSPORT: "stdio",
    AFFINE_BASE_URL: baseUrl,
    AFFINE_WORKSPACE_ID: "alpha",
    AFFINE_COOKIE: "affine_session=local-fixture",
    AFFINE_ALLOWED_WORKSPACES: "alpha",
    AFFINE_ALLOWED_DOCUMENTS: "draft",
    AFFINE_ALLOWED_TOOLS: "get_capabilities,get_doc,list_docs",
  },
  stderr: "pipe",
});
try {
  await client.connect(transport);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(tool => tool.name).sort(), ["get_capabilities", "get_doc"]);
  const capabilities = await client.callTool({ name: "get_capabilities", arguments: { view: "summary" } });
  assert.equal(capabilities.structuredContent.server.enabledCount, 2);
  for (const args of [{ docId: "outside" }, { workspaceId: "outside", docId: "draft" }]) {
    const denied = await client.callTool({ name: "get_doc", arguments: args });
    assert.equal(denied.isError, true);
    assert.equal(denied.structuredContent.code, "access_denied");
  }
  assert.equal(requests.length, 0, "denied requests must not reach AFFiNE");
  const permitted = await client.callTool({ name: "get_doc", arguments: { docId: "draft" } });
  assert.equal(permitted.structuredContent.title, "Allowed draft");
  assert.equal(requests.length, 1);
  assert.deepEqual(JSON.parse(requests[0].body).variables, { workspaceId: "alpha", docId: "draft" });
  const mismatch = await client.callTool({ name: "get_doc", arguments: { docId: "draft" } });
  assert.equal(mismatch.isError, true);
  assert.equal(mismatch.structuredContent.code, "doc_metadata_unconfirmed");
  assert.ok(!JSON.stringify(mismatch).includes("Unexpected document"));
} finally {
  await transport.close();
  await new Promise((done, fail) => upstream.close(error => error ? fail(error) : done()));
  rmSync(configDir, { recursive: true, force: true });
}

console.log("PASS: AFFiNE tool, workspace and document access rules, alternate IDs, links, defaults and scoped search.");
