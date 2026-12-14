#!/usr/bin/env node
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_PATH = path.resolve(__dirname, "..", "src", "index.ts");
const REPO_ROOT = path.resolve(__dirname, "..");
const MANIFEST_TOOLS = JSON.parse(
  fs.readFileSync(path.resolve(REPO_ROOT, "tool-manifest.json"), "utf8"),
).tools;
const EXTENDED_TOOLS = MANIFEST_TOOLS.filter(name => !name.startsWith("native_"));
const execFileAsync = promisify(execFile);

async function listToolEntries(env = {}) {
  const client = new Client(
    { name: "test-client", version: "1.0.0" },
    { capabilities: {} }
  );

  // Use the supported tsx loader without shell launchers or CLI IPC sockets.
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", SRC_PATH],
    env: {
      ...process.env,
      ...env,
      AFFINE_MCP_MODE: "extended",
      AFFINE_BASE_URL: "http://localhost:3000", // dummy
      AFFINE_API_TOKEN: "example-dummy_token",
      XDG_CONFIG_HOME: "/tmp/affine-test-" + Date.now(),
    },
  });

  await client.connect(transport);
  const result = await client.listTools();
  await transport.close();
  return result.tools;
}

async function inspectAdvertisedSurface(env = {}) {
  const client = new Client(
    { name: "capability-surface-test-client", version: "1.0.0" },
    { capabilities: {} }
  );
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", SRC_PATH],
    env: {
      ...process.env,
      ...env,
      AFFINE_MCP_MODE: "extended",
      AFFINE_BASE_URL: "http://localhost:3000",
      AFFINE_API_TOKEN: "example-dummy_token",
      XDG_CONFIG_HOME: "/tmp/affine-capabilities-" + Date.now(),
    },
  });

  try {
    await client.connect(transport);
    const tools = await client.listTools();
    const capabilitiesResult = await client.callTool({ name: "get_capabilities" });
    assert.ok(!capabilitiesResult.isError, capabilitiesResult.content?.[0]?.text);
    const explicitFull = await client.callTool({ name: "get_capabilities", arguments: { view: "full" } });
    assert.deepEqual(explicitFull, capabilitiesResult, "explicit full must match the argument-free result");

    const capabilities = capabilitiesResult.structuredContent;
    const expectedSummary = { server: {
      profile: capabilities.server.effective.profile,
      enabledCount: tools.tools.length,
      supportedCount: MANIFEST_TOOLS.length,
    } };
    const summary = await client.callTool({ name: "get_capabilities", arguments: { view: "summary" } });
    assert.ok(!summary.isError, summary.content?.[0]?.text);
    assert.deepEqual(summary.structuredContent, expectedSummary);
    assert.deepEqual(JSON.parse(summary.content[0].text), expectedSummary);
    return { toolNames: tools.tools.map(tool => tool.name), capabilities };
  } finally {
    await transport.close();
  }
}

function sameToolNames(left, right) {
  return JSON.stringify([...left].sort()) === JSON.stringify([...right].sort());
}

async function testFiltering(env = {}) {
  const tools = await listToolEntries(env);
  return tools.map((t) => t.name);
}

async function inspectToolSurfacePolicy() {
  const script = `
    import { createToolFilter } from "./src/toolSurface.ts";

    const full = createToolFilter({ AFFINE_TOOL_PROFILE: "full" });
    const readOnly = createToolFilter({ AFFINE_TOOL_PROFILE: "read_only" });
    const disabled = createToolFilter({ AFFINE_DISABLED_TOOLS: "create_doc" });

    function rejectsUnknown(filter) {
      try {
        filter.isEnabled("future_tool");
        return false;
      } catch (error) {
        return error?.name === "UnknownToolRegistrationError";
      }
    }

    console.log(JSON.stringify({
      fullRejectsUnknown: rejectsUnknown(full),
      readOnlyRejectsUnknown: rejectsUnknown(readOnly),
      disabledRejectsUnknown: rejectsUnknown(disabled)
    }));
  `;
  const { stdout } = await execFileAsync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", script], {
    cwd: REPO_ROOT,
    env: process.env,
  });
  return JSON.parse(stdout);
}

