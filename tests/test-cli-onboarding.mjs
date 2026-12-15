#!/usr/bin/env node

import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import { parsePipedJson } from "./support/cli-output.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST_ENTRY = process.env.AFFINE_CLI_TEST_ENTRY || path.join(ROOT, "dist", "index.js");
const tempRoot = mkdtempSync(path.join(os.tmpdir(), "affine-mcp-cli-onboarding-"));

function expect(condition, message) {
  assert.ok(condition, message);
}

function writeConfig(xdgConfigHome, values) {
  const directory = path.join(xdgConfigHome, "affine-mcp");
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    path.join(directory, "config"),
    `${Object.entries(values).map(([key, value]) => `${key}=${value}`).join("\n")}\n`,
  );
}

function readConfig(xdgConfigHome) {
  return readFileSync(path.join(xdgConfigHome, "affine-mcp", "config"), "utf8");
}

function runCli(args, env, input = "", timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [DIST_ENTRY, ...args], {
      cwd: ROOT,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`CLI command '${args[0]}' timed out after ${timeoutMs} ms`));
    }, timeoutMs);
    child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    child.once("error", error => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      if (signal) reject(new Error(`CLI command '${args[0]}' stopped by ${signal}`));
      else resolve({ code, stdout, stderr });
    });
    child.stdin.end(input || undefined);
  });
}

function cleanEnvironment(xdgConfigHome, extra = {}) {
  const env = { ...process.env, XDG_CONFIG_HOME: xdgConfigHome };
  for (const key of Object.keys(env)) {
    if (key.startsWith("AFFINE_") || key === "MCP_TRANSPORT" || key === "PORT") delete env[key];
  }
  return {
    ...env,
    AFFINE_ALLOW_INSECURE_HTTP: "true",
    AFFINE_WS_CONNECT_TIMEOUT_MS: "50",
    ...extra,
  };
}

const workspaces = [
  {
    id: "workspace-one",
    createdAt: "2026-09-01T00:00:00.000Z",
    memberCount: 2,
    owner: { name: "Owner One" },
  },
  {
    id: "workspace-two",
    createdAt: "2026-09-02T00:00:00.000Z",
    memberCount: 1,
    owner: { name: "Owner Two" },
  },
];
let discoveryMode = "success";
let syncCompatibility;
let lifecycleReadable = false;
let nativeAuthorized = true;
let accountExpired = false;
const nativeToken = "aff_mcp_v1.fixture.synthetic";
const nativeCalls = [];

const upstream = createServer(async (request, response) => {
  if (request.url === "/info" && syncCompatibility) {
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ compatibility: syncCompatibility }));
    return;
  }
  if (request.method === "POST" && request.url === "/api/auth/sign-in") {
    for await (const _chunk of request) {}
    response.writeHead(200, {
      "Content-Type": "application/json",
      "Set-Cookie": "affine_session=onboarding-cookie; Path=/",
    });
    response.end("{}");
    return;
  }
  if (request.method === "POST" && request.url === "/api/workspaces/workspace-two/mcp") {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    nativeCalls.push(body.method);
    if (!nativeAuthorized || request.headers.authorization !== `Bearer ${nativeToken}`) {
      response.writeHead(401).end(nativeToken);
    } else if (!body.id) {
      response.writeHead(202).end();
    } else {
      const result = body.method === "initialize"
        ? { protocolVersion: body.params.protocolVersion, capabilities: { tools: {} } }
        : { tools: [{ name: "doc_search" }, { name: "read_document" }] };
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
    }
    return;
  }
  if (
    request.method !== "POST"
    || (request.url !== "/graphql" && request.url !== "/other/graphql")
  ) {
    response.writeHead(404);
    response.end();
    return;
  }
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (accountExpired) {
    response.writeHead(401).end("expired synthetic-account-secret");
    return;
  }
  if (discoveryMode === "failure" && !body.query.includes("currentUser")) {
    response.writeHead(503, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ errors: [{ message: "Workspace discovery temporarily unavailable" }] }));
    return;
  }
  response.writeHead(200, { "Content-Type": "application/json" });
  response.end(JSON.stringify({
    data: {
      currentUser: { name: "Onboarding User", email: "onboarding@example.test" },
      workspaces: discoveryMode === "empty" ? [] : workspaces,
    },
  }));
});

