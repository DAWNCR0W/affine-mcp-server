#!/usr/bin/env node
import "./require-destructive-test-safety.mjs";

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { fetch as undiciFetch } from "undici";
import nodeFetch from "node-fetch";

import { loginWithPassword } from "../dist/auth.js";
import { GraphQLClient, GraphQLResponseError } from "../dist/graphqlClient.js";
import {
  fetchResponseBody,
  MAX_HTTP_RESPONSE_BYTES,
} from "../dist/util/httpResponse.js";
import { registerWorkspaceTools } from "../dist/tools/workspaces.js";

class ToolRegistry {
  tools = new Map();

  registerTool(name, _definition, handler) {
    this.tools.set(name, handler);
  }
}

function parseToolResult(result) {
  return result?.structuredContent ?? JSON.parse(result?.content?.[0]?.text || "null");
}

async function startResponseServer() {
  let redirectedRequests = 0;
  const workspaceActorCookies = [];
  const graphqlResponses = new Map([
    ["/graphql-null-data", { data: null }],
    ["/graphql-null-errors", { data: {}, errors: null }],
    ["/graphql-error-with-data", {
      data: { update: true },
      errors: [{ message: "Session check failed", extensions: { code: "BAD_REQUEST", name: "SESSION_EXPIRED" } }],
    }],
    ["/graphql-unavailable-index", {
      errors: [{
        message: "Search provider unavailable",
        extensions: { name: "", code: "SEARCH_PROVIDER_NOT_FOUND" },
      }],
    }],
    ["/graphql-ok", { data: {} }],
  ]);
  const server = createServer(async (request, response) => {
    for await (const _chunk of request) {
      // Consume request bodies so multipart callers can finish cleanly.
    }

    if (request.url === "/redirect" || request.url === "/redirect/api/auth/sign-in") {
      response.writeHead(307, { Location: "/redirected-graphql" }).end();
      return;
    }
    if (request.url === "/redirected-graphql") {
      redirectedRequests += 1;
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ data: { currentUser: { name: "Fixture", email: "user@example.test" }, workspaces: [] } }));
      return;
    }
    if (graphqlResponses.has(request.url)) {
      response.writeHead(200, { "Content-Type": "application/graphql-response+json" });
      response.end(JSON.stringify(graphqlResponses.get(request.url)));
      return;
    }
    if (request.url === "/workspace-actor") {
      workspaceActorCookies.push(request.headers.cookie);
      const data = request.headers["content-type"]?.startsWith("multipart/form-data")
        ? { createWorkspace: { id: "fixture-workspace" } }
        : { currentUser: { id: "fixture-creator" } };
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ data }));
      return;
    }
    if (request.url === "/denied/api/auth/sign-in") {
      response.writeHead(401, { "Content-Type": "text/plain" });
      response.end("Sign-in rejected: fake-input-that-must-not-be-echoed");
      return;
    }
    if (request.url === "/invalid/api/auth/sign-in") {
      response.writeHead(200, { "Set-Cookie": ["bad-cookie", "invalid=; Max-Age=0"] });
      response.end("{}");
      return;
    }
    if (request.url === "/workspace-redirect") {
      response.writeHead(303, { Location: "/redirected-graphql" }).end();
      return;
    }
    if (request.url === "/workspace-empty-errors" || request.url === "/workspace-invalid-errors") {
      const errors = request.url === "/workspace-empty-errors" ? [] : [{ message: " " }];
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ data: { createWorkspace: { id: "fixture-workspace" } }, errors }));
      return;
    }
    if (request.url === "/ok") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end('{"ok":true}');
      return;
    }
    if (request.url === "/streamed") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.write("x".repeat(96));
      response.end("x".repeat(96));
      return;
    }
    if (request.url === "/at-limit") {
      response.writeHead(200, {
        "Content-Length": "128",
        "Content-Type": "text/plain",
      });
      response.end("x".repeat(128));
      return;
    }
    if (request.url === "/slow") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.flushHeaders();
      server.emit("slow-response");
      const timer = setTimeout(() => response.end('{"ok":true}'), 500);
      response.once("close", () => clearTimeout(timer));
      return;
    }

    response.writeHead(200, {
      "Content-Length": String(MAX_HTTP_RESPONSE_BYTES + 1),
      "Content-Type": "application/json",
    });
    response.end("{}");
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    workspaceActorCookies,
    redirectedRequests: () => redirectedRequests,
    waitForSlowResponse: () => once(server, "slow-response"),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function testSharedReader(baseUrl, fetcher, label) {
  const ok = await fetchResponseBody(
    signal => fetcher(`${baseUrl}/ok`, { signal }),
    { label, maxResponseBytes: 128, timeoutMs: 1_000 },
  );
  assert.equal(ok.body, '{"ok":true}');

  const atLimit = await fetchResponseBody(
    signal => fetcher(`${baseUrl}/at-limit`, { signal }),
    { label, maxResponseBytes: 128, timeoutMs: 1_000 },
  );
  assert.equal(Buffer.byteLength(atLimit.body), 128);

  await assert.rejects(
    fetchResponseBody(
      signal => fetcher(`${baseUrl}/declared`, { signal }),
      { label, maxResponseBytes: 128, timeoutMs: 1_000 },
    ),
    /declared 16777217 bytes; the configured limit is 128 bytes/,
  );
  await assert.rejects(
    fetchResponseBody(
      signal => fetcher(`${baseUrl}/streamed`, { signal }),
      { label, maxResponseBytes: 128, timeoutMs: 1_000 },
    ),
    /exceeded the configured limit of 128 bytes/,
  );
  await assert.rejects(
    fetchResponseBody(
      signal => fetcher(`${baseUrl}/slow`, { signal }),
      { label, maxResponseBytes: 128, timeoutMs: 50 },
    ),
    new RegExp(`${label} timed out after 50ms`),
  );
}

