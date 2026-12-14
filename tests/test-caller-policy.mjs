import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { SignJWT, exportJWK, generateKeyPair } from "jose";

import { loadCallerPolicies } from "../src/callerPolicy.ts";
import { startHttpMcpServer } from "../src/sse.ts";

const key = "AFFINE_CALLER_POLICIES_JSON";
const validRule = { subject: "case-sensitive-caller", tools: ["get_doc"] };
assert.equal(loadCallerPolicies({}, "bearer"), undefined);
for (const raw of [
  "", "{", "{}", "[]",
  JSON.stringify([{ subject: "x" }]),
  JSON.stringify([{ subject: "x", tool: ["get_doc"] }]),
  JSON.stringify([{ subject: "x", tools: [] }]),
  JSON.stringify([{ subject: "x", tools: ["get_doc,read_doc"] }]),
  JSON.stringify([{ subject: "x", tools: ["unknown_tool"] }]),
  JSON.stringify([{ subject: "x", workspaces: ["workspace-a"], documents: ["workspace-b/doc-a"] }]),
  JSON.stringify([validRule, validRule]),
]) {
  assert.throws(() => loadCallerPolicies({ [key]: raw }, "oauth"), /AFFINE_CALLER_POLICIES_JSON/);
}
assert.throws(() => loadCallerPolicies({ [key]: JSON.stringify([validRule]) }, "bearer"), /requires OAuth/);

const projectDir = fileURLToPath(new URL("..", import.meta.url));
const configHome = await mkdtemp(join(tmpdir(), "affine-caller-test-"));
const publicBaseUrl = "http://127.0.0.1:32123";
const serviceToken = "synthetic-affine-service-token";
const keys = await generateKeyPair("RS256");
const jwk = { ...(await exportJWK(keys.publicKey)), kid: "caller-policy-test", alg: "RS256" };
const backendCalls = [];

function json(res, data) {
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(data));
}

const upstream = createServer(async (req, res) => {
  if (req.url === "/.well-known/oauth-authorization-server" || req.url === "/.well-known/openid-configuration") {
    json(res, {
      issuer,
      authorization_endpoint: `${issuer}/authorize`,
      token_endpoint: `${issuer}/token`,
      jwks_uri: `${issuer}/jwks`,
      response_types_supported: ["code"],
    });
  } else if (req.url === "/jwks") {
    json(res, { keys: [jwk] });
  } else if (req.url === "/graphql") {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const { variables } = JSON.parse(Buffer.concat(chunks).toString());
    backendCalls.push({ ...variables, authorization: req.headers.authorization });
    json(res, {
      data: { workspace: { doc: { id: variables.docId, workspaceId: variables.workspaceId } } },
    });
  } else {
    res.writeHead(404).end();
  }
});
upstream.listen(0, "127.0.0.1");
await once(upstream, "listening");
const issuer = `http://127.0.0.1:${upstream.address().port}`;

function mintToken(subject, nonce, scope = "mcp") {
  const token = new SignJWT({ scope, client_id: "caller-alpha" })
    .setProtectedHeader({ alg: "RS256", kid: jwk.kid })
    .setIssuer(issuer)
    .setAudience(`${publicBaseUrl}/mcp`)
    .setJti(nonce)
    .setExpirationTime("2m");
  return (subject === undefined ? token : token.setSubject(subject)).sign(keys.privateKey);
}

const environment = Object.fromEntries(Object.entries(process.env)
  .filter(([name]) => !name.startsWith("AFFINE_") && name !== "NODE_OPTIONS"));
const server = spawn(process.execPath, ["dist/index.js"], {
  cwd: projectDir,
  env: {
    ...environment,
    XDG_CONFIG_HOME: configHome,
    MCP_TRANSPORT: "http",
    PORT: "0",
    AFFINE_BASE_URL: issuer,
    AFFINE_API_TOKEN: serviceToken,
    AFFINE_WORKSPACE_ID: "workspace-a",
    AFFINE_MCP_AUTH_MODE: "oauth",
    AFFINE_MCP_PUBLIC_BASE_URL: publicBaseUrl,
    AFFINE_OAUTH_ISSUER_URL: issuer,
    AFFINE_ALLOWED_WORKSPACES: "workspace-a,workspace-b",
    AFFINE_ALLOWED_DOCUMENTS: "workspace-a/doc-a,workspace-b/doc-b",
    AFFINE_ALLOWED_TOOLS: "get_capabilities,get_doc,read_doc",
    [key]: JSON.stringify([
      {
        subject: "caller-alpha",
        tools: ["get_capabilities", "get_doc", "edit_block_text"],
        workspaces: ["workspace-a", "workspace-c"],
        documents: ["workspace-a/doc-a", "workspace-a/doc-extra", "workspace-c/doc-c"],
      },
      {
        subject: "caller-beta",
        tools: ["get_capabilities", "get_doc", "read_doc"],
        documents: ["workspace-b/doc-b"],
      },
    ]),
  },
  stdio: ["ignore", "ignore", "pipe"],
});
const serverExit = once(server, "exit");

