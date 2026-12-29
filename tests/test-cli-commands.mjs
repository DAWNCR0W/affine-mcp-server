#!/usr/bin/env node
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { parsePipedJson } from "./support/cli-output.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const DIST_ENTRY = path.join(ROOT, "dist", "index.js");
const BIN_ENTRY = path.join(ROOT, "bin", "affine-mcp");

const tempRoot = mkdtempSync(path.join(os.tmpdir(), "affine-mcp-cli-test-"));
const xdgConfigHome = path.join(tempRoot, "config-home");
const configDir = path.join(xdgConfigHome, "affine-mcp");
const expectedConfigPath = path.join(configDir, "config");

mkdirSync(configDir, { recursive: true });
process.once("exit", () => rmSync(tempRoot, { recursive: true, force: true }));
writeFileSync(expectedConfigPath, [
  "AFFINE_BASE_URL=https://example.affine.test",
  "AFFINE_GRAPHQL_PATH=/api/graphql",
  "AFFINE_API_TOKEN=ut_test_token_12345678",
  "AFFINE_WORKSPACE_ID=workspace-123",
].join("\n"));

const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !key.startsWith("AFFINE_") && key !== "MCP_TRANSPORT" && key !== "PORT",
));

function run(label, args, extraEnv = {}) {
  const result = spawnSync(process.execPath, args, {
    cwd: ROOT,
    maxBuffer: 4 * 1024 * 1024,
    timeout: 30_000,
    encoding: "utf8",
    env: {
      ...cleanEnv,
      XDG_CONFIG_HOME: xdgConfigHome,
      ...extraEnv,
    },
  });
  if (result.error) throw result.error;
  return { label, ...result };
}

function expect(condition, message) {
  if (!condition) throw new Error(message);
}

function expectSuccess(result, label = result.label) {
  expect(result.status === 0, `${label} exited with ${result.status}: ${result.stderr || result.stdout}`);
}

function expectFailure(result, label = result.label) {
  expect(result.status === 1, `${label} should exit with 1, got ${result.status}`);
}

const helpDist = run("dist --help", [DIST_ENTRY, "--help"]);
expectSuccess(helpDist);
expect(helpDist.stdout.includes("Usage:"), "dist --help should print usage");
expect(helpDist.stdout.includes("doctor"), "dist --help should mention doctor");

const helpBin = run("bin -h", [BIN_ENTRY, "-h"]);
expectSuccess(helpBin);
expect(helpBin.stdout.includes("snippet"), "bin -h should mention snippet");

const configPath = run("config-path", [DIST_ENTRY, "config-path"]);
expectSuccess(configPath);
expect(configPath.stdout.trim() === expectedConfigPath, `config-path mismatch: ${configPath.stdout}`);

const showConfig = run("show-config --json", [DIST_ENTRY, "show-config", "--json"]);
expectSuccess(showConfig);
const showConfigJson = JSON.parse(showConfig.stdout);
expect(showConfigJson.baseUrl === "https://example.affine.test", "show-config baseUrl mismatch");
expect(showConfigJson.graphqlEndpoint === "https://example.affine.test/api/graphql", "show-config GraphQL endpoint mismatch");
expect(showConfigJson.workspaceId === "workspace-123", "show-config workspace mismatch");
expect(showConfigJson.apiToken.includes("…"), "show-config should redact token");

const claudeSnippet = run("snippet claude --env", [DIST_ENTRY, "snippet", "claude", "--env"]);
expectSuccess(claudeSnippet);
const claudeJson = JSON.parse(claudeSnippet.stdout);
expect(claudeJson.mcpServers.affine.command === "affine-mcp", "claude snippet command mismatch");
expect(claudeJson.mcpServers.affine.env.AFFINE_BASE_URL === "https://example.affine.test", "claude snippet env missing base URL");
expect(claudeJson.mcpServers.affine.env.AFFINE_GRAPHQL_PATH === "/api/graphql", "claude snippet env missing GraphQL path");

