#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { hasFocusedInvocation, readFocusedInvocations } from "./support/comprehensive-coverage.mjs";
import { getToolResultError, parseToolContent } from "./support/comprehensive-result.mjs";

assert.equal(getToolResultError({ isError: true }, "Permission denied"), "Permission denied");
assert.equal(getToolResultError({ isError: true }, { error: "Mutation failed" }), "Mutation failed");
assert.equal(getToolResultError({ isError: true }, { status: "failed" }), '{"status":"failed"}');
assert.equal(getToolResultError({ isError: true }, null), "MCP tool returned isError=true");
assert.equal(getToolResultError({}, null), "MCP tool returned no result payload");
assert.equal(getToolResultError({ isError: false }, "GraphQL error: unavailable"), "GraphQL error: unavailable");
assert.equal(getToolResultError({}, "ordinary text response"), null);
assert.equal(getToolResultError({}, { ok: true }), null);
assert.equal(
  getToolResultError({}, { ok: false, status: "failed" }),
  '{"ok":false,"status":"failed"}',
);
assert.equal(
  getToolResultError({}, { success: false, message: "Mutation was not confirmed" }),
  '{"success":false,"message":"Mutation was not confirmed"}',
);
assert.equal(
  getToolResultError({}, { status: "partial", requiresManualRepair: true }),
  '{"status":"partial","requiresManualRepair":true}',
);
assert.equal(
  getToolResultError({}, { status: "not_applied", applied: false }),
  '{"status":"not_applied","applied":false}',
);
assert.equal(getToolResultError({}, { ok: true, status: "deleted" }), null);
assert.equal(getToolResultError({}, { ok: true, status: "already_absent" }), null);
assert.equal(getToolResultError({}, { status: "unconfirmed" }), '{"status":"unconfirmed"}');
assert.equal(getToolResultError({}, { status: "uncertain" }), '{"status":"uncertain"}');
assert.deepEqual(parseToolContent({
  structuredContent: { ok: false },
  content: [{ type: "text", text: '{"ok":true}' }],
}), { ok: false });

const directory = mkdtempSync(path.join(tmpdir(), "affine-test-evidence-"));
try {
  const log = path.join(directory, "invocations.json");
  const cwd = fileURLToPath(new URL("../", import.meta.url));
  const fixture = `
    import { Client } from "@modelcontextprotocol/sdk/client/index.js";
    import { observeToolInvocation } from "./tests/support/observe-tool-invocations.mjs";
    const client = new Client({ name: "evidence-fixture", version: "1" });
    const embeddedSecret = "synthetic secret omitted from evidence";
    const success = { structuredContent: { ok: true, value: embeddedSecret } };
    client.request = async ({ params }) => {
      if (params.name === "rejected_tool") throw new Error("Transport closed");
      if (params.name === "partial_tool") return { structuredContent: { status: "partial" } };
      if (params.name === "empty_tool") return { content: [] };
      if (params.name === "denied_tool") return { isError: true, content: [{ type: "text", text: "Denied" }] };
      return success;
    };
    await client.callTool({ name: "sdk_tool", arguments: { token: embeddedSecret } });
    for (const name of ["partial_tool", "empty_tool", "denied_tool", "rejected_tool"]) {
      await client.callTool({ name }).catch(() => {});
    }
    observeToolInvocation("direct_tool", success);
    observeToolInvocation("direct_tool", success);
  `;
  const run = (source, evidenceFile) => spawnSync(process.execPath, [
    "--import", "./tests/support/observe-tool-invocations.mjs", "--input-type=module", "--eval", source,
  ], {
    cwd, env: { ...process.env, AFFINE_TEST_INVOCATION_LOG: evidenceFile },
    encoding: "utf8", timeout: 10_000,
  });
  const child = run(fixture, log);
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(readFileSync(log, "utf8")), ["direct_tool", "sdk_tool"]);

  const failedLog = path.join(directory, "failed-fixture.json");
  assert.equal(run(fixture + "\nprocess.exitCode = 1;", failedLog).status, 1);
  assert.equal(existsSync(failedLog), false);

  const evidence = path.join(directory, "suite.json");
  const runId = "synthetic-run-01";
  const invocationRecord = { file: "test-example.mjs", tools: ["direct_tool", "sdk_tool"] };
  writeFileSync(evidence, JSON.stringify({ version: 1, runId, fixtures: [invocationRecord] }));
  assert.throws(() => readFocusedInvocations(evidence, "synthetic-run-02"), /belongs to a different test run/);
  const invocations = readFocusedInvocations(evidence, runId);
  const coverage = new Map([
    ["direct_tool", "test-example.mjs"],
    ["sdk_tool", "test-unrun.mjs"],
    ["denied_tool", "test-example.mjs"],
  ]);
  assert.equal(hasFocusedInvocation(invocations, coverage, "direct_tool"), true);
  assert.equal(hasFocusedInvocation(invocations, coverage, "sdk_tool"), false, "coverage must come from the mapped fixture");
  assert.equal(hasFocusedInvocation(invocations, coverage, "denied_tool"), false);
  assert.equal(hasFocusedInvocation(invocations, coverage, "unmapped_tool"), false);
  writeFileSync(evidence, JSON.stringify({ version: 1, runId, fixtures: [invocationRecord, invocationRecord] }));
  assert.throws(() => readFocusedInvocations(evidence, runId), /Invalid focused test invocation record/);
} finally {
  rmSync(directory, { recursive: true, force: true });
}

console.log("Comprehensive result handling tests passed");