async function testCallersRejectDeclaredOversize(baseUrl) {
  const client = new GraphQLClient({ endpoint: `${baseUrl}/graphql` });
  await assert.rejects(
    client.request("query { __typename }"),
    /GraphQL request response declared 16777217 bytes/,
  );

  await assert.rejects(
    loginWithPassword(baseUrl, "user@example.test", "not-a-secret"),
    /Sign-in request response declared 16777217 bytes/,
  );

  const registry = new ToolRegistry();
  const gql = {
    endpoint: `${baseUrl}/workspace`,
    async request(query) {
      assert.match(query, /currentUser/);
      return { currentUser: { id: "response-safety-creator" } };
    },
    async getConnectionAuth() {
      return {
        bearer: "",
        cookie: "",
        endpoint: this.endpoint,
        headers: {},
      };
    },
  };
  let initializationAttempts = 0;
  registerWorkspaceTools(registry, gql, {
    async connectWorkspaceSocket() {
      initializationAttempts += 1;
      throw new Error("Fixture realtime service unavailable");
    },
  });
  const create = () => registry.tools.get("create_workspace")({ name: "Response Safety" });
  const result = await create();
  const payload = parseToolResult(result);
  assert.equal(result.isError, true);
  assert.match(payload.error, /Workspace creation request response declared 16777217 bytes/);

  gql.endpoint = `${baseUrl}/workspace-redirect`;
  const redirected = await create();
  assert.equal(redirected.isError, true);
  assert.match(parseToolResult(redirected).error, /HTTP 303 redirect/);

  gql.endpoint = `${baseUrl}/workspace-invalid-errors`;
  const malformed = await create();
  assert.equal(malformed.isError, true);
  assert.match(parseToolResult(malformed).error, /invalid GraphQL errors/);
  assert.equal(initializationAttempts, 0, "redirected and malformed responses cannot trigger workspace sync");

  gql.endpoint = `${baseUrl}/workspace-empty-errors`;
  const created = await create();
  assert.notEqual(created.isError, true);
  assert.equal(parseToolResult(created).workspaceId, "fixture-workspace");
  assert.equal(initializationAttempts, 1, "an empty GraphQL errors array permits workspace sync");
}