const codexSnippet = run("snippet codex --env", [DIST_ENTRY, "snippet", "codex", "--env"]);
expectSuccess(codexSnippet);
expect(codexSnippet.stdout.includes("codex mcp add affine"), "codex snippet should print codex command");
expect(codexSnippet.stdout.includes("AFFINE_API_TOKEN"), "codex snippet should include env token");

const allSnippet = run("snippet all --env", [DIST_ENTRY, "snippet", "all", "--env"]);
expectSuccess(allSnippet);
const allSnippetJson = JSON.parse(allSnippet.stdout);
expect(allSnippetJson.claude.mcpServers.affine.command === "affine-mcp", "snippet all should include claude payload");
expect(typeof allSnippetJson.codex === "string" && allSnippetJson.codex.includes("codex mcp add affine"), "snippet all should include codex command");

expect(JSON.stringify(allSnippetJson.claude) === JSON.stringify(claudeJson), "snippet all should match snippet claude");
expect(JSON.stringify(allSnippetJson.cursor) === JSON.stringify(claudeJson), "snippet all should match the client payload");
expect(allSnippetJson.codex === codexSnippet.stdout.trim(), "snippet all should match snippet codex");

const missingTarget = run("missing snippet target", [DIST_ENTRY, "snippet"]);
expectFailure(missingTarget);
expect(missingTarget.stderr.includes("<claude|cursor|codex|all>"), "snippet usage should include all targets");

const unknown = run("unknown command", [DIST_ENTRY, "wat"]);
expectFailure(unknown);
expect(unknown.stderr.includes("Unknown command"), "unknown command should print error");

const commandHelp = run("help doctor", [DIST_ENTRY, "help", "doctor"]);
expectSuccess(commandHelp);
expect(commandHelp.stdout.includes("affine-mcp doctor"), "help doctor should print command usage");

for (const [command, flag] of [["login", "--help"], ["doctor", "-h"]]) {
  const result = run(`${command} ${flag}`, [DIST_ENTRY, command, flag], { AFFINE_BASE_URL: "invalid-url" });
  expectSuccess(result);
  expect(result.stdout.startsWith(`affine-mcp ${command} `), `${command} ${flag} should print command usage`);
  expect(!result.stderr, `${command} ${flag} should succeed before reading config or running the command`);
}

const unsupportedHelp = run("help constructor", [DIST_ENTRY, "help", "constructor"]);
expectFailure(unsupportedHelp);
expect(unsupportedHelp.stderr.includes("Unknown command 'constructor'"), "help should recognize only registered commands");

const workspaceHelp = run("help workspaces", [DIST_ENTRY, "help", "workspaces"]);
expectSuccess(workspaceHelp);
expect(workspaceHelp.stdout.includes("affine-mcp workspaces [--json]"), "help workspaces should print command usage");

const switchHelp = run("help workspace", [DIST_ENTRY, "help", "workspace"]);
expectSuccess(switchHelp);
expect(switchHelp.stdout.includes("affine-mcp workspace [workspace-id]"), "help workspace should print command usage");

const repair = "repair-doc-properties";
const repairHelp = run("repair help", [DIST_ENTRY, repair, "--help"]);
expectSuccess(repairHelp);
expect(repairHelp.stdout.includes("--workspace-id <id> [--apply --expected-revision <revision>]"),
  "repair help should explain the explicit target and revision required for applying changes");
