import "./nodeRuntime.js";
import { createHash, randomUUID } from "node:crypto";
import { registerAuditTools } from "./tools/audit.js";
import { registerSemanticTools } from "./tools/semantic.js";
import { registerBackupTools } from "./tools/backup.js";
import { registerIntegrationTools } from "./tools/integrations.js";
import { registerPatchTools } from "./tools/patch.js";
import { registerOperationTools } from "./tools/operations.js";
import { registerSnapshotTools } from "./tools/snapshots.js";
import { createOperationRegistry } from "./operations.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { CONFIG_FILE, loadConfig, type ServerConfig, VERSION } from "./config.js";
import { GraphQLClient } from "./graphqlClient.js";
import { registerWorkspaceTools } from "./tools/workspaces.js";
import { registerDocTools } from "./tools/docs.js";
import { registerCommentTools } from "./tools/comments.js";
import { registerHistoryTools } from "./tools/history.js";
import { registerUserTools } from "./tools/user.js";
import { registerUserCRUDTools } from "./tools/userCRUD.js";
import { loadBlobDownloadConfig, registerBlobTools } from "./tools/blobStorage.js";
import { registerNotificationTools } from "./tools/notifications.js";
import { AuthSession } from "./authSession.js";
import { registerAuthTools } from "./tools/auth.js";
import { registerOrganizeTools } from "./tools/organize.js";
import { registerPropertyTools } from "./tools/properties.js";
import { registerIconTools } from "./tools/icons.js";
import { runCli } from "./cli.js";
import { startHttpMcpServer } from "./sse.js";
import { existsSync } from "fs";
import { registerNativeTools } from "./tools/native.js";
import { registerSearchTools } from "./tools/search.js";
import { resolveNativeMcpConfig } from "./nativeMcp.js";
import type { AccessPolicy } from "./callerPolicy.js";
import { createEffectiveToolFilter, toolAnnotationsFor } from "./toolSurface.js";
import { toolOutputSchemaFor } from "./toolOutputSchemas.js";
import { coordinateTool } from "./toolCoordination.js";
import { stripSchemaDialect, ToolFailure, withToolErrors } from "./util/mcp.js";
import { resolveConfiguredAuth, withoutAuthenticationHeaders } from "./util/configuredAuth.js";
import {
  assertOAuthServiceWritePolicy,
} from "./oauthServicePolicy.js";

// CLI commands: affine-mcp login|status|logout|version
const rawArgs = process.argv.slice(2);
const cliArgs = rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs;
const subcommand = cliArgs[0];
if (subcommand === "--version" || subcommand === "-v" || subcommand === "version") {
  console.log(VERSION);
  process.exit(0);
}
if (subcommand === "--help" || subcommand === "-h") {
  await runCli("help");
  process.exit(0);
}
if (subcommand) {
  const handled = await runCli(subcommand, cliArgs.slice(1));
  if (!handled) {
    console.error(`Unknown command: ${subcommand}`);
    await runCli("help");
    process.exit(1);
  }
  process.exit(0);
}