async function expectInvalidConfiguration(env, expectedMessages) {
  try {
    await execFileAsync(process.execPath, ["--import", "tsx", SRC_PATH], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        AFFINE_BASE_URL: "http://localhost:3000",
        AFFINE_API_TOKEN: "example-dummy_token",
        XDG_CONFIG_HOME: "/tmp/affine-invalid-config-" + Date.now(),
        ...env,
      },
      timeout: 10_000,
    });
    return { ok: false, output: "process unexpectedly exited successfully" };
  } catch (error) {
    const output = `${error?.stdout || ""}\n${error?.stderr || ""}`;
    return {
      ok: error?.code !== 0 && expectedMessages.every(message => output.includes(message)),
      output,
    };
  }
}

async function run() {
  console.log("🚀 Starting Tool Filtering Tests...\n");

  let hasFailures = false;
  try {
    // 0. Removed convenience wrappers are not registered on the default surface.
    console.log("Case 0: Removed convenience wrappers stay absent");
    const defaultToolEntries = await listToolEntries();
    const allTools = defaultToolEntries.map((t) => t.name);
    const removedTools = [
      "append_paragraph",
      "batch_create_docs",
      "cleanup_orphan_embeds",
      "create_doc_from_template",
      "duplicate_doc",
      "find_and_replace",
      "generate_access_token",
      "get_doc_by_title",
      "get_docs_by_tag",
      "list_backlinks",
      "list_access_tokens",
      "list_unresolved_threads",
      "revoke_access_token",
      "update_database_cell",
    ];
    const stillRegistered = removedTools.filter(t => allTools.includes(t));
    const actualTools = [...allTools].sort();
    const expectedTools = [...EXTENDED_TOOLS].sort();
    const exactManifestMatch = JSON.stringify(actualTools) === JSON.stringify(expectedTools);
    if (exactManifestMatch && stillRegistered.length === 0) {
      console.log(`✅ Success: Default tool surface exactly matches all ${EXTENDED_TOOLS.length} extended tools.`);
    } else {
      const missing = expectedTools.filter(tool => !actualTools.includes(tool));
      const extra = actualTools.filter(tool => !expectedTools.includes(tool));
      console.error(
        `❌ Failed: Default tool surface mismatch. count=${allTools.length} ` +
        `missing=${missing.join(", ")} extra=${extra.join(", ")} stillRegistered=${stillRegistered.join(", ")}`,
      );
      hasFailures = true;
    }

    // 0a. Tool annotations are present for client-side selection safety.
    console.log("\nCase 0a: Default tools expose MCP annotations");
    const missingAnnotations = defaultToolEntries.filter(tool =>
      !tool.annotations ||
      typeof tool.annotations.readOnlyHint !== "boolean" ||
      typeof tool.annotations.destructiveHint !== "boolean" ||
      typeof tool.annotations.idempotentHint !== "boolean" ||
      typeof tool.annotations.openWorldHint !== "boolean"
    );
    const toolsByName = Object.fromEntries(defaultToolEntries.map(tool => [tool.name, tool]));
    const annotationExpectations =
      toolsByName.list_docs?.annotations?.readOnlyHint === true &&
      toolsByName.list_docs?.annotations?.idempotentHint === true &&
      toolsByName.delete_doc?.annotations?.destructiveHint === true &&
      toolsByName.replace_doc_with_markdown?.annotations?.destructiveHint === true &&
      toolsByName.trash_doc?.annotations?.destructiveHint === false &&
      toolsByName.trash_doc?.annotations?.idempotentHint === true &&
      toolsByName.restore_doc?.annotations?.destructiveHint === false &&
      toolsByName.restore_doc?.annotations?.idempotentHint === true &&
      toolsByName.create_doc?.annotations?.readOnlyHint === false &&
      toolsByName.create_doc?.annotations?.destructiveHint === false;
    if (missingAnnotations.length === 0 && annotationExpectations) {
      console.log("✅ Success: Tool annotations are populated and match representative read/write/destructive tools.");
    } else {
      console.error(`❌ Failed: Tool annotations missing or mismatched. missing=${missingAnnotations.map(t => t.name).join(", ")}`);
      hasFailures = true;
    }

    // 0b. Every advertised tool declares an object-shaped result contract.
    console.log("\nCase 0b: Default tools expose MCP output schemas");
    const missingOutputSchemas = defaultToolEntries.filter(tool =>
      !tool.outputSchema || tool.outputSchema.type !== "object"
    );
    if (missingOutputSchemas.length === 0) {
      console.log("✅ Success: All default tools expose object-shaped output schemas.");
    } else {
      console.error(`❌ Failed: Output schemas missing or invalid. tools=${missingOutputSchemas.map(t => t.name).join(", ")}`);
      hasFailures = true;
    }

    // 0c. Capabilities must distinguish static support from the effective MCP surface.
    console.log("\nCase 0c: Capabilities effective tools match tools/list");
    const capabilityCases = [
      ["full", { AFFINE_TOOL_PROFILE: "full", AFFINE_DISABLED_GROUPS: "", AFFINE_DISABLED_TOOLS: "" }],
      ["compact", { AFFINE_TOOL_PROFILE: "compact", AFFINE_DISABLED_GROUPS: "", AFFINE_DISABLED_TOOLS: "" }],
      ["read_only", { AFFINE_TOOL_PROFILE: "read_only", AFFINE_DISABLED_GROUPS: "", AFFINE_DISABLED_TOOLS: "" }],
      ["disabled", { AFFINE_TOOL_PROFILE: "full", AFFINE_DISABLED_GROUPS: "history", AFFINE_DISABLED_TOOLS: "create_doc" }],
    ];
    const capabilityFailures = [];
    for (const [label, env] of capabilityCases) {
      const surface = await inspectAdvertisedSurface(env);
      const server = surface.capabilities?.server;
      const effective = server?.effective;
      const supportedMatchesManifest = sameToolNames(server?.supportedTools || [], MANIFEST_TOOLS);
      const effectiveMatchesToolsList = sameToolNames(effective?.enabledTools || [], surface.toolNames);
      const profileMatches = effective?.profile === (label === "disabled" ? "full" : label);
      const compactMatches = label !== "compact" || sameToolNames(
        surface.toolNames,
        EXTENDED_TOOLS.filter(name => ![
          "add_database_row",
          "add_surface_element",
          "update_block",
          "update_database_row",
          "update_surface_element",
        ].includes(name)),
      );
      if (!supportedMatchesManifest || !effectiveMatchesToolsList || !profileMatches || !compactMatches) {
        capabilityFailures.push({
          label,
          supportedMatchesManifest,
          effectiveMatchesToolsList,
          profile: effective?.profile,
          compactMatches,
          toolCount: surface.toolNames.length,
          enabledCount: effective?.enabledTools?.length,
        });
      }
    }
    if (capabilityFailures.length === 0) {
      console.log("✅ Success: Full details and summary counts match tools/list for each tested surface.");
    } else {
      console.error("❌ Failed: Capability effective surface diverged from tools/list.");
      console.error(JSON.stringify(capabilityFailures, null, 2));
      hasFailures = true;
    }

    // 0d. The actual server advertises host file output only when writes are enabled.
    console.log("\nCase 0d: Blob output annotations follow effective write policy");
    const blobSurfaceCases = [
      ["full", "", false],
      ["compact", "", false],
      ["compact", "destructive", true],
      ["authoring", "", true],
      ["full", "destructive", true],
    ];
    for (const [profile, disabledGroups, readOnly] of blobSurfaceCases) {
      const entries = await listToolEntries({
        MCP_TRANSPORT: "stdio",
        AFFINE_MCP_AUTH_MODE: "bearer",
        AFFINE_TOOL_PROFILE: profile,
        AFFINE_DISABLED_GROUPS: disabledGroups,
        AFFINE_DISABLED_TOOLS: "",
        AFFINE_BLOB_DOWNLOAD_FILE_ROOTS: __dirname,
      });
      const annotations = entries.find(tool => tool.name === "get_blob")?.annotations;
      if (annotations?.readOnlyHint !== readOnly || annotations?.destructiveHint !== !readOnly) {
        console.error(`Blob output annotations did not match ${profile} with disabled groups "${disabledGroups}".`);
        hasFailures = true;
      }
    }

    // 1. Test "users" group consolidation
    console.log("\nCase 1: Disable group 'users'");
    const tools1 = await testFiltering({ AFFINE_DISABLED_GROUPS: "users" });
    const userTools = ["current_user", "sign_in", "update_profile", "update_settings"];
    const found = userTools.filter(t => tools1.includes(t));
    if (found.length === 0) {
      console.log("✅ Success: All user management tools are hidden.");
    } else {
      console.error("❌ Failed: Some user tools are still visible: " + found.join(", "));
      hasFailures = true;
    }

    // 2. Test individual tool blacklist
    console.log("\nCase 2: Disable individual tool 'update_settings'");
    const tools2 = await testFiltering({ AFFINE_DISABLED_TOOLS: "update_settings" });
    if (!tools2.includes("update_settings") && tools2.includes("current_user")) {
      console.log("✅ Success: Only 'update_settings' was filtered out.");
    } else {
      console.error("❌ Failed: Tool filtering logic inconsistent.");
      hasFailures = true;
    }

    // 3. Mixed Case and Whitespace
    console.log("\nCase 3: Case-insensitive and Whitespace tolerance");
    const tools3 = await testFiltering({ AFFINE_DISABLED_GROUPS: "  Users  " });
    if (!tools3.includes("current_user")) {
        console.log("✅ Success: Case-insensitive and whitespace group filtering works.");
    } else {
        console.error("❌ Failed: Case-insensitive/whitespace check failed.");
        hasFailures = true;
    }

    // 4. Combined Filtering (Groups + Tools)
    console.log("\nCase 4: Combined Filtering (Multiple variables)");
    const tools4 = await testFiltering({ 
        AFFINE_DISABLED_GROUPS: "comments", 
        AFFINE_DISABLED_TOOLS: "list_workspaces" 
    });
    const hiddenByGroup = !tools4.includes("list_comments"); 
    const hiddenByTool = !tools4.includes("list_workspaces");
    const visibleTool = tools4.includes("get_workspace");

    if (hiddenByGroup && hiddenByTool && visibleTool) {
        console.log("✅ Success: Multiple variables integrated correctly.");
    } else {
        console.error("❌ Failed: Combined filtering logic failure.");
        console.error(`  - Group Hidden: ${hiddenByGroup}, Tool Hidden: ${hiddenByTool}, Visible: ${visibleTool}`);
        hasFailures = true;
    }

    // 5. Fine-grained group filtering
    console.log("\nCase 5: Fine-grained database group filtering");
    const tools5 = await testFiltering({
      AFFINE_DISABLED_GROUPS: "docs.database",
    });
    const databaseTools = [
      "add_database_column",
      "add_database_row",
      "compose_database_from_intent",
      "read_database_cells",
      "read_database_columns",
      "update_database_row",
    ];
    const visibleDatabaseTools = databaseTools.filter(t => tools5.includes(t));
    if (visibleDatabaseTools.length === 0 && tools5.includes("read_doc")) {
      console.log("✅ Success: Database tools are hidden without disabling all docs tools.");
    } else {
      console.error("❌ Failed: Fine-grained database filtering failed: " + visibleDatabaseTools.join(", "));
      hasFailures = true;
    }

    console.log("\nCase 5a: Table group filtering includes all dedicated table tools");
    const noTables = await testFiltering({ AFFINE_DISABLED_GROUPS: "docs.table" });
    const tableTools = [
      "add_table_rows",
      "delete_table_column",
      "delete_table_row",
      "insert_table_column",
      "update_table_cell",
      "update_table_column_widths",
    ];
    const visibleTableTools = tableTools.filter(tool => noTables.includes(tool));
    if (visibleTableTools.length > 0 || !noTables.includes("update_block")) {
      console.error("❌ Failed: Unexpected surface with docs.table disabled:", visibleTableTools);
      hasFailures = true;
    }

    console.log("\nCase 5b: Edgeless group filtering preserves generic block deletion");
    const noEdgeless = await testFiltering({ AFFINE_DISABLED_GROUPS: "docs.edgeless" });
    if (noEdgeless.includes("delete_surface_element") || !noEdgeless.includes("delete_block")) {
      console.error("❌ Failed: Unexpected deletion tools with docs.edgeless disabled.");
      hasFailures = true;
    }

    // 6. Read-only profile
    console.log("\nCase 6: Read-only profile hides mutating tools");
    const tools6 = await testFiltering({
      AFFINE_TOOL_PROFILE: "read_only",
    });
    const readOnlyHidden = [
      "create_doc",
      "append_block",
      "move_block",
      "delete_doc",
      "trash_doc",
      "restore_doc",
      "update_block",
      "update_blocks",
      "add_table_rows",
      "update_table_cell",
      "update_database_row",
      "add_surface_element",
      "read_all_notifications",
    ];
    const visibleWrites = readOnlyHidden.filter(t => tools6.includes(t));
    const expectedReads = ["read_doc", "get_doc_revision", "search_docs", "get_edgeless_canvas", "list_comments"];
    const missingReads = expectedReads.filter(t => !tools6.includes(t));
    if (visibleWrites.length === 0 && missingReads.length === 0) {
      console.log("✅ Success: Read-only profile keeps read tools and hides write tools.");
    } else {
      console.error(`❌ Failed: Read-only profile mismatch. visibleWrites=${visibleWrites.join(", ")} missingReads=${missingReads.join(", ")}`);
      hasFailures = true;
    }

    // 7. Core profile trims administrative, destructive, and experimental tools
    console.log("\nCase 7: Core profile trims administrative, destructive, and experimental tools");
    const tools7 = await testFiltering({
      AFFINE_TOOL_PROFILE: "core",
    });
    const trimmed = [
      "replace_doc_with_markdown",
      "delete_workspace",
      "cleanup_blobs",
      "create_workspace_blueprint",
      "add_organize_link",
    ];
    const unexpectedlyVisible = trimmed.filter(t => tools7.includes(t));
    const coreExpected = ["create_doc", "append_block", "move_block", "read_doc", "get_doc_revision", "trash_doc", "restore_doc", "update_block", "update_blocks", "add_table_rows", "update_table_cell", "update_database_row"];
    const coreMissing = coreExpected.filter(t => !tools7.includes(t));
    if (unexpectedlyVisible.length === 0 && coreMissing.length === 0) {
      console.log("✅ Success: Core profile exposes the compact everyday surface.");
    } else {
      console.error(`❌ Failed: Core profile mismatch. visible=${unexpectedlyVisible.join(", ")} missing=${coreMissing.join(", ")}`);
      hasFailures = true;
    }

    // 8. Authoring profile keeps non-destructive creation/editing and hides destructive/admin tools
    console.log("\nCase 8: Authoring profile hides destructive and admin tools");
    const tools8 = await testFiltering({
      AFFINE_TOOL_PROFILE: "authoring",
    });
    const hiddenAuthoring = [
      "replace_doc_with_markdown",
      "delete_doc",
      "delete_surface_element",
      "cleanup_blobs",
      "update_profile",
    ];
    const visibleRestricted = hiddenAuthoring.filter(t => tools8.includes(t));
    const expectedAuthoring = ["create_semantic_page", "instantiate_template_native", "add_surface_element", "move_block", "trash_doc", "restore_doc", "update_block", "update_blocks", "add_table_rows", "update_table_cell", "update_surface_element"];
    const missingAuthoring = expectedAuthoring.filter(t => !tools8.includes(t));
    if (visibleRestricted.length === 0 && missingAuthoring.length === 0) {
      console.log("✅ Success: Authoring profile keeps editing tools while hiding restricted tools.");
    } else {
      console.error(`❌ Failed: Authoring profile mismatch. visible=${visibleRestricted.join(", ")} missing=${missingAuthoring.join(", ")}`);
      hasFailures = true;
    }

    const withoutDestructiveTools = await testFiltering({ AFFINE_DISABLED_GROUPS: "destructive" });
    if (
      allTools.includes("replace_doc_with_markdown") &&
      !withoutDestructiveTools.includes("replace_doc_with_markdown") &&
      withoutDestructiveTools.includes("append_markdown")
    ) {
      console.log("✅ Success: Full replacement requires destructive tools; appending remains available.");
    } else {
      console.error("❌ Failed: Destructive filtering did not isolate full document replacement.");
      hasFailures = true;
    }

    // 9. Unknown tools fail closed for every profile, including full.
    console.log("\nCase 9: Unknown tool registration fails closed for every surface");
    const policy = await inspectToolSurfacePolicy();
    if (
      policy.fullRejectsUnknown === true &&
      policy.readOnlyRejectsUnknown === true &&
      policy.disabledRejectsUnknown === true
    ) {
      console.log("✅ Success: Unknown tools and missing registerTool handling fail closed.");
    } else {
      console.error("❌ Failed: Tool surface policy mismatch.");
      console.error(JSON.stringify(policy, null, 2));
      hasFailures = true;
    }

    // 10. Invalid environment configuration must stop startup and report every issue.
    console.log("\nCase 10: Invalid tool surface configuration stops startup");
    const invalidConfig = await expectInvalidConfiguration(
      {
        AFFINE_TOOL_PROFILE: "read-ony",
        AFFINE_DISABLED_GROUPS: "unknown.group",
        AFFINE_DISABLED_TOOLS: "future_tool",
      },
      [
        "Invalid tool surface configuration",
        "Unknown AFFINE_TOOL_PROFILE",
        'Unknown group "unknown.group"',
        'Unknown tool "future_tool"',
      ],
    );
    if (invalidConfig.ok) {
      console.log("✅ Success: Invalid profile, group, and tool names are reported together.");
    } else {
      console.error("❌ Failed: Invalid configuration did not fail closed with all diagnostics.");
      console.error(invalidConfig.output);
      hasFailures = true;
    }

    process.exit(hasFailures ? 1 : 0);

  } catch (error) {
    console.error("💥 Test runner failed:", error);
    process.exit(1);
  }
}

run();