await new Promise((resolve, reject) => {
  upstream.once("error", reject);
  upstream.listen(0, "127.0.0.1", resolve);
});
const address = upstream.address();
const baseUrl = `http://127.0.0.1:${address.port}`;

try {
  const savedHome = path.join(tempRoot, "saved");
  writeConfig(savedHome, {
    AFFINE_BASE_URL: `${baseUrl.toUpperCase()}/`,
    AFFINE_API_TOKEN: "example-saved-token",
    AFFINE_WORKSPACE_ID: "workspace-one",
    AFFINE_HEADERS_JSON: JSON.stringify({ "X-Tenant": "preserve-me" }),
    MCP_TRANSPORT: "stdio",
    PORT: "3011",
  });
  const savedEnv = cleanEnvironment(savedHome);

  const listed = await runCli(["workspaces", "--json"], savedEnv);
  expect(listed.code === 0, `workspaces failed: ${listed.stderr}`);
  const listPayload = JSON.parse(listed.stdout);
  expect(Array.isArray(listPayload) && listPayload.length === 2, "workspaces --json should return all memberships");
  expect(listPayload[0].displayName === "Workspace name unavailable", "fallback workspace label should be explicit");
  expect(listPayload[0].url === `${baseUrl}/workspace/workspace-one`, "workspace URL fallback is incorrect");
  expect(readConfig(savedHome).includes("AFFINE_WORKSPACE_ID=workspace-one"), "listing changed config");

  const prompted = await runCli(
    ["workspace"],
    savedEnv,
    "abc\n1garbage\n99\n2\n",
  );
  expect(prompted.code === 0, `interactive workspace selection failed: ${prompted.stderr}`);
  expect(prompted.stderr.includes("Enter a number") && prompted.stderr.includes("Selection must be between"), "workspace selector did not reject invalid choices");
  const promptedConfig = readConfig(savedHome);
  expect(promptedConfig.includes("AFFINE_WORKSPACE_ID=workspace-two"), "interactive workspace selection did not save the valid choice");
  expect(promptedConfig.includes("AFFINE_API_TOKEN=example-saved-token"), "interactive workspace selection erased credentials");
  expect(promptedConfig.includes("X-Tenant\":\"preserve-me"), "interactive workspace selection erased unrelated headers");
  expect(promptedConfig.includes("MCP_TRANSPORT=stdio") && promptedConfig.includes("PORT=3011"), "interactive workspace selection erased runtime config");

  const cancelledHome = path.join(tempRoot, "cancelled-workspace");
  writeConfig(cancelledHome, {
    AFFINE_BASE_URL: baseUrl,
    AFFINE_API_TOKEN: "example-cancel-token",
    AFFINE_WORKSPACE_ID: "workspace-one",
    MCP_TRANSPORT: "stdio",
  });
  const cancelledBefore = readConfig(cancelledHome);
  const cancelled = await runCli(["workspace"], cleanEnvironment(cancelledHome), "q\n");
  expect(cancelled.code !== 0, "q should cancel workspace selection");
  expect(cancelled.stderr.includes("cancelled") && readConfig(cancelledHome) === cancelledBefore, "q changed config");

  const eofWorkspaceHome = path.join(tempRoot, "eof-workspace");
  writeConfig(eofWorkspaceHome, {
    AFFINE_BASE_URL: baseUrl,
    AFFINE_API_TOKEN: "example-eof-token",
    AFFINE_WORKSPACE_ID: "workspace-one",
    MCP_TRANSPORT: "stdio",
  });
  const eofWorkspaceBefore = readConfig(eofWorkspaceHome);
  const eofWorkspace = await runCli(["workspace"], cleanEnvironment(eofWorkspaceHome), "");
  expect(eofWorkspace.code !== 0, "EOF should cancel workspace selection");
  expect(eofWorkspace.stderr.includes("Input ended") && readConfig(eofWorkspaceHome) === eofWorkspaceBefore, "workspace EOF changed config");

  const switched = await runCli(["workspace", "workspace-two", "--json"], savedEnv);
  expect(switched.code === 0, `workspace switch failed: ${switched.stderr}`);
  const switchPayload = JSON.parse(switched.stdout);
  expect(switchPayload.saved === true, "workspace switch should report a saved selection");
  const switchedConfig = readConfig(savedHome);
  expect(switchedConfig.includes("AFFINE_WORKSPACE_ID=workspace-two"), "workspace switch did not save the selected ID");
  expect(switchedConfig.includes("AFFINE_API_TOKEN=example-saved-token"), "workspace switch erased credentials");
  expect(switchedConfig.includes("X-Tenant\":\"preserve-me"), "workspace switch erased unrelated headers");
  expect(switchedConfig.includes("MCP_TRANSPORT=stdio") && switchedConfig.includes("PORT=3011"), "workspace switch erased runtime config");

  const beforeInvalid = switchedConfig;
  const invalid = await runCli(["workspace", "not-a-member"], savedEnv);
  expect(invalid.code !== 0 && invalid.stderr.includes("No config was changed"), "invalid workspace should fail safely");
  expect(readConfig(savedHome) === beforeInvalid, "invalid workspace changed config");

  const differentDeployment = await runCli(
    ["workspace", "workspace-one"],
    cleanEnvironment(savedHome, { AFFINE_BASE_URL: `${baseUrl}/other/` }),
  );
  expect(
    differentDeployment.code !== 0 && differentDeployment.stderr.includes("saved config targets"),
    "workspace switch should reject a different environment deployment",
  );
  expect(readConfig(savedHome) === beforeInvalid, "different deployment changed config");

  const envOverride = await runCli(
    ["workspace", "workspace-one"],
    cleanEnvironment(savedHome, { AFFINE_WORKSPACE_ID: "workspace-two" }),
  );
  expect(envOverride.code !== 0, "workspace switch should refuse an environment override");
  expect(envOverride.stderr.includes("overrides saved config") && envOverride.stderr.includes("unset AFFINE_WORKSPACE_ID"), "environment override recovery was unclear");
  expect(readConfig(savedHome) === beforeInvalid, "environment override changed config");

  const snippet = await runCli(["snippet", "claude", "--env"], savedEnv);
  expect(snippet.code === 0, `snippet failed: ${snippet.stderr}`);
  expect(snippet.stderr.includes("copies credentials") && snippet.stderr.includes("regenerate"), "--env warning is missing");
  const defaultSnippet = await runCli(["snippet", "claude"], savedEnv);
  expect(defaultSnippet.code === 0 && defaultSnippet.stderr.includes("omit --env"), "default snippet should recommend saved config");

  const headerOnlyHome = path.join(tempRoot, "header-only");
  writeConfig(headerOnlyHome, {
    AFFINE_BASE_URL: baseUrl,
    AFFINE_HEADERS_JSON: JSON.stringify({ Authorization: "Bearer stale-header-token", "X-Tenant": "preserve-me" }),
    AFFINE_WORKSPACE_ID: "workspace-one",
  });
  const headerOnlyEnv = cleanEnvironment(headerOnlyHome);
  const headerOnlyBefore = readConfig(headerOnlyHome);
  const headerOnlyGuard = await runCli(
    ["login", "--url", baseUrl, "--cookie-stdin"],
    headerOnlyEnv,
    "renewed-cookie\n",
  );
  expect(headerOnlyGuard.code !== 0, "header-only credentials should require --force");
  expect(headerOnlyGuard.stderr.includes("--force is required"), "header-only overwrite guard was unclear");
  expect(readConfig(headerOnlyHome) === headerOnlyBefore, "header-only overwrite guard changed config");

  const headerOnlyRenewal = await runCli(
    ["login", "--url", baseUrl, "--cookie-stdin", "--workspace-id", "workspace-one", "--force"],
    headerOnlyEnv,
    "renewed-cookie\n",
  );
  expect(headerOnlyRenewal.code === 0, `header-only renewal failed: ${headerOnlyRenewal.stderr}`);
  const renewedConfig = readConfig(headerOnlyHome);
  expect(renewedConfig.includes("AFFINE_COOKIE=renewed-cookie"), "header-only renewal did not save the new credential");
  expect(!renewedConfig.includes("stale-header-token") && renewedConfig.includes("X-Tenant\":\"preserve-me"), "header-only renewal did not sanitize auth headers");
  const renewedSnippet = await runCli(["snippet", "claude", "--env"], headerOnlyEnv);
  expect(renewedSnippet.code === 0, `renewed snippet failed: ${renewedSnippet.stderr}`);
  const renewedSnippetEnv = JSON.parse(renewedSnippet.stdout).mcpServers.affine.env;
  expect(renewedSnippetEnv.AFFINE_COOKIE === "renewed-cookie", "snippet did not emit the selected credential");
  expect(!renewedSnippetEnv.AFFINE_HEADERS_JSON.includes("Authorization") && renewedSnippetEnv.AFFINE_HEADERS_JSON.includes("X-Tenant"), "snippet copied an auth header instead of canonical headers");

  const realtimeDoctor = await runCli(["doctor", "--json"], savedEnv);
  expect(realtimeDoctor.code !== 0, "doctor should fail when realtime root metadata is unavailable");
  const realtimeDoctorJson = JSON.parse(realtimeDoctor.stdout);
  expect(realtimeDoctorJson.checks.some(check => check.name === "realtime-root-read" && !check.ok), "doctor reported unavailable realtime root as healthy");

  const setupHome = path.join(tempRoot, "setup");
  const setupEnv = cleanEnvironment(setupHome, {
    AFFINE_BASE_URL: baseUrl, AFFINE_WORKSPACE_ID: "workspace-two", AFFINE_NATIVE_MCP_TOKEN: nativeToken,
  });
  const nativeSetup = await runCli(["setup", "--mode", "native", "--profile", "full", "--client", "codex", "--use-env"], setupEnv);
  expect(nativeSetup.code === 0, `native setup failed: ${nativeSetup.stderr}`);
  assert.equal(nativeSetup.stdout.trim(), "codex mcp add affine -- affine-mcp");
  expect(readConfig(setupHome).includes("AFFINE_MCP_MODE=native"), "setup did not save native mode");
  expect(!readConfig(setupHome).includes(nativeToken), "setup copied the environment token into saved config");
  expect(!nativeSetup.stdout.includes(nativeToken) && !nativeSetup.stderr.includes(nativeToken), "setup exposed the native token");

  const nativeSetupConfig = readConfig(setupHome);
  for (const override of ["NATIVE", "hybrid"]) {
    const incompatible = await runCli(["setup", "--mode", "native", "--client", "codex", "--use-env"], {
      ...setupEnv, AFFINE_MCP_MODE: override,
    });
    expect(incompatible.code !== 0, "setup accepted an incompatible environment mode");
    expect(incompatible.stderr.includes("AFFINE_MCP_MODE"), "setup omitted mode override guidance");
    expect(readConfig(setupHome) === nativeSetupConfig, "an incompatible mode changed saved setup");
  }
  const snapshotRestrictions = {
    AFFINE_ALLOWED_WORKSPACES: "workspace-two",
    AFFINE_ALLOWED_DOCUMENTS: "workspace-two/fixture-doc",
    AFFINE_ALLOWED_TOOLS: "native_search,native_read_document",
    AFFINE_DISABLED_GROUPS: "write,destructive",
    AFFINE_DISABLED_TOOLS: "native_read_document",
  };
  const nativeManualSnippet = await runCli(["snippet", "claude"], { ...setupEnv, ...snapshotRestrictions });
  expect(nativeManualSnippet.code === 0 && !nativeManualSnippet.stdout.includes(nativeToken), "default snippet exposed native credentials");
  assert.equal(JSON.parse(nativeManualSnippet.stdout).mcpServers.affine.env, undefined);

  const snapshot = await runCli(["snippet", "claude", "--env"], {
    ...setupEnv,
    ...snapshotRestrictions,
    AFFINE_COOKIE: "unrelated-synthetic-session-cookie",
    AFFINE_HEADERS_JSON: JSON.stringify({ "X-Tenant": "unrelated-synthetic-tenant" }),
  });
  expect(snapshot.code === 0, "native snippet --env failed");
  const snapshotEnv = JSON.parse(snapshot.stdout).mcpServers.affine.env;
  assert.deepEqual(snapshotEnv, {
    AFFINE_BASE_URL: baseUrl,
    AFFINE_MCP_MODE: "native",
    AFFINE_TOOL_PROFILE: "full",
    ...snapshotRestrictions,
    AFFINE_ALLOW_INSECURE_HTTP: "true",
    AFFINE_WORKSPACE_ID: "workspace-two",
    AFFINE_NATIVE_MCP_TOKEN: nativeToken,
  });
  expect(!snapshot.stderr.includes(nativeToken), "native snippet leaked the token outside its requested snapshot");
  const hybridSnapshot = await runCli(["snippet", "cursor", "--env"], {
    ...setupEnv, AFFINE_MCP_MODE: "hybrid", AFFINE_TOOL_PROFILE: "read_only",
    AFFINE_COOKIE: "synthetic-hybrid-cookie",
  });
  expect(hybridSnapshot.code === 0, "hybrid snippet --env failed");
  const hybridEnv = JSON.parse(hybridSnapshot.stdout).mcpServers.affine.env;
  assert.equal(hybridEnv.AFFINE_MCP_MODE, "hybrid");
  assert.equal(hybridEnv.AFFINE_TOOL_PROFILE, "read_only");
  assert.equal(hybridEnv.AFFINE_NATIVE_MCP_TOKEN, nativeToken);
  assert.equal(hybridEnv.AFFINE_COOKIE, "synthetic-hybrid-cookie");

  const nativeDoctor = await runCli(["doctor", "--json"], setupEnv);
  expect(nativeDoctor.code === 0, `native doctor failed: ${nativeDoctor.stdout}`);
  const nativeDoctorJson = JSON.parse(nativeDoctor.stdout);
  assert.equal(nativeDoctorJson.mode, "native");
  assert.equal(nativeDoctorJson.filter.enabledToolCount, 3);
  expect(nativeDoctorJson.checks.some(check => check.name === "native-mcp" && check.ok), "native doctor did not verify the MCP endpoint");
  expect(!nativeDoctorJson.checks.some(check => check.name === "graphql-auth"), "native doctor attempted GraphQL auth");
  assert.deepEqual(nativeCalls, [
    "initialize", "notifications/initialized", "tools/list",
    "initialize", "notifications/initialized", "tools/list",
  ]);
  const rerunSetup = await runCli(["setup", "--client", "cursor", "--use-env"], setupEnv);
  expect(rerunSetup.code === 0, "rerunning noninteractive setup must use the saved native mode");
  assert.equal(JSON.parse(rerunSetup.stdout).mcpServers.affine.command, "affine-mcp");
  expect(readConfig(setupHome).includes("AFFINE_MCP_MODE=native"), "rerunning setup changed the saved mode");
  expect(readConfig(setupHome).includes("SETUP_TOOL_PROFILE=full"), "rerunning setup changed the saved profile");
  expect(!rerunSetup.stdout.includes(nativeToken), "rerunning setup exposed the workspace token");
  const alternateLoopback = await runCli(["doctor", "--json"], {
    ...setupEnv, MCP_TRANSPORT: "http", AFFINE_MCP_HTTP_HOST: "127.0.0.9",
  });
  expect(alternateLoopback.code === 0, "doctor rejected a loopback bind accepted by HTTP startup");
  assert.ok(JSON.parse(alternateLoopback.stdout).checks.some(check => check.name === "http-exposure" && check.ok));
  const explicitRemote = await runCli(["doctor", "--json"], {
    ...setupEnv, MCP_TRANSPORT: "http", AFFINE_MCP_HTTP_HOST: "0.0.0.0",
    AFFINE_MCP_HTTP_ALLOW_UNAUTHENTICATED: "true",
  });
  expect(explicitRemote.code === 0, "doctor rejected an explicitly enabled bind accepted by HTTP startup");
  assert.match(JSON.parse(explicitRemote.stdout).checks.find(check => check.name === "http-exposure").detail, /unauthenticated/);
  const incompatibleOAuth = await runCli(["doctor", "--json"], {
    ...setupEnv, MCP_TRANSPORT: "http", AFFINE_MCP_AUTH_MODE: "oauth", AFFINE_MCP_HTTP_ALLOW_QUERY_TOKEN: "true",
  });
  expect(incompatibleOAuth.code !== 0, "doctor accepted OAuth with an incompatible HTTP flag");
  const exposure = JSON.parse(incompatibleOAuth.stdout).checks.find(check => check.name === "http-exposure");
  assert.equal(exposure.ok, false);
  assert.match(exposure.detail, /AFFINE_MCP_HTTP_ALLOW_QUERY_TOKEN/);

  const snapshotDoctor = await runCli(["doctor", "--json"],
    cleanEnvironment(path.join(tempRoot, "independent-native-client"), snapshotEnv));
  expect(snapshotDoctor.code === 0, "the explicit native snapshot did not work without the original environment and config");
  const snapshotStatus = JSON.parse(snapshotDoctor.stdout);
  assert.equal(snapshotStatus.mode, "native");
  assert.equal(snapshotStatus.filter.enabledToolCount, 1, "the snapshot widened the original client's tool surface");

  nativeAuthorized = false;
  const expiredNative = await runCli(["doctor", "--json"], setupEnv);
  nativeAuthorized = true;
  expect(expiredNative.code !== 0 && expiredNative.stdout.includes("expired"), "doctor omitted native credential renewal guidance");
  expect(!expiredNative.stdout.includes(nativeToken) && !expiredNative.stderr.includes(nativeToken), "doctor exposed the native token");

  accountExpired = true;
  const expiredAccount = await runCli(["doctor", "--json"], savedEnv);
  accountExpired = false;
  expect(expiredAccount.code !== 0 && expiredAccount.stdout.includes("affine-mcp login"), "doctor omitted account credential renewal guidance");
  expect(!expiredAccount.stdout.includes("synthetic-account-secret"), "doctor exposed raw auth detail");

  const syncFixture = new WebSocketServer({ server: upstream });
  const probedWorkspaces = [];
  const upstreamError = "synthetic upstream response detail";
  syncFixture.on("connection", peer => {
    peer.send('0{"sid":"doctor-fixture","upgrades":[],"pingInterval":25000,"pingTimeout":20000,"maxPayload":1000000}');
    peer.on("message", data => {
      const packet = data.toString();
      if (packet === "40") {
        peer.send('40{"sid":"doctor-socket"}');
        return;
      }
      const match = /^42(\d+)(\[.*)$/.exec(packet);
      if (!match) return;
      const [event, payload] = JSON.parse(match[2]);
      const ack = value => peer.send(`43${match[1]}${JSON.stringify([value])}`);
      if (event === "space:join-batch") {
        probedWorkspaces.push(...payload.spaces.map(space => space.spaceId));
        return lifecycleReadable
          ? ack({ data: { success: true, protocolVersion: payload.protocolVersion } })
          : ack({ error: { code: "WORKSPACE_SYNC_UNAVAILABLE", message: upstreamError } });
      }
      if (event === "space:load-doc") ack({ data: { missing: "AAA=", timestamp: 1 } });
    });
  });
  try {
    const syncEnv = cleanEnvironment(savedHome, { AFFINE_WS_CONNECT_TIMEOUT_MS: "500" });
    syncCompatibility = "0.27.5-beta.2";
    const unsupported = await runCli(["doctor", "--json"], syncEnv);
    expect(unsupported.code !== 0, "doctor should reject an unsupported sync version");
    const versionCheck = JSON.parse(unsupported.stdout).checks.find(check => check.name === "realtime-root-read");
    assert.deepEqual(versionCheck, {
      name: "realtime-root-read",
      ok: false,
      detail: "Upgrade the AFFiNE server to 0.27.5-beta.3 or later.",
      code: "sync_version_unsupported",
    });

    syncCompatibility = "0.27.5-beta.3";
    const lifecycle = await runCli(["doctor", "--json"], syncEnv);
    expect(lifecycle.code !== 0, "doctor should report a workspace lifecycle mismatch");
    const lifecycleCheck = JSON.parse(lifecycle.stdout).checks.find(check => check.name === "realtime-root-read");
    expect(lifecycleCheck?.code === "WORKSPACE_SYNC_UNAVAILABLE" && lifecycleCheck.detail.includes("AFFINE_WS_PROTOCOL_VERSION"), "doctor omitted the lifecycle diagnosis");
    expect(!lifecycle.stdout.includes(upstreamError) && !lifecycle.stderr.includes(upstreamError), "doctor exposed raw upstream detail");
    assert.deepEqual(probedWorkspaces, ["workspace-two"], "doctor should probe only the selected workspace");

    lifecycleReadable = true;
    const readOnly = await runCli(["doctor", "--json"], { ...syncEnv, AFFINE_WS_PROTOCOL_VERSION: "2" });
    const syncCheck = JSON.parse(readOnly.stdout).checks.find(check => check.name === "realtime-capabilities");
    expect(readOnly.code === 0 && syncCheck?.ok && /batch sync protocol 2.*Read-only/.test(syncCheck.detail),
      "doctor omitted the active sync capability");
  } finally {
    syncCompatibility = undefined;
    for (const peer of syncFixture.clients) peer.terminate();
    await new Promise(resolve => syncFixture.close(resolve));
  }

  const invalidProfileDoctor = await runCli(
    ["doctor", "--json"],
    cleanEnvironment(savedHome, { AFFINE_TOOL_PROFILE: "invalid-profile" }),
  );
  expect(invalidProfileDoctor.code !== 0, "doctor should reject an invalid tool profile");
  const invalidProfileJson = JSON.parse(invalidProfileDoctor.stdout);
  expect(invalidProfileJson.checks.some(check => check.name === "tool-filter" && !check.ok), "doctor reported an invalid tool profile as healthy");

  const unknownWorkspaceHome = path.join(tempRoot, "unknown-workspace");
  writeConfig(unknownWorkspaceHome, {
    AFFINE_BASE_URL: baseUrl,
    AFFINE_API_TOKEN: "example-unknown-workspace-token",
    AFFINE_WORKSPACE_ID: "workspace-missing",
  });
  const unknownWorkspaceDoctor = await runCli(["doctor", "--json"], cleanEnvironment(unknownWorkspaceHome));
  expect(unknownWorkspaceDoctor.code !== 0, "doctor should fail for an unknown default workspace");
  const unknownWorkspaceJson = JSON.parse(unknownWorkspaceDoctor.stdout);
  expect(unknownWorkspaceJson.checks.some(check => check.name === "workspace-membership" && !check.ok), "doctor reported an unknown default workspace as healthy");

  // Force a diagnostic larger than the pipe buffer. A failed check must
  // still deliver complete JSON before the CLI exits with status 1.
  const diagnosticHome = path.join(tempRoot, "piped-diagnostic");
  const longId = "Grüße文".repeat(52_000);
  writeConfig(diagnosticHome, { AFFINE_BASE_URL: baseUrl, AFFINE_WORKSPACE_ID: longId });
  const diagnostic = await runCli(["doctor", "--json"], cleanEnvironment(diagnosticHome));
  assert.equal(diagnostic.code, 1);
  const report = parsePipedJson("doctor --json", diagnostic.stdout);
  assert.equal(report.ok, false);
  expect(report.config.workspaceId === longId, "piped doctor output lost part of the configured value");

  const freshHome = path.join(tempRoot, "fresh-login");
  const retriedLogin = await runCli(
    ["login", "--url", baseUrl, "--force"],
    cleanEnvironment(freshHome),
    "9\n1\nonboarding@example.test\npassword\n1\n",
  );
  expect(retriedLogin.code === 0, `strict auth-method retry failed: ${retriedLogin.stderr}`);
  expect(
    retriedLogin.stderr.includes("Choose one of")
      && retriedLogin.stderr.includes("Selected workspace")
      && retriedLogin.stderr.includes("snippet codex"),
    "login retry/success guidance is missing",
  );
  expect(readConfig(freshHome).includes("AFFINE_WORKSPACE_ID=workspace-one"), "interactive login did not save the selected membership");

  const reusedUrl = await runCli(["login", "--force"], cleanEnvironment(freshHome),
    "\n1\nonboarding@example.test\npassword\n1\n");
  expect(reusedUrl.code === 0 && reusedUrl.stderr.includes(`Affine URL [${baseUrl}]`),
    `interactive re-login did not reuse the saved URL: ${reusedUrl.stderr}`);
  const beforeDiscoveryFailure = readConfig(freshHome);
  for (const mode of ["empty", "failure"]) {
    discoveryMode = mode;
    const failedLogin = await runCli(
      ["login", "--url", baseUrl, "--cookie-stdin", "--workspace-id", "workspace-one", "--force"],
      cleanEnvironment(freshHome), "replacement-cookie\n",
    );
    expect(failedLogin.code !== 0 && !failedLogin.stderr.includes("Saved to"), `${mode} discovery claimed successful login`);
    expect(readConfig(freshHome) === beforeDiscoveryFailure, `${mode} discovery overwrote saved credentials`);
  }
  discoveryMode = "success";

  const eofHome = path.join(tempRoot, "eof");
  const eof = await runCli(
    ["login", "--url", baseUrl, "--cookie-stdin", "--force"],
    cleanEnvironment(eofHome),
    "",
  );
  expect(eof.code !== 0 && eof.stderr.includes("Input ended"), "EOF should produce a readable cancellation");
  expect(!eof.stderr.includes("Saved to"), "EOF login must not claim success");

  console.log(JSON.stringify({
    ok: true,
    cases: [
      "workspaces --json fallback labels and URLs",
      "workspace switch membership and config preservation",
      "workspace URL normalization and different deployment safety",
      "workspace invalid selector and environment override safety",
      "selected-workspace doctor sync diagnostics and upstream detail redaction",
      "native and extended credential expiry diagnostics",
      "noninteractive native setup without credential persistence",
      "snippet snapshot warning",
      "isolated native and hybrid snapshots with resolved mode and profile",
      "strict auth-method retry",
      "complete piped diagnostics on failure",
      "piped login EOF recovery",
    ],
  }, null, 2));
} finally {
  await new Promise(resolve => upstream.close(resolve));
  rmSync(tempRoot, { recursive: true, force: true });
}