// MCP server mode (default)
function loadServerConfig(): ServerConfig {
  try {
    return loadConfig();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[affine-mcp] Invalid configuration: ${message}`);
    process.exit(1);
  }
}
const config = loadServerConfig();
const useHttpTransport = config.transportMode === "http";

// OAuth callers share one AFFiNE service credential. Default that deployment
// model to read-only unless operators explicitly enable both a write-capable
// profile and the service-write acknowledgement.
const toolFilter = createEffectiveToolFilter(config);
const nativeOnly = toolFilter.mode === "native";
const nativeDefaults = {
  baseUrl: config.baseUrl,
  workspaceId: config.defaultWorkspaceId,
  token: config.nativeMcpToken,
  allowInsecureHttp: config.allowInsecureHttp,
};
if (toolFilter.mode !== "extended") resolveNativeMcpConfig(nativeDefaults);
if (!useHttpTransport && process.env.AFFINE_CALLER_POLICIES_JSON !== undefined) {
  throw new Error("AFFINE_CALLER_POLICIES_JSON requires HTTP OAuth caller authentication.");
}
const blobDownloadConfig = loadBlobDownloadConfig(process.env, {
  profile: toolFilter.profile,
  disabledGroups: toolFilter.disabledGroups,
  oauthServiceWritesAllowed: config.authMode !== "oauth" || config.oauthAllowServiceWrites,
});

if (config.authMode === "oauth" && !useHttpTransport) {
  throw new Error("AFFINE_MCP_AUTH_MODE=oauth requires MCP_TRANSPORT=http (or streamable/sse).");
}
if (config.authMode === "oauth" && config.loginAtStart === "sync") {
  console.error("[affine-mcp] AFFINE_LOGIN_AT_START is ignored when AFFINE_MCP_AUTH_MODE=oauth.");
}

const loginMode = config.authMode === "oauth" ? "async" : config.loginAtStart;

const configuredAuth = resolveConfiguredAuth(config);
const sessionBearer = configuredAuth.apiToken;
const sessionCookie = configuredAuth.cookie;
const authSession = new AuthSession({
  baseUrl: config.baseUrl,
  bearer: sessionBearer,
  cookie: sessionCookie,
  email: sessionBearer || sessionCookie ? undefined : configuredAuth.email,
  password: sessionBearer || sessionCookie ? undefined : configuredAuth.password,
  headers: configuredAuth.headers,
});

if (!nativeOnly && config.authMode === "oauth" && !authSession.hasConfiguredAuth) {
  throw new Error(
    "AFFINE_MCP_AUTH_MODE=oauth requires AFFiNE backend service credentials. " +
    "Set AFFINE_EMAIL and AFFINE_PASSWORD, AFFINE_COOKIE, or a compatible AFFINE_API_TOKEN.",
  );
}

// The process-scoped AuthSession owns credentials after configuration is loaded.
config.email = undefined;
config.password = undefined;

// Startup diagnostics (visible in Claude Code MCP server logs via stderr)
console.error(`[affine-mcp] Config: ${CONFIG_FILE} (${existsSync(CONFIG_FILE) ? 'found' : 'missing'})`);
console.error(`[affine-mcp] Endpoint: ${config.graphqlEndpoint}`);
const authSource = nativeOnly ? "workspace MCP key" : authSession.hasConfiguredAuth ? authSession.source : "not configured";
console.error(`[affine-mcp] Auth: ${authSource}`);
if (authSource === "not configured") {
  console.error("[affine-mcp] WARNING: No authentication configured. Some operations may fail.");
  console.error("[affine-mcp] Set AFFINE_EMAIL and AFFINE_PASSWORD, AFFINE_COOKIE, or run: affine-mcp login");
}
console.error(`[affine-mcp] HTTP auth mode: ${config.authMode}`);

console.error(`[affine-mcp] Workspace: ${config.defaultWorkspaceId ? 'set' : '(none)'}`);

assertOAuthServiceWritePolicy({
  authMode: config.authMode,
  allowServiceWrites: config.oauthAllowServiceWrites,
  enabledWriteTools: toolFilter.enabledWriteTools,
});
if (
  config.authMode === "oauth"
  && config.oauthAllowServiceWrites
  && toolFilter.enabledWriteTools.length > 0
) {
  console.error(
    "[affine-mcp] WARNING: OAuth service-account writes are enabled. Every authorized OAuth caller " +
    "can mutate AFFiNE with the shared backend service identity permissions.",
  );
}

async function buildServer(beginToolCall?: () => () => void, callerPolicy?: AccessPolicy, callerSubject?: string) {
  const enabledTools = toolFilter.enabledTools.filter(name => !callerPolicy || callerPolicy.isVisible(name));
  const server = new McpServer(
    { name: "affine-mcp", version: VERSION },
    { maxToolInputElements: 20_000 },
  );
  const gqlHeaders = { ...(config.headers || {}) };

  // Initialize GraphQL client with authentication
  const gql = new GraphQLClient({
    endpoint: config.graphqlEndpoint,
    baseUrl: config.baseUrl,
    headers: gqlHeaders,
    authProvider: () => authSession.ready(),
  });


  // Scope receipts to the target and the verified actor, including explicit
  // sign-in overrides. Unidentified OAuth sessions cannot share local state.
  const caller = config.authMode === "oauth" ? callerSubject ?? randomUUID() : "local";
  // Custom headers can select a different tenant at the same GraphQL URL.
  // Match Fetch case folding and ordering, and preserve headerless receipt keys.
  const headers = withoutAuthenticationHeaders(gqlHeaders);
  const scope = createHash("sha256").update(JSON.stringify([
    config.graphqlEndpoint, config.authMode, config.oauthIssuerUrl, caller,
    configuredAuth.kind, configuredAuth.email ?? sessionBearer ?? sessionCookie,
    ...(headers ? [Array.from(new Headers(headers))] : []),
  ])).digest("hex");
  const operations = createOperationRegistry({
    directory: process.env.AFFINE_OPERATION_DIR ?? "",
    scope: () => gql.hasSessionAuthOverride
      ? createHash("sha256").update(JSON.stringify([scope, gql.bearer, gql.cookie])).digest("hex")
      : authSession.hasConfiguredAuth ? scope : undefined,
    fingerprintContext: [config.defaultWorkspaceId ?? null],
  });

  let signingIn = false;
  let activeCalls = 0;
  const originalRegisterTool = (server as any).registerTool?.bind(server);
  if (typeof originalRegisterTool !== "function") {
    const message =
      "[affine-mcp] server.registerTool not found - tool filtering cannot be enforced. " +
      "The MCP SDK API may have changed.";
    throw new Error(`${message} Refusing to start because the canonical tool surface cannot be enforced.`);
  } else {
    (server as any).registerTool = (name: string, options: any, handler: any) => {
      if (!toolFilter.isEnabled(name) || (callerPolicy && !callerPolicy.isVisible(name))) return;
      const outputSchema = options?.outputSchema ?? toolOutputSchemaFor(name);
      const coordinated = coordinateTool(name, options?.inputSchema || {}, handler, {
        gql, endpoint: config.graphqlEndpoint, workspaceId: config.defaultWorkspaceId,
      });
      const tracked = operations.wrap(
        name, coordinated.inputSchema, coordinated.handler,
        outputSchema ? payload => outputSchema.safeParse(payload).success : undefined,
      );
      const handleTool = withToolErrors(async (args: Record<string, unknown>, extra: any) => {
        toolFilter.accessPolicy.assertAllowed(name, args);
        callerPolicy?.assertAllowed(name, args);
        // Never change the session identity between reserving a write and
        // using its credentials, including while the write is queued.
        if (signingIn || (name === "sign_in" && activeCalls > 0)) {
          throw new ToolFailure("Wait for the current session calls to finish before signing in.", "session_busy");
        }
        activeCalls++;
        if (name === "sign_in") signingIn = true;
        try {
          return await tracked.handler(args, extra);
        } finally {
          activeCalls--;
          if (name === "sign_in") signingIn = false;
        }
      }, {
        toolName: name,
        authMode: config.authMode,
        readOnly: Boolean(toolAnnotationsFor(name).readOnlyHint),
      });
      const handleTrackedTool = beginToolCall
        ? async (...args: Parameters<typeof handleTool>) => {
            const endToolCall = beginToolCall();
            try {
              return await handleTool(...args);
            } finally {
              endToolCall();
            }
          }
        : handleTool;
      return originalRegisterTool(name, {
        ...options,
        inputSchema: tracked.inputSchema,
        ...(outputSchema ? { outputSchema } : {}),
        annotations: {
          ...toolAnnotationsFor(name),
          ...(options?.annotations || {}),
        },
      }, handleTrackedTool);
    };
  }
  console.error(`[affine-mcp] Tool profile: ${toolFilter.profile}`);
  console.error(`[affine-mcp] Disabled groups: ${[...toolFilter.disabledGroups].join(",") || "(none)"}`);
  console.error(`[affine-mcp] Disabled tools: ${[...toolFilter.disabledTools].join(",") || "(none)"}`);
  console.error(`[affine-mcp] Enabled tools: ${enabledTools.length}/${toolFilter.totalToolCount}`);

  if (toolFilter.mode !== "extended") registerNativeTools(server, gql, nativeDefaults);
  registerSemanticTools(server, gql, { workspaceId: config.defaultWorkspaceId });
  registerAuditTools(server, gql, { workspaceId: config.defaultWorkspaceId });
  registerBackupTools(server, gql, { workspaceId: config.defaultWorkspaceId });
  registerIntegrationTools(server);
  registerPatchTools(server, gql, { workspaceId: config.defaultWorkspaceId });
  registerOperationTools(server, operations);
  registerSnapshotTools(server, gql, { workspaceId: config.defaultWorkspaceId, scope });
  registerSearchTools(server, gql, { workspaceId: config.defaultWorkspaceId });
  registerWorkspaceTools(server, gql);
  registerDocTools(server, gql, {
    workspaceId: config.defaultWorkspaceId,
    toolSurface: { profile: toolFilter.profile, enabledTools },
  });
  registerCommentTools(server, gql, { workspaceId: config.defaultWorkspaceId });
  registerHistoryTools(server, gql, { workspaceId: config.defaultWorkspaceId });
  registerOrganizeTools(server, gql, { workspaceId: config.defaultWorkspaceId });
  registerPropertyTools(server, gql, { workspaceId: config.defaultWorkspaceId });
  registerIconTools(server, gql, { workspaceId: config.defaultWorkspaceId });
  registerUserTools(server, gql);
  registerUserCRUDTools(server, gql);
  registerAuthTools(server, gql, config.baseUrl);
  registerBlobTools(
    server,
    gql,
    undefined,
    { workspaceId: config.defaultWorkspaceId },
    blobDownloadConfig,
  );
  registerNotificationTools(server, gql);
  stripSchemaDialect(server);
  return server;
}

async function start() {
  if (!nativeOnly && loginMode === "sync" && authSession.requiresLogin) {
    await authSession.ready();
  }

  if (useHttpTransport) {
    await startHttpMcpServer(buildServer, config);
  } else {
    // stdio transport is the default for typical desktop MCP clients
    const server = await buildServer();
    const transport = new StdioServerTransport();
    await server.connect(transport);
    // The SDK's stdio transport listens for data but does not close itself on
    // EOF. Remote launchers such as `ssh ... docker exec -i` rely on EOF to
    // release the per-client process, so close the server explicitly.
    let shutdown: Promise<void> | undefined;
    const closeOnInputEnd = () => {
      if (!shutdown) {
        shutdown = server.close().catch((error) => {
          console.error("[affine-mcp] Failed to close stdio server:", error);
        });
      }
      return shutdown;
    };
    process.stdin.once("end", closeOnInputEnd);
    process.stdin.once("close", closeOnInputEnd);
  }

  // Warm up only after transport validation and startup have succeeded.
  if (!nativeOnly && loginMode === "async" && authSession.requiresLogin) {
    authSession.start();
  }
}

start().catch((err) => {
  console.error("Failed to start affine-mcp server:", err);
  process.exit(1);
});
