#!/usr/bin/env node

import "./require-destructive-test-safety.mjs";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";

import * as Y from "yjs";

import { registerWorkspaceTools } from "../dist/tools/workspaces.js";

class ToolRegistry {
  tools = new Map();

  registerTool(name, definition, handler) {
    this.tools.set(name, { definition, handler });
  }
}

function parseTextContent(result) {
  const raw = result?.content?.[0]?.text;
  return raw ? JSON.parse(raw) : null;
}

function parseToolResult(result) {
  return result?.structuredContent ?? parseTextContent(result);
}

function encodedWorkspaceProfile(name, avatar) {
  const doc = new Y.Doc();
  const meta = doc.getMap("meta");
  if (name !== undefined) meta.set("name", name);
  if (avatar !== undefined) meta.set("avatar", avatar);
  return Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64");
}

function makeSocket() {
  return {
    disconnected: false,
    disconnect() {
      this.disconnected = true;
    },
  };
}

async function testListEnrichesProfilesBestEffort() {
  const originalBaseUrl = process.env.AFFINE_BASE_URL;
  process.env.AFFINE_BASE_URL = "https://affine.example/";
  try {
    const registry = new ToolRegistry();
    const socket = makeSocket();
    const joins = [];
    const loads = [];
    let connectionAuthCalls = 0;
    let connectCalls = 0;

    const gql = {
      endpoint: "https://api.example/graphql",
      async request(query) {
        assert.match(query, /workspaces \{ id public enableAi createdAt \}/);
        return {
          workspaces: [
            { id: "workspace-1", public: false, enableAi: true, createdAt: "2026-07-27T00:00:00.000Z" },
            { id: "workspace-2", public: true, enableAi: false, createdAt: "2026-07-26T00:00:00.000Z" },
          ],
        };
      },
      async getConnectionAuth() {
        connectionAuthCalls += 1;
        return {
          endpoint: "https://api.example/graphql",
          cookie: "session=value",
          bearer: "",
          headers: {},
        };
      },
    };

    registerWorkspaceTools(registry, gql, {
      async connectWorkspaceSocket(url, cookie, bearer) {
        connectCalls += 1;
        assert.equal(url, "wss://api.example");
        assert.equal(cookie, "session=value");
        assert.equal(bearer, "");
        return socket;
      },
      async joinWorkspace(_socket, workspaceId) {
        joins.push(workspaceId);
        if (workspaceId === "workspace-2") throw new Error("profile denied");
      },
      async loadDoc(_socket, workspaceId, docId) {
        loads.push({ workspaceId, docId });
        return { missing: encodedWorkspaceProfile("Product", "blob-avatar") };
      },
    });

    const listTool = registry.tools.get("list_workspaces");
    assert.ok(listTool, "list_workspaces must be registered");
    assert.ok(listTool.definition.inputSchema.includeProfile, "includeProfile input must be declared");

    const result = await listTool.handler({});
    assert.equal(result.isError, undefined);
    assert.deepEqual(parseTextContent(result), [
      {
        id: "workspace-1",
        public: false,
        enableAi: true,
        createdAt: "2026-07-27T00:00:00.000Z",
        name: "Product",
        avatar: "blob-avatar",
        url: "https://affine.example/workspace/workspace-1",
        profileStatus: "available",
      },
      {
        id: "workspace-2",
        public: true,
        enableAi: false,
        createdAt: "2026-07-26T00:00:00.000Z",
        name: null,
        avatar: null,
        url: "https://affine.example/workspace/workspace-2",
        profileStatus: "unavailable",
      },
    ]);
    assert.equal(connectionAuthCalls, 1);
    assert.equal(connectCalls, 1, "one socket must be reused for the full list");
    assert.deepEqual(joins, ["workspace-1", "workspace-2"]);
    assert.deepEqual(loads, [{ workspaceId: "workspace-1", docId: "workspace-1" }]);
    assert.equal(socket.disconnected, true, "the shared socket must always disconnect");
  } finally {
    if (originalBaseUrl === undefined) delete process.env.AFFINE_BASE_URL;
    else process.env.AFFINE_BASE_URL = originalBaseUrl;
  }
}