const target = ["--workspace-id", "workspace-123"];
const apply = [...target, "--apply", "--expected-revision", "a".repeat(64)];
for (const args of [
  [], ["--workspace-id", " "], [...target, "--apply"], [...target, "--expected-revision", "revision"],
  [...target, ...target], [...apply, "--apply"], [...apply, "--expected-revision", "other"],
  [...target, "--unknown"],
]) {
  const result = run("repair argument validation", [DIST_ENTRY, repair, ...args], { AFFINE_BASE_URL: "invalid-url" });
  expectFailure(result);
  expect(result.stderr.includes("--") && !result.stdout, "invalid repair arguments must fail before reading config");
}
for (const [args, env] of [
  [target, { AFFINE_ALLOWED_WORKSPACES: "other-workspace" }],
  [target, { AFFINE_ALLOWED_DOCUMENTS: "workspace-123/page" }],
  [apply, { AFFINE_TOOL_PROFILE: "read_only" }],
  [apply, { AFFINE_ALLOWED_TOOLS: "list_doc_properties,set_doc_property" }],
]) {
  const result = run("repair access policy", [DIST_ENTRY, repair, ...args, "--json"], env);
  expectFailure(result);
  expect(result.stderr.includes("access policy") && !result.stdout, "repair must respect workspace and tool restrictions");
}

expect(claudeSnippet.stderr.includes("copies credentials"), "--env snippet should warn about copied secrets");
const defaultSnippet = run("snippet claude", [DIST_ENTRY, "snippet", "claude"]);
expectSuccess(defaultSnippet);
expect(defaultSnippet.stderr.includes("omit --env"), "default snippet should recommend saved config");

// Exercise the same built entry point in a standalone folder, without the
// server runtime or installed dependencies. Avoid wall-clock assertions.
const standalone = path.join(tempRoot, "standalone");
mkdirSync(standalone);
copyFileSync(path.join(ROOT, "package.json"), path.join(standalone, "package.json"));
cpSync(path.join(ROOT, "dist"), path.join(standalone, "dist"), {
  recursive: true,
  filter: source => !["server.js", "tools"].includes(path.basename(source)),
});
const offline = path.join(standalone, "dist", "index.js");
for (const [args, reference] of [
  [["--help"], helpDist], [["config-path"], configPath], [["show-config", "--json"], showConfig],
  [["--help", "doctor"], commandHelp], [["-h", "doctor"], commandHelp], [["doctor", "--help"], commandHelp],
  [["help", "doctor"], commandHelp], [["snippet", "claude"], defaultSnippet], [["wat"], unknown],
  [[repair, "--help"], repairHelp],
]) {
  const result = run("standalone " + args.join(" "), [offline, ...args]);
  expect(result.status === reference.status, result.label + " exit status changed: " + result.stderr);
  expect(result.stdout === reference.stdout && result.stderr === reference.stderr, result.label + " output changed");
}
const version = run("standalone --version", [offline, "--version"]);
expectSuccess(version);
expect(helpDist.stdout.startsWith("affine-mcp " + version.stdout.trim() + "\n"), "standalone version must match help");

// A successful process exit must leave a complete JSON document on the pipe,
// even when the output is larger than the operating system's pipe buffer.
const sample = "àü文".repeat(65_000);
writeFileSync(expectedConfigPath, [
  "AFFINE_BASE_URL=https://example.invalid",
  "AFFINE_HEADERS_JSON=" + JSON.stringify({ "X-Text": sample }),
].join("\n"));
const piped = run("large piped output", [BIN_ENTRY, "snippet", "all", "--env"]);
expect(piped.status === 0, "large piped output should succeed");
const payload = parsePipedJson("snippet all --env", piped.stdout);
for (const client of [payload.claude, payload.cursor]) {
  const headers = JSON.parse(client.mcpServers.affine.env.AFFINE_HEADERS_JSON);
  expect(headers["X-Text"] === sample, "piped output should preserve multibyte characters");
}
expect(payload.codex.includes(sample), "piped output should include the complete Codex command");

console.log(JSON.stringify({
  ok: true,
  cases: [
    "dist --help",
    "bin -h",
    "config-path",
    "show-config --json",
    "snippet claude --env",
    "snippet codex --env",
    "snippet all --env",
    "missing snippet target",
    "unknown command",
    "complete multibyte JSON over a pipe",
    "help doctor",
    "command-specific help flags",
    "help workspaces",
    "help workspace",
    "property repair argument validation and access policy",
    "snippet snapshot warning",
    "standalone CLI without the server or dependency tree",
  ],
}, null, 2));
