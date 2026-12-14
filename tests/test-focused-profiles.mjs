import assert from "node:assert/strict";
import { assertDestructiveTestTarget } from "./live-test-safety.mjs";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createEffectiveToolFilter, ALL_TOOLS, toolAnnotationsFor } from "../dist/toolSurface.js";

const clean = { authMode: "bearer", defaultWorkspaceId: "fixture" };
for (const [profile, min, max] of [
  ["essentials", 8, 18], ["knowledge", 9, 20], ["project", 12, 30],
  ["canvas", 12, 26], ["automation", 12, 32], ["migration", 10, 25],
]) {
  const filter = createEffectiveToolFilter({ ...clean, toolProfile: profile }, {});
  assert.ok(filter.enabledTools.length >= min && filter.enabledTools.length <= max, profile);
  for (const name of ["get_capabilities", "read_doc", "search_workspace"]) assert.ok(filter.isEnabled(name));
  assert.equal(filter.isEnabled("delete_workspace"), false);
  if (profile === "essentials") {
    assert.equal(filter.enabledTools.length, 15);
    assert.ok(filter.isEnabled("patch_doc_markdown"));
    assert.ok(filter.isEnabled("get_operation_status"));
  }
  if (profile === "knowledge") {
    assert.ok(filter.enabledTools.every(name => toolAnnotationsFor(name).readOnlyHint));
  }
}
assert.equal(createEffectiveToolFilter({ authMode: "oauth" }, {}).profile, "read_only");

const configHome = mkdtempSync(join(tmpdir(), "affine-mode-"));
const requests = [];
const upstream = createServer((req, res) => {
  requests.push(req.url);
  res.writeHead(403).end();
});
await new Promise(resolve => upstream.listen(0, "127.0.0.1", resolve));
const baseUrl = "http://127.0.0.1:" + upstream.address().port;
assertDestructiveTestTarget({ target: baseUrl, env: {} });
const token = "aff_mcp_v1.fake.only_test";
const configDir = join(configHome, "affine-mcp");
mkdirSync(configDir);
writeFileSync(join(configDir, "config"), [
  "AFFINE_BASE_URL=" + baseUrl, "AFFINE_WORKSPACE_ID=fixture",
  "AFFINE_NATIVE_MCP_TOKEN=" + token, "AFFINE_EMAIL=fixture@example.invalid",
  "AFFINE_PASSWORD=unused", "SETUP_TOOL_PROFILE=knowledge", "AFFINE_LOGIN_AT_START=sync",
].join("\n"), { mode: 0o600 });

async function inspect(env, check) {
  const transport = new StdioClientTransport({
    command: process.execPath, args: ["dist/index.js"], stderr: "pipe",
    env: { XDG_CONFIG_HOME: configHome, AFFINE_MCP_MODE: "native", ...env },
  });
  let errors = "";
  transport.stderr?.on("data", bytes => { errors += bytes; });
  const client = new Client({ name: "affine-mode-test", version: "1" }, { capabilities: {} });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    await check(tools.map(tool => tool.name).sort(), client);
  } finally {
    await client.close();
    assert.ok(!errors.includes(token), "diagnostics exposed a workspace key");
  }
}
try {
  await inspect({ AFFINE_LOGIN_AT_START: "sync" }, names => {
    assert.deepEqual(names, ["native_capabilities", "native_read_document", "native_search"]);
  });
  for (const change of [{ AFFINE_WORKSPACE_ID: "other" }, { AFFINE_BASE_URL: baseUrl + "/other" }]) {
    await assert.rejects(inspect(change, () => assert.fail("should reject changed native scope")), /closed/i);
  }
  await inspect({
    AFFINE_MCP_MODE: "hybrid", AFFINE_TOOL_PROFILE: "full", AFFINE_API_TOKEN: "fixture",
  }, names => assert.deepEqual(names, ALL_TOOLS));
  await inspect({
    AFFINE_MCP_MODE: "extended", AFFINE_TOOL_PROFILE: "essentials", AFFINE_API_TOKEN: "fixture",
    AFFINE_OPERATION_DIR: join(configHome, "operations"),
  }, async (names, client) => {
    assert.equal(names.length, 15);
    assert.ok(names.includes("patch_doc_markdown"));
    assert.ok(names.includes("get_operation_status"));
    const lookup = await client.callTool({
      name: "get_operation_status", arguments: { operationId: "lost-reply" },
    });
    assert.ok(!lookup.isError, lookup.content[0].text);
    assert.deepEqual(lookup.structuredContent, { operationId: "lost-reply", state: "unknown" });
  });
  await inspect({
    AFFINE_MCP_MODE: "extended", AFFINE_API_TOKEN: "fixture",
    AFFINE_ALLOWED_DOCUMENTS: "fixture/allowed", AFFINE_ALLOWED_TOOLS: "read_doc,search_workspace,delete_doc",
  }, async (names, client) => {
    assert.deepEqual(names, ["read_doc", "search_workspace"]);
    const result = await client.callTool({ name: "read_doc", arguments: { docId: "outside" } });
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.code, "access_denied");
  });
  // A blocked write exercises real receipt persistence without opening a realtime connection.
  const operation = { operationId: "isolated-receipt" };
  for (const [headers, expected] of [
    [{ "X-Tenant": "one", "X-Region": "local" }, "write"],
    [{ "x-region": "local", "x-tenant": "one" }, "not_applied"],
    [{ "X-Tenant": "two", "X-Region": "local" }, "unknown"],
    [{}, "unknown"],
  ]) {
    await inspect({
      AFFINE_MCP_MODE: "extended", AFFINE_TOOL_PROFILE: "essentials", AFFINE_API_TOKEN: "fixture",
      AFFINE_WS_PROTOCOL_VERSION: "2", AFFINE_HEADERS_JSON: JSON.stringify(headers),
      AFFINE_OPERATION_DIR: join(configHome, "operations"),
    }, async (_, client) => {
      if (expected === "write") {
        const result = await client.callTool({
          name: "append_markdown", arguments: { docId: "doc", markdown: "sample", ...operation },
        });
        assert.equal(result.structuredContent.code, "sync_protocol_unsupported");
      } else {
        const result = await client.callTool({ name: "get_operation_status", arguments: operation });
        assert.equal(result.structuredContent.state, expected);
      }
    });
  }
  assert.deepEqual(requests, [], "selection or denial triggered upstream authentication or reads");
  // The saved sync setting must wait for the rejected login before serving stdio.
  await assert.rejects(inspect({ AFFINE_MCP_MODE: "extended" }, () =>
    assert.fail("saved sync login was ignored")), /closed/i);
  assert.deepEqual(requests, ["/api/auth/sign-in"]);
  await inspect({ AFFINE_MCP_MODE: "extended", AFFINE_LOGIN_AT_START: "async" }, names =>
    assert.ok(names.includes("read_doc")));
} finally {
  upstream.close();
  rmSync(configHome, { recursive: true, force: true });
}
console.log("Focused profiles, saved key binding, caller limits and official-only startup passed.");