function waitForServer() {
  return new Promise((resolve, reject) => {
    let log = "";
    const timeout = setTimeout(() => reject(new Error(`Server did not start\n${log}`)), 10_000);
    server.once("exit", () => {
      clearTimeout(timeout);
      reject(new Error(`Server exited before listening\n${log}`));
    });
    server.stderr.on("data", chunk => {
      log += chunk;
      const match = /MCP server listening on 127\.0\.0\.1:(\d+)/u.exec(log);
      if (match) {
        clearTimeout(timeout);
        resolve(`http://127.0.0.1:${match[1]}`);
      }
    });
  });
}

const authorize = token => ({ Authorization: `Bearer ${token}` });
const initialize = {
  jsonrpc: "2.0", method: "initialize", id: 1,
  params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "caller-test", version: "1" } },
};
const ping = { jsonrpc: "2.0", method: "ping", id: 2 };
const activeClients = [];
let legacyReader;
let defaultHttp;

try {
  const baseUrl = await waitForServer();
  const endpoint = new URL("/mcp", baseUrl);
  const [alphaToken, renewedAlpha, betaToken, unknownToken, noSubjectToken, wrongScope] = await Promise.all([
    mintToken("caller-alpha", "alpha-1"), mintToken("caller-alpha", "alpha-2"),
    mintToken("caller-beta", "beta"), mintToken("Caller-Alpha", "unknown"),
    mintToken(undefined, "missing"), mintToken("caller-alpha", "wrong-scope", "unrelated"),
  ]);

  async function callHttp(path, token, method, payload, headers = {}, origin = baseUrl) {
    return await fetch(new URL(path, origin), {
      method,
      headers: {
        ...authorize(token),
        Accept: "application/json, text/event-stream",
        ...(payload ? { "Content-Type": "application/json" } : {}),
        ...headers,
      },
      ...(payload ? { body: JSON.stringify(payload) } : {}),
      signal: AbortSignal.timeout(5_000),
    });
  }

  async function connect(token) {
    const transport = new StreamableHTTPClientTransport(endpoint, { requestInit: { headers: authorize(token) } });
    const client = new Client({ name: "caller-test", version: "1" });
    activeClients.push(client);
    await client.connect(transport);
    return { client, sessionId: transport.sessionId };
  }

  for (const token of [unknownToken, noSubjectToken, wrongScope]) {
    const response = await callHttp("/mcp", token, "POST", initialize, { "X-Caller-Subject": "caller-alpha" });
    assert.equal(response.status, 403, "missing subject, unknown subject or wrong scope cannot initialize");
    assert.equal(response.headers.get("mcp-session-id"), null);
    await response.body.cancel();
  }

  const [alpha, beta] = await Promise.all([connect(alphaToken), connect(betaToken)]);
  const tools = async ({ client }) => (await client.listTools()).tools.map(tool => tool.name).sort();
  assert.deepEqual(await tools(alpha), ["get_capabilities", "get_doc"]);
  assert.deepEqual(await tools(beta), ["get_capabilities", "get_doc", "read_doc"]);
  for (const connection of [alpha, beta]) {
    const capabilities = await connection.client.callTool({ name: "get_capabilities", arguments: {} });
    assert.deepEqual(capabilities.structuredContent.server.effective.enabledTools.sort(), await tools(connection));
  }
  const getDoc = (client, args) => client.callTool({ name: "get_doc", arguments: args });
  assert.equal((await getDoc(alpha.client, { docId: "doc-a" })).structuredContent.id, "doc-a");
  assert.equal((await getDoc(beta.client, { workspaceId: "workspace-b", docId: "doc-b" })).structuredContent.id, "doc-b");
  for (const [client, args] of [
    [alpha.client, { workspaceId: "workspace-b", docId: "doc-b" }],
    [alpha.client, { docId: "doc-extra" }],
    [alpha.client, { workspaceId: "workspace-c", docId: "doc-c" }],
    [beta.client, { docId: "doc-a" }],
  ]) {
    const result = await getDoc(client, args);
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.code, "access_denied");
  }
  assert.deepEqual(backendCalls, [
    { workspaceId: "workspace-a", docId: "doc-a", authorization: `Bearer ${serviceToken}` },
    { workspaceId: "workspace-b", docId: "doc-b", authorization: `Bearer ${serviceToken}` },
  ], "only authorized document calls reach AFFiNE with the service credential");

  assert.ok(alpha.sessionId, "streamable transport initializes a session");
  const alphaSession = { "mcp-session-id": alpha.sessionId };
  for (const method of ["GET", "POST", "DELETE"]) {
    const response = await callHttp("/mcp", betaToken, method, method === "POST" ? ping : undefined, alphaSession);
    assert.equal(response.status, 404, `another caller cannot ${method} the session`);
    assert.equal((await response.json()).error.message, "Session not found");
  }
  const resumed = await callHttp("/mcp", renewedAlpha, "POST", ping, alphaSession);
  assert.equal(resumed.status, 200, "a refreshed token with the same subject can use the session");
  await resumed.body.cancel();

  const legacy = await callHttp("/sse", alphaToken, "GET");
  assert.equal(legacy.status, 200);
  legacyReader = legacy.body.getReader();
  const decoder = new TextDecoder();
  let event = "";
  while (!event.includes("\n\n")) {
    const chunk = await legacyReader.read();
    assert.equal(chunk.done, false, "legacy stream remains open through the endpoint event");
    event += decoder.decode(chunk.value, { stream: true });
  }
  const messagesPath = /^data: (\/messages\?sessionId=.+)$/mu.exec(event)?.[1].trim();
  assert.ok(messagesPath, "legacy transport sends its messages endpoint");
  const wrongLegacy = await callHttp(messagesPath, betaToken, "POST", initialize);
  assert.equal(wrongLegacy.status, 404, "legacy messages are bound to the original subject");
  assert.equal((await wrongLegacy.json()).error.message, "Session not found");
  const missingLegacy = await callHttp("/messages?sessionId=nonexistent", betaToken, "POST", initialize);
  assert.equal(missingLegacy.status, 404, "missing and inaccessible legacy sessions share a response");
  assert.equal((await missingLegacy.json()).error.message, "Session not found");
  const sameLegacy = await callHttp(messagesPath, renewedAlpha, "POST", initialize);
  assert.equal(sameLegacy.status, 202);
  await sameLegacy.body.cancel();

  defaultHttp = await startHttpMcpServer(async () => new McpServer({ name: "unscoped-oauth", version: "1" }), {
    authMode: "oauth",
    publicBaseUrl,
    oauthIssuerUrl: issuer,
    oauthScopes: ["mcp"],
    oauthClockSkewSeconds: 60,
    http: { host: "127.0.0.1", port: 0, allowedOrigins: [], allowAllOrigins: false },
  });
  const unscoped = `http://127.0.0.1:${defaultHttp.port}`;
  const subjectless = await callHttp("/mcp", noSubjectToken, "POST", initialize, {}, unscoped);
  assert.equal(subjectless.status, 200, "default OAuth supports a token without sub");
  const subjectlessSession = { "mcp-session-id": subjectless.headers.get("mcp-session-id") };
  assert.ok(subjectlessSession["mcp-session-id"]);
  await subjectless.body.cancel();
  const otherSubjectlessToken = await mintToken(undefined, "distinct-token-same-client");
  const mismatched = await callHttp("/mcp", otherSubjectlessToken, "POST", ping, subjectlessSession, unscoped);
  assert.equal(mismatched.status, 404, "another token without sub cannot take over the session");
  await mismatched.body.cancel();
  const originalToken = await callHttp("/mcp", noSubjectToken, "POST", ping, subjectlessSession, unscoped);
  assert.equal(originalToken.status, 200, "the exact authenticated token still owns the session");
  await originalToken.body.cancel();
} finally {
  await legacyReader?.cancel().catch(() => {});
  await Promise.all(activeClients.map(client => client.close().catch(() => {})));
  await defaultHttp?.close("Default OAuth test shutdown");
  server.kill("SIGTERM");
  await serverExit;
  upstream.closeAllConnections();
  await new Promise(resolve => upstream.close(resolve));
  await rm(configHome, { recursive: true, force: true });
}

console.log("OAuth caller policy and session separation tests passed.");