async function testListCanSkipProfileLoading() {
  const registry = new ToolRegistry();
  let connectionAuthCalls = 0;
  const gql = {
    endpoint: "https://affine.example/custom-graphql",
    async request() {
      return { workspaces: [{ id: "workspace-fast", public: false, enableAi: false, createdAt: "now" }] };
    },
    async getConnectionAuth() {
      connectionAuthCalls += 1;
      throw new Error("profile loading must be skipped");
    },
  };
  registerWorkspaceTools(registry, gql, {
    async connectWorkspaceSocket() {
      throw new Error("profile loading must be skipped");
    },
  });

  const result = parseTextContent(await registry.tools.get("list_workspaces").handler({ includeProfile: false }));
  assert.deepEqual(result, [{
    id: "workspace-fast",
    public: false,
    enableAi: false,
    createdAt: "now",
    name: null,
    avatar: null,
    url: "https://affine.example/workspace/workspace-fast",
    profileStatus: "skipped",
  }]);
  assert.equal(connectionAuthCalls, 0);
}

async function testGetWorkspaceUsesTheSameProfileContract() {
  const registry = new ToolRegistry();
  const socket = makeSocket();
  const requests = [];
  let realtimeAuthCalls = 0;
  const gql = {
    endpoint: "https://api.example/custom/graphql",
    baseUrl: "https://affine.example/tenant/",
    async request(query, variables) {
      requests.push({ query, variables });
      return {
        workspace: {
          id: "workspace-detail",
          public: false,
          enableAi: true,
          createdAt: "2026-07-27T00:00:00.000Z",
          permissions: { Workspace_Read: true, Workspace_CreateDoc: true },
        },
      };
    },
    async getConnectionAuth() {
      realtimeAuthCalls += 1;
      return { endpoint: this.endpoint, cookie: "", bearer: "token", headers: {} };
    },
  };
  registerWorkspaceTools(registry, gql, {
    async connectWorkspaceSocket() {
      return socket;
    },
    async joinWorkspace(_socket, workspaceId) {
      assert.equal(workspaceId, "workspace-detail");
    },
    async loadDoc(_socket, workspaceId, docId) {
      assert.equal(workspaceId, "workspace-detail");
      assert.equal(docId, "workspace-detail");
      return { missing: encodedWorkspaceProfile("Detailed Workspace", "") };
    },
  });

  const tool = registry.tools.get("get_workspace");
  const result = await tool.handler({ id: "workspace-detail" });
  assert.deepEqual(result.structuredContent, {
    id: "workspace-detail",
    public: false,
    enableAi: true,
    createdAt: "2026-07-27T00:00:00.000Z",
    permissions: { Workspace_Read: true, Workspace_CreateDoc: true },
    name: "Detailed Workspace",
    avatar: "",
    url: "https://affine.example/tenant/workspace/workspace-detail",
    profileStatus: "available",
  });
  assert.deepEqual(requests[0].variables, { id: "workspace-detail" });
  assert.equal(socket.disconnected, true);

  const skipped = await tool.handler({
    id: "workspace-detail",
    includeProfile: tool.definition.inputSchema.includeProfile.parse(false),
  });
  assert.deepEqual(skipped.structuredContent, {
    ...result.structuredContent,
    name: null,
    avatar: null,
    profileStatus: "skipped",
  });
  assert.deepEqual(requests[1].variables, { id: "workspace-detail" });
  assert.equal(realtimeAuthCalls, 1, "GraphQL-only workspace detail skips realtime auth");
}

async function testProfileFailuresDoNotHideGraphqlResults() {
  const registry = new ToolRegistry();
  let requestMode = "success";
  const gql = {
    endpoint: "https://affine.example/graphql",
    async request() {
      if (requestMode === "failure") throw new Error("GraphQL unavailable");
      return { workspaces: [{ id: "workspace-1", public: false, enableAi: true, createdAt: "now" }] };
    },
    async getConnectionAuth() {
      return { endpoint: this.endpoint, cookie: "", bearer: "", headers: {} };
    },
  };
  registerWorkspaceTools(registry, gql, {
    async connectWorkspaceSocket() {
      throw new Error("WebSocket unavailable");
    },
  });

  const degraded = await registry.tools.get("list_workspaces").handler({});
  assert.equal(degraded.isError, undefined);
  assert.equal(parseTextContent(degraded)[0].profileStatus, "unavailable");

  requestMode = "failure";
  const failed = await registry.tools.get("list_workspaces").handler({});
  assert.equal(failed.isError, true);
  assert.equal(failed.structuredContent.code, "workspace_list_failed");
  assert.match(failed.structuredContent.error, /GraphQL unavailable/);
}