const server = await startResponseServer();
try {
  const client = new GraphQLClient({ endpoint: `${server.baseUrl}/redirect` });
  await assert.rejects(client.request("query { __typename }"), /GraphQL endpoint returned redirect 307/);
  await assert.rejects(
    promisify(execFile)(process.execPath, [fileURLToPath(new URL("../dist/index.js", import.meta.url)), "status", "--json"], {
      timeout: 5_000,
      env: {
        ...process.env,
        XDG_CONFIG_HOME: `/tmp/affine-mcp-http-response-${process.pid}`,
        AFFINE_BASE_URL: server.baseUrl,
        AFFINE_GRAPHQL_PATH: "/redirect",
        AFFINE_API_TOKEN: "example-test-token",
      },
    }),
    (error) => error.code === 1 && /HTTP 307/.test(error.stderr),
  );
  assert.equal(server.redirectedRequests(), 0, "runtime and CLI must use the configured endpoint");
  await assert.rejects(
    loginWithPassword(`${server.baseUrl}/redirect`, "fixture@example.test", "fixture-password", { "X-Tenant": "fixture" }),
    /Sign-in request returned an HTTP 307 redirect/,
  );
  assert.equal(server.redirectedRequests(), 0, "sign-in must use the configured endpoint");
  await testSharedReader(server.baseUrl, undiciFetch, "Undici request");
  await testSharedReader(server.baseUrl, nodeFetch, "node-fetch request");
  await testCallersRejectDeclaredOversize(server.baseUrl);
  for (const [path, error] of [
    ["/graphql-null-data", /missing or invalid data/],
    ["/graphql-null-errors", /invalid errors/],
    ["/graphql-error-with-data", { code: "auth_required" }],
  ]) {
    const client = new GraphQLClient({ endpoint: server.baseUrl + path });
    await assert.rejects(client.request("query { __typename }"), error);
  }

  let resolveAuth;
  let authCalls = 0;
  const cancellable = new GraphQLClient({
    endpoint: server.baseUrl + "/graphql-ok",
    authProvider() {
      authCalls++;
      return new Promise(resolve => { resolveAuth = resolve; });
    },
  });
  const controller = new AbortController();
  const cancelled = cancellable.request("query { __typename }", undefined, controller.signal);
  const concurrent = cancellable.request("query { __typename }");
  controller.abort(new Error("Cancelled without cancelling shared authentication"));
  await assert.rejects(cancelled, /Cancelled without cancelling shared authentication/);
  resolveAuth({ kind: "none" });
  assert.deepEqual(await concurrent, {});
  assert.equal(authCalls, 1);

  const typedErrorClient = new GraphQLClient({ endpoint: server.baseUrl + "/graphql-unavailable-index" });
  await assert.rejects(typedErrorClient.request("query { __typename }"), error =>
    error instanceof GraphQLResponseError && error.identifier === "SEARCH_PROVIDER_NOT_FOUND");

  const slowClient = new GraphQLClient({ endpoint: server.baseUrl + "/slow" });
  const responseStarted = server.waitForSlowResponse();
  const requestAbort = new AbortController();
  const slowRequest = slowClient.request("query { __typename }", undefined, requestAbort.signal);
  await responseStarted;
  const cancelReason = new Error("Cancelled while consuming the GraphQL response");
  requestAbort.abort(cancelReason);
  await assert.rejects(slowRequest, error => error === cancelReason);

  const actorClient = new GraphQLClient({
    endpoint: server.baseUrl + "/workspace-actor",
    headers: { Cookie: "session=initial" },
  });
  const getConnection = actorClient.getConnectionAuth.bind(actorClient);
  actorClient.getConnectionAuth = async () => {
    const connection = await getConnection();
    actorClient.setCookie("session=changed");
    return connection;
  };
  const actorRegistry = new ToolRegistry();
  let realtimeCookie;
  registerWorkspaceTools(actorRegistry, actorClient, {
    async connectWorkspaceSocket(_url, cookie) {
      realtimeCookie = cookie;
      throw new Error("Fixture stops before realtime initialization");
    },
  });
  const created = await actorRegistry.tools.get("create_workspace")({ name: "Actor fixture" });
  assert.equal(parseToolResult(created).status, "partial");
  assert.deepEqual(server.workspaceActorCookies, ["session=initial", "session=initial"]);
  assert.equal(realtimeCookie, "session=initial");

  await assert.rejects(loginWithPassword(
    server.baseUrl + "/denied", "fixture@example.test", "fake-input-that-must-not-be-echoed",
  ), { message: "Sign-in failed: HTTP 401" });
  await assert.rejects(loginWithPassword(
    server.baseUrl + "/invalid", "fixture@example.test", "fixture-password",
  ), /no usable cookies/i);
  assert.equal(server.redirectedRequests(), 0, "workspace creation must use the configured endpoint");
} finally {
  await server.close();
}

console.log("HTTP response safety tests passed");