async function testProfileBudgetPreservesAvailableInventoryAndClosesLateSockets() {
  const registry = new ToolRegistry();
  const socket = makeSocket();
  const lateSocket = makeSocket();
  const joined = [];
  let mode = "slow-profile";
  let resolveLate;
  const pendingSocket = new Promise(resolve => { resolveLate = resolve; });
  const gql = {
    endpoint: "https://affine.example/graphql",
    async request() {
      return { workspaces: ["first", "stalled", "last"].map(id => ({ id })) };
    },
    async getConnectionAuth() { return { endpoint: this.endpoint, cookie: "", bearer: "" }; },
  };
  registerWorkspaceTools(registry, gql, {
    profileBudgetMs: 20,
    async connectWorkspaceSocket() { return mode === "slow-profile" ? socket : pendingSocket; },
    async joinWorkspace(_socket, id) { joined.push(id); },
    async loadDoc(_socket, id) {
      if (id === "stalled") return new Promise(() => {});
      return { missing: encodedWorkspaceProfile("Available", "") };
    },
  });
  const list = registry.tools.get("list_workspaces").handler;
  const result = parseTextContent(await list({}));
  assert.deepEqual(result.map(({ profileStatus }) => profileStatus), ["available", "unavailable", "unavailable"]);
  assert.deepEqual(joined, ["first", "stalled"]);
  assert.equal(socket.disconnected, true);
  mode = "late-connection";
  assert.ok(parseTextContent(await list({})).every(item => item.profileStatus === "unavailable"));
  resolveLate(lateSocket);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(lateSocket.disconnected, true);
}

async function testWorkspaceCreationVerifiesInitialDocumentAndKeepsPartialIdentity() {
  const registry = new ToolRegistry();
  const state = new Map();
  const workspaceId = "workspace-fixture";
  const propertiesId = `db$${workspaceId}$docProperties`;
  let mode = "verified";
  let writes = 0;
  const sockets = [];
  const http = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const form = Buffer.concat(chunks);
    const body = form.toString("latin1");
    const start = body.indexOf("\r\n\r\n", body.indexOf('filename="init.yjs"')) + 4;
    state.set(workspaceId, form.subarray(start, body.lastIndexOf("\r\n--")).toString("base64"));
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({
      data: { createWorkspace: { id: workspaceId } },
      ...(mode === "partial-graphql" ? { errors: [{ message: "Workspace details unavailable" }] } : {}),
    }));
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  try {
    const endpoint = `http://127.0.0.1:${http.address().port}/graphql`;
    const gql = {
      endpoint,
      async getConnectionAuth() { return { endpoint, cookie: "", bearer: "", headers: {} }; },
      async request() { return { currentUser: { id: "fixture-creator" } }; },
    };
    registerWorkspaceTools(registry, gql, {
      async connectWorkspaceSocket() {
        const socket = makeSocket();
        sockets.push(socket);
        return socket;
      },
      async joinWorkspace() {},
      async loadDoc(_socket, _workspaceId, docId) {
        const missing = state.get(docId);
        return missing ? { missing } : { notFound: true };
      },
      async pushDocUpdate(_socket, _workspaceId, docId, update) {
        writes++;
        if (
          (mode === "discarded-page" && docId !== propertiesId)
          || (mode === "discarded-creator" && docId === propertiesId)
        ) return 1;
        state.set(docId, update);
        return 1;
      },
    });
    const create = registry.tools.get("create_workspace").handler;
    for (const scenario of ["discarded-page", "discarded-creator", "partial-graphql", "verified"]) {
      mode = scenario;
      state.clear();
      const before = writes;
      const result = parseToolResult(await create({ name: "Audit fixture" }));
      assert.equal(result.status, scenario === "verified" ? "success" : "partial");
      assert.equal(result.workspaceId, workspaceId);
      assert.equal(typeof result.firstDocId, "string");
      if (scenario === "partial-graphql") assert.equal(writes, before, "a GraphQL partial result must not trigger follow-up writes");
      if (scenario !== "verified") assert.match(result.recoveryGuidance, /do not call create_workspace again/);
    }
    assert.equal(sockets.length, 3);
    assert.ok(sockets.every(socket => socket.disconnected));
  } finally {
    http.closeAllConnections();
    await new Promise(resolve => http.close(resolve));
  }
}

await testListEnrichesProfilesBestEffort();
await testListCanSkipProfileLoading();
await testGetWorkspaceUsesTheSameProfileContract();
await testProfileFailuresDoNotHideGraphqlResults();
await testProfileBudgetPreservesAvailableInventoryAndClosesLateSockets();
await testWorkspaceCreationVerifiesInitialDocumentAndKeepsPartialIdentity();
console.log("Workspace discovery tests passed");
