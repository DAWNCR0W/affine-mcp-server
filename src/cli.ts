import * as fs from "fs";
import * as readline from "readline";

import {
  AFFINE_CLIENT_VERSION,
  buildGraphqlEndpoint,
  CONFIG_FILE,
  DEFAULT_AFFINE_BASE_URL,
  loadConfig,
  loadConfigFile,
  nativeMode,
  sameAffineBaseUrl,
  type BaseUrlValidationOptions,
  type ServerConfig,
  validateBaseUrl,
  validateGraphqlPath,
  VERSION,
  writeConfigFile,
} from "./config.js";
import { isAffineCloudUrl, isLoopbackHostname, parseBooleanFlag } from "./networkSecurity.js";
import type { getWorkspaceSyncStatus, WorkspaceSocket } from "./ws.js";
import { assertOAuthServiceWritePolicy } from "./oauthServicePolicy.js";
import {
  hasAuthenticationHeader,
  resolveConfiguredAuth,
  type ConfiguredAuthKind,
  type ConfiguredAuthSource,
  withoutAuthenticationHeaders,
} from "./util/configuredAuth.js";
import { fetchResponseBody } from "./util/httpResponse.js";
import { ToolFailure } from "./util/mcp.js";

const CLI_FETCH_TIMEOUT_MS = 30_000;

class CliError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CliError";
  }
}

type CliCommandHandler = (args: string[]) => Promise<void> | void;
type CliCommandDefinition = {
  summary: string;
  usage: string;
  handler: CliCommandHandler;
};

type ConnectionInspection = {
  userName: string;
  userEmail: string;
  workspaceCount: number;
};

type WorkspaceRecord = {
  id: string;
  createdAt?: string | null;
  memberCount?: number | null;
  owner?: { name?: string | null } | null;
  name?: string | null;
  avatar?: string | null;
  profileStatus?: "available" | "unavailable" | "skipped";
  profileError?: { code: string; detail: string };
  syncStatus?: ReturnType<typeof getWorkspaceSyncStatus>;
};

type WorkspaceDiscovery = {
  workspaces: WorkspaceRecord[];
  profileError?: string;
};

type WorkspaceSelection = WorkspaceRecord & {
  displayName: string;
  url: string;
};

type CliAuth = {
  token?: string;
  cookie?: string;
  headers?: Record<string, string>;
};

type LoginResult = {
  token?: string;
  cookie?: string;
  /** Present only for the email/password method; used by --save-credentials. */
  email?: string;
  password?: string;
  workspaceId: string;
  workspaceName: string;
  workspaceUrl: string;
};

type PendingInputLine = {
  resolve: (line: string) => void;
  reject: (error: Error) => void;
};

let nonInteractiveReader: readline.Interface | undefined;
let nonInteractiveLines: string[] = [];
let nonInteractiveWaiters: PendingInputLine[] = [];
let nonInteractiveEnded = false;
let nonInteractiveAborted = false;

function inputEndedError(): CliError {
  return new CliError("Input ended. Re-run the command interactively to continue.");
}

function ensureNonInteractiveReader(): void {
  if (nonInteractiveReader) return;
  nonInteractiveReader = readline.createInterface({
    input: process.stdin,
    output: process.stderr,
    terminal: false,
  });
  nonInteractiveReader.on("line", (line) => {
    const waiter = nonInteractiveWaiters.shift();
    if (waiter) {
      waiter.resolve(line);
    } else {
      nonInteractiveLines.push(line);
    }
  });
  nonInteractiveReader.on("close", () => {
    nonInteractiveEnded = true;
    const waiters = nonInteractiveWaiters.splice(0);
    for (const waiter of waiters) waiter.reject(inputEndedError());
  });
  nonInteractiveReader.on("SIGINT", () => {
    nonInteractiveAborted = true;
    const waiters = nonInteractiveWaiters.splice(0);
    const error = new CliError("Aborted.");
    for (const waiter of waiters) waiter.reject(error);
    nonInteractiveReader?.close();
  });
}

function closeNonInteractiveReader(): void {
  const reader = nonInteractiveReader;
  nonInteractiveReader = undefined;
  nonInteractiveEnded = false;
  nonInteractiveAborted = false;
  nonInteractiveLines = [];
  const waiters = nonInteractiveWaiters.splice(0);
  for (const waiter of waiters) waiter.reject(inputEndedError());
  reader?.close();
}

function askNonInteractive(prompt: string, trimInput: boolean): Promise<string> {
  process.stderr.write(prompt);
  if (!nonInteractiveReader && process.stdin.readableEnded) {
    return Promise.reject(inputEndedError());
  }
  if (nonInteractiveAborted) return Promise.reject(new CliError("Aborted."));
  ensureNonInteractiveReader();
  const input = (line: string) => trimInput ? line.trim() : line;
  if (nonInteractiveLines.length > 0) {
    return Promise.resolve(input(nonInteractiveLines.shift()!));
  }
  if (nonInteractiveEnded) return Promise.reject(inputEndedError());
  return new Promise((resolve, reject) => {
    nonInteractiveWaiters.push({
      resolve: (line) => resolve(input(line)),
      reject,
    });
  });
}

function ask(prompt: string, hidden = false): Promise<string> {
  if (!process.stdin.isTTY) return askNonInteractive(prompt, !hidden);
  if (hidden) return readHidden(prompt);
  if (process.stdin.readableEnded) return Promise.reject(inputEndedError());
  return new Promise((resolve, reject) => {
    const reader = readline.createInterface({
      input: process.stdin,
      output: process.stderr,
      terminal: true,
    });
    let settled = false;
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      reader.close();
      callback();
    };
    reader.once("close", () => finish(() => reject(inputEndedError())));
    reader.once("SIGINT", () => finish(() => reject(new CliError("Aborted."))));
    reader.question(prompt, (line) => finish(() => resolve(line.trim())));
  });
}

/** Read a line with echo disabled using raw-mode stdin (no private API hacks). */
function readHidden(prompt: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const buf: string[] = [];
    if (!process.stdin.isTTY || typeof process.stdin.setRawMode !== "function") {
      ask(prompt).then(resolve, reject);
      return;
    }
    let settled = false;
    const onSigint = () => finish(() => reject(new CliError("Aborted.")));
    const onEnd = () => finish(() => reject(new CliError("Input ended. Re-run the command interactively to continue.")));
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      process.stdin.setRawMode(false);
      process.stdin.pause();
      process.stdin.removeListener("data", onData);
      process.stdin.removeListener("end", onEnd);
      process.stdin.removeListener("close", onEnd);
      process.stdin.removeListener("SIGINT", onSigint);
      callback();
    };
    process.stdin.setEncoding("utf8");
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (settled) return;
        switch (ch) {
          case "\r":
          case "\n":
            finish(() => {
              process.stderr.write("\n");
              resolve(buf.join(""));
            });
            break;
          case "\u0003":
            finish(() => {
              process.stderr.write("\n");
              reject(new CliError("Aborted."));
            });
            break;
          case "\u0004":
            finish(() => reject(new CliError("Input ended. Re-run the command interactively to continue.")));
            break;
          case "\u007F":
          case "\b":
            buf.pop();
            break;
          default:
            buf.push(ch);
        }
      }
    };
    process.stdin.setRawMode(true);
    process.stdin.on("data", onData);
    process.stdin.once("end", onEnd);
    process.stdin.once("close", onEnd);
    process.stdin.once("SIGINT", onSigint);
    process.stderr.write(prompt);
    process.stdin.resume();
  });
}

async function gql(
  graphqlEndpoint: string,
  auth: CliAuth,
  query: string,
  variables?: Record<string, any>,
): Promise<any> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "User-Agent": `affine-mcp-server/${VERSION}`,
    ...(auth.headers || {}),
  };
  if (!Object.keys(headers).some((name) => name.toLowerCase() === "x-affine-version")) {
    headers["x-affine-version"] = AFFINE_CLIENT_VERSION;
  }
  if (auth.token) headers.Authorization = `Bearer ${auth.token}`;
  if (auth.cookie) headers.Cookie = auth.cookie;
  const body: any = { query };
  if (variables) body.variables = variables;

  const { fetch } = await import("undici");
  const { response: res, body: responseBody } = await fetchResponseBody(
    signal => fetch(graphqlEndpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      redirect: "manual",
      signal,
    }),
    { label: "Request", timeoutMs: CLI_FETCH_TIMEOUT_MS },
  );
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const json = JSON.parse(responseBody) as any;
  if (json.errors) throw new Error(json.errors.map((e: any) => e.message).join("; "));
  return json.data;
}

function parseFlag(args: string[], ...flags: string[]): boolean {
  return args.some((arg) => flags.includes(arg));
}

function consumeOption(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index === -1) return undefined;
  const value = args[index + 1];
  if (!value || value.startsWith("--")) {
    throw new CliError(`Missing value for '${flag}'.`);
  }
  args.splice(index, 2);
  return value;
}

function consumeFlags(args: string[], ...flags: string[]): boolean {
  let found = false;
  for (const flag of flags) {
    let index = args.indexOf(flag);
    while (index !== -1) {
      args.splice(index, 1);
      found = true;
      index = args.indexOf(flag);
    }
  }
  return found;
}

function ensureNoUnexpectedArgs(args: string[], command: string): void {
  if (args.length > 0) {
    throw new CliError(`Unexpected arguments for '${command}': ${args.join(" ")}`);
  }
}

function quotePosixShellArgument(value: string): string {
  return `'${value.replace(/'/g, "'\"'\"'")}'`;
}

function buildCodexEnvironmentArguments(environment: Record<string, string>): string {
  return Object.entries(environment)
    .map(([key, value]) => `--env ${quotePosixShellArgument(`${key}=${value}`)}`)
    .join(" ");
}

function redactSecret(value: string | undefined): string | null {
  if (!value) return null;
  if (value.length <= 8) return "*".repeat(value.length);
  return `${value.slice(0, 4)}…${value.slice(-4)}`;
}

function getConfigValueSource(name: string, file: Record<string, string>, fallback?: string): "env" | "config" | "default" | "unset" {
  if (process.env[name]) return "env";
  if (file[name]) return "config";
  if (fallback !== undefined) return "default";
  return "unset";
}

function getEffectiveAuthValueSource(
  name: string,
  value: string | undefined,
  file: Record<string, string>,
  fallback?: ConfiguredAuthSource,
): "env" | "config" | "unset" {
  if (!value) return "unset";
  if (fallback === "env" || fallback === "config") return fallback;
  return process.env[name] ? "env" : file[name] ? "config" : "unset";
}

function buildEffectiveConfigSummary(effective: ServerConfig = loadConfig()) {
  const stored = loadConfigFile();
  const auth = resolveConfiguredAuth(effective);
  const authKind: ConfiguredAuthKind = auth.kind;
  const additionalHeadersConfigured = Boolean(withoutAuthenticationHeaders(effective.headers));
  const endpointFile = sameAffineBaseUrl(stored.AFFINE_BASE_URL || DEFAULT_AFFINE_BASE_URL, effective.baseUrl,
    { allowInsecureHttp: effective.allowInsecureHttp }) ? stored : {};

  return {
    configFile: CONFIG_FILE,
    configFileExists: fs.existsSync(CONFIG_FILE),
    baseUrl: effective.baseUrl,
    graphqlPath: effective.graphqlPath,
    graphqlEndpoint: effective.graphqlEndpoint,
    additionalHeadersConfigured,
    workspaceId: effective.defaultWorkspaceId || null,
    authMode: effective.authMode,
    authKind,
    apiToken: auth.apiToken ? redactSecret(auth.apiToken) : null,
    cookie: auth.cookie ? "(set)" : null,
    email: auth.email || null,
    publicBaseUrl: effective.publicBaseUrl || null,
    oauthIssuerUrl: effective.oauthIssuerUrl || null,
    oauthScopes: effective.oauthScopes,
    oauthClockSkewSeconds: effective.oauthClockSkewSeconds,
    transportMode: effective.transportMode,
    loginAtStart: effective.loginAtStart,
    http: {
      host: effective.http.host,
      port: effective.http.port,
      authToken: effective.http.authToken ? redactSecret(effective.http.authToken) : null,
      allowedOrigins: effective.http.allowedOrigins,
      allowAllOrigins: effective.http.allowAllOrigins,
    },
    sources: {
      baseUrl: getConfigValueSource("AFFINE_BASE_URL", stored, DEFAULT_AFFINE_BASE_URL),
      graphqlPath: getConfigValueSource("AFFINE_GRAPHQL_PATH", endpointFile, "/graphql"),
      additionalHeaders: additionalHeadersConfigured ? getConfigValueSource("AFFINE_HEADERS_JSON", stored) : "unset",
      apiToken: getEffectiveAuthValueSource("AFFINE_API_TOKEN", auth.apiToken, stored, effective.authSource),
      cookie: getEffectiveAuthValueSource("AFFINE_COOKIE", auth.cookie, stored, effective.authSource),
      email: getEffectiveAuthValueSource("AFFINE_EMAIL", auth.email, stored, effective.authSource),
      password: getEffectiveAuthValueSource("AFFINE_PASSWORD", auth.password, stored, effective.authSource),
      workspaceId: getConfigValueSource("AFFINE_WORKSPACE_ID", stored),
      authMode: getConfigValueSource("AFFINE_MCP_AUTH_MODE", stored, "bearer"),
      publicBaseUrl: getConfigValueSource("AFFINE_MCP_PUBLIC_BASE_URL", stored),
      oauthIssuerUrl: getConfigValueSource("AFFINE_OAUTH_ISSUER_URL", stored),
      oauthScopes: getConfigValueSource("AFFINE_OAUTH_SCOPES", stored, "mcp"),
      oauthClockSkewSeconds: getConfigValueSource("AFFINE_OAUTH_CLOCK_SKEW_SECONDS", stored, "60"),
      transportMode: getConfigValueSource("MCP_TRANSPORT", stored, "stdio"),
      loginAtStart: getConfigValueSource("AFFINE_LOGIN_AT_START", stored, "async"),
      httpHost: getConfigValueSource("AFFINE_MCP_HTTP_HOST", stored, "127.0.0.1"),
      httpPort: getConfigValueSource("PORT", stored, "3000"),
      httpAuthToken: getConfigValueSource("AFFINE_MCP_HTTP_TOKEN", stored),
      httpAllowedOrigins: getConfigValueSource("AFFINE_MCP_HTTP_ALLOWED_ORIGINS", stored),
      httpAllowAllOrigins: getConfigValueSource("AFFINE_MCP_HTTP_ALLOW_ALL_ORIGINS", stored, "false"),
    },
  };
}

function parseConfiguredHeaders(raw: string | undefined): Record<string, string> | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === "string") headers[name] = value;
    }
    return Object.keys(headers).length > 0 ? headers : undefined;
  } catch {
    return undefined;
  }
}

function getEffectiveConfiguredHeaders(savedHeaders: string | undefined): Record<string, string> | undefined {
  return withoutAuthenticationHeaders(
    parseConfiguredHeaders(process.env.AFFINE_HEADERS_JSON || savedHeaders),
  );
}

function stripAuthenticationHeadersFromConfig(config: Record<string, string>): Record<string, string> {
  const headers = parseConfiguredHeaders(config.AFFINE_HEADERS_JSON);
  if (!headers || !hasAuthenticationHeader(headers)) return config;
  const retainedHeaders = withoutAuthenticationHeaders(headers);
  const sanitized = { ...config };
  if (retainedHeaders) {
    sanitized.AFFINE_HEADERS_JSON = JSON.stringify(retainedHeaders);
  } else {
    delete sanitized.AFFINE_HEADERS_JSON;
  }
  return sanitized;
}

function workspaceUrl(baseUrl: string, workspaceId: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/workspace/${encodeURIComponent(workspaceId)}`;
}

function workspaceDisplayName(workspace: WorkspaceRecord): string {
  const name = workspace.name?.trim();
  if (name) return name;
  return "Workspace name unavailable";
}

function formatWorkspaceMetadata(workspace: WorkspaceRecord): string {
  const metadata: string[] = [];
  if (workspace.owner?.name) metadata.push(`owner: ${workspace.owner.name}`);
  if (workspace.memberCount !== undefined && workspace.memberCount !== null) {
    metadata.push(`${workspace.memberCount} member${workspace.memberCount === 1 ? "" : "s"}`);
  }
  if (workspace.createdAt) {
    const date = new Date(workspace.createdAt);
    if (!Number.isNaN(date.valueOf())) metadata.push(`created ${date.toLocaleDateString()}`);
  }
  return metadata.length > 0 ? ` (${metadata.join(", ")})` : "";
}

function describeWorkspace(workspace: WorkspaceRecord, baseUrl: string): WorkspaceSelection {
  return {
    ...workspace,
    displayName: workspaceDisplayName(workspace),
    url: workspaceUrl(baseUrl, workspace.id),
  };
}

function serializeWorkspace(
  workspace: WorkspaceRecord,
  baseUrl: string,
  defaultWorkspaceId?: string,
) {
  const described = describeWorkspace(workspace, baseUrl);
  return {
    id: described.id,
    name: workspace.name || null,
    displayName: described.displayName,
    avatar: workspace.avatar || null,
    url: described.url,
    owner: workspace.owner?.name || null,
    memberCount: workspace.memberCount ?? null,
    createdAt: workspace.createdAt || null,
    profileStatus: workspace.profileStatus || "skipped",
    isDefault: Boolean(defaultWorkspaceId && workspace.id === defaultWorkspaceId),
  };
}

function actionableCliError(error: unknown, context: string): CliError {
  const message = error instanceof Error ? error.message : String(error);
  const detail = message ? ` Details: ${message}` : "";
  if (/(?:http|status|sign-in failed|graphql http)\s*[: ]?\s*401\b|unauthenticated|authentication required|session expired|invalid token/i.test(message)) {
    return new CliError(
      `${context}: authentication was rejected. Run 'affine-mcp login' and restart or reconnect the MCP client. ` +
      `If the client copied AFFINE_COOKIE or another credential, remove or refresh that copied value.${detail}`,
    );
  }
  if (/(?:http|status|sign-in failed|graphql http)\s*[: ]?\s*403\b|forbidden|access denied|permission denied/i.test(message)) {
    return new CliError(
      `${context}: the authenticated account does not have access. Run 'affine-mcp workspaces' to confirm membership, ` +
      `then choose a workspace where the account has permission.${detail}`,
    );
  }
  if (/fetch failed|econnrefused|enotfound|timeout|timed out|(?:http|status|failed:)\s*5\d\d|upstream/i.test(message)) {
    return new CliError(
      `${context}: could not reach AFFiNE. Check the URL with 'affine-mcp show-config' and run 'affine-mcp doctor'. ` +
      `Details: ${message}`,
    );
  }
  return new CliError(`${context}: ${message}`);
}

function workspaceSyncDiagnostic(error: unknown): WorkspaceRecord["profileError"] {
  if (!(error instanceof ToolFailure)) return;

  // Use fixed guidance because server errors can carry upstream response data.
  const { code } = error;
  switch (code) {
    case "sync_version_unsupported":
      return { code, detail: "Upgrade the AFFiNE server to 0.27.5-beta.3 or later." };
    case "sync_version_rejected":
      return { code, detail: "Check the server's minimum sync client version and AFFINE_WS_CLIENT_VERSION." };
    case "sync_protocol_mismatch":
      return { code, detail: "The server selected a different sync protocol. Check AFFINE_WS_PROTOCOL_VERSION and server compatibility." };
    case "WORKSPACE_SYNC_UNAVAILABLE":
      return { code, detail: "Confirm the workspace lifecycle state before changing AFFINE_WS_PROTOCOL_VERSION. Protocol 2 supports reads only." };
  }
}

async function discoverWorkspaces(
  graphqlEndpoint: string,
  auth: CliAuth,
  profileWorkspaceId?: string,
): Promise<WorkspaceDiscovery> {
  let data: any;
  try {
    data = await gql(graphqlEndpoint, auth, `query {
      workspaces {
        id createdAt memberCount
        owner { name }
      }
    }`);
  } catch (error) {
    throw actionableCliError(error, "Workspace discovery failed");
  }

  const workspaces: WorkspaceRecord[] = Array.isArray(data?.workspaces)
    ? data.workspaces.filter((workspace: any) =>
      typeof workspace?.id === "string" && (!profileWorkspaceId || workspace.id === profileWorkspaceId))
    : [];
  if (workspaces.length === 0) return { workspaces };

  const { connectWorkspaceSocket, getWorkspaceSyncStatus, wsUrlFromGraphQLEndpoint } = await import("./ws.js");
  const { readWorkspaceProfile } = await import("./workspaceProfile.js");
  let socket: WorkspaceSocket;
  try {
    socket = await connectWorkspaceSocket(wsUrlFromGraphQLEndpoint(graphqlEndpoint), auth.cookie, auth.token);
  } catch (error) {
    return {
      workspaces: workspaces.map(workspace => ({
        ...workspace,
        profileStatus: "unavailable",
        profileError: workspaceSyncDiagnostic(error),
      })),
      profileError: error instanceof Error ? error.message : String(error),
    };
  }

  const enriched: WorkspaceRecord[] = [];
  try {
    for (const workspace of workspaces) {
      try {
        const profile = await readWorkspaceProfile(socket, workspace.id);
        enriched.push({
          ...workspace,
          name: profile.name || workspace.name || null,
          avatar: profile.avatar || workspace.avatar || null,
          profileStatus: "available",
          ...(profileWorkspaceId && { syncStatus: getWorkspaceSyncStatus(socket) }),
        });
      } catch (error) {
        enriched.push({ ...workspace, profileStatus: "unavailable", profileError: workspaceSyncDiagnostic(error) });
      }
    }
  } finally {
    socket.disconnect();
  }
  return {
    workspaces: enriched,
    profileError: enriched.some(workspace => workspace.profileStatus !== "available")
      ? "Some workspace names could not be read from realtime metadata."
      : undefined,
  };
}

async function resolveCliAuth(effective: ServerConfig): Promise<{ auth: CliAuth; authKind: string }> {
  const configured = resolveConfiguredAuth(effective);
  if (configured.apiToken) {
    return {
      auth: { token: configured.apiToken, headers: configured.headers },
      authKind: "api-token",
    };
  }
  if (configured.cookie) {
    return {
      auth: { cookie: configured.cookie, headers: configured.headers },
      authKind: "cookie",
    };
  }
  if (configured.email && configured.password) {
    const { loginWithPassword } = await import("./auth.js");
    const { cookieHeader } = await loginWithPassword(
      effective.baseUrl,
      configured.email,
      configured.password,
      configured.headers,
    );
    return {
      auth: { cookie: cookieHeader, headers: configured.headers },
      authKind: "email-password",
    };
  }
  throw new CliError(
    "No authentication configured. Run 'affine-mcp login' or set AFFINE_EMAIL and AFFINE_PASSWORD, " +
    "AFFINE_COOKIE, or a compatible AFFINE_API_TOKEN.",
  );
}

async function inspectConnection(graphqlEndpoint: string, auth: CliAuth): Promise<ConnectionInspection> {
  const data = await gql(
    graphqlEndpoint,
    auth,
    "query { currentUser { name email } workspaces { id } }",
  );
  return {
    userName: data.currentUser.name,
    userEmail: data.currentUser.email,
    workspaceCount: data.workspaces.length,
  };
}

function printHelp(command?: string) {
  if (command) {
    const definition = getCommand(command);
    if (!definition) {
      throw new CliError(`Unknown command '${command}'.`);
    }
    console.log(`${definition.usage}\n`);
    console.log(definition.summary);
    return;
  }

  console.log(`affine-mcp ${VERSION}`);
  console.log("");
  console.log("Usage:");
  console.log("  affine-mcp                 Start the MCP server over stdio");
  console.log("  affine-mcp <command>       Run a CLI command");
  console.log("");
  console.log("Commands:");
  for (const [name, definition] of Object.entries(COMMANDS)) {
    console.log(`  ${name.padEnd(12)} ${definition.summary}`);
  }
  console.log("");
  console.log("Common examples:");
  console.log("  affine-mcp login");
  console.log("  affine-mcp workspaces");
  console.log("  affine-mcp workspace [workspace-id]");
  console.log("  affine-mcp status");
  console.log("  affine-mcp doctor");
  console.log("  affine-mcp show-config --json");
  console.log("  affine-mcp snippet claude");
  console.log("  affine-mcp --version");
  console.log("  affine-mcp --help");
}

async function detectWorkspace(
  graphqlEndpoint: string,
  baseUrl: string,
  auth: CliAuth,
  preferredWorkspaceId?: string,
): Promise<WorkspaceSelection> {
  console.error(preferredWorkspaceId ? "Validating workspace membership..." : "Discovering workspaces...");
  const discovery = await discoverWorkspaces(graphqlEndpoint, auth);
  const workspaces = discovery.workspaces;
  if (workspaces.length === 0) {
    throw new CliError(
      "No workspaces are available to this account. Credentials were not saved. " +
      "Confirm the account has workspace membership, then run 'affine-mcp login' again.",
    );
  }
  if (discovery.profileError) {
    console.error(`  Warning: ${discovery.profileError}`);
    console.error("  Continuing with workspace IDs and direct URLs as a fallback.");
  }

  if (preferredWorkspaceId) {
    const preferredWorkspace = workspaces.find(workspace => workspace.id === preferredWorkspaceId);
    if (!preferredWorkspace) {
      throw new CliError(`Workspace '${preferredWorkspaceId}' is not available to the authenticated account.`);
    }
    const selected = describeWorkspace(preferredWorkspace, baseUrl);
    console.error(`  Verified workspace: ${selected.displayName} (${selected.id})`);
    console.error(`  Open in AFFiNE: ${selected.url}`);
    return selected;
  }

  console.error(
    "The selected workspace becomes the default scope for MCP calls that omit workspaceId. " +
    "It does not remove access to your other workspaces.",
  );
  if (workspaces.length === 1) {
    const selected = describeWorkspace(workspaces[0], baseUrl);
    console.error(`  Found 1 workspace: ${selected.displayName} (${selected.id})`);
    console.error(`  Open in AFFiNE: ${selected.url}`);
    console.error("  Auto-selected because it is the only available workspace.");
    return selected;
  }

  console.error(`Found ${workspaces.length} workspaces:`);
  workspaces.forEach((workspace, index) => {
    const selected = describeWorkspace(workspace, baseUrl);
    console.error(
      `  ${index + 1}) ${selected.displayName} — ${selected.id}${formatWorkspaceMetadata(workspace)}`,
    );
    console.error(`     ${selected.url}`);
    if (!workspace.name) console.error("     Workspace name unavailable; use the URL or ID to identify it.");
  });

  while (true) {
    const choice = await ask(`\nSelect a workspace [1-${workspaces.length}, q to cancel]: `);
    if (/^q$/i.test(choice)) {
      throw new CliError("Workspace selection cancelled. Credentials were not saved.");
    }
    if (!/^\d+$/.test(choice)) {
      console.error(`Enter a number from 1 to ${workspaces.length}, or q to cancel.`);
      continue;
    }
    const index = Number(choice) - 1;
    if (index < 0 || index >= workspaces.length) {
      console.error(`Selection must be between 1 and ${workspaces.length}.`);
      continue;
    }
    return describeWorkspace(workspaces[index], baseUrl);
  }
}

async function askAuthMethod(prompt: string, choices: string[]): Promise<string> {
  while (true) {
    const choice = await ask(prompt);
    if (/^q$/i.test(choice)) throw new CliError("Authentication method selection cancelled. Credentials were not saved.");
    if (choices.includes(choice)) return choice;
    console.error(`Choose one of ${choices.join(", ")}, or q to cancel.`);
  }
}

function printEnvironmentOverrideWarnings(selectedBaseUrl: string, selectedWorkspaceId: string): void {
  const overridden: string[] = [];
  if (process.env.AFFINE_BASE_URL) {
    overridden.push(
      `AFFINE_BASE_URL is set, so the saved URL is not effective. Next step: unset AFFINE_BASE_URL ` +
      `or update it to ${selectedBaseUrl}, then restart or reconnect the MCP client.`,
    );
  }
  if (process.env.AFFINE_GRAPHQL_PATH) {
    overridden.push(
      `AFFINE_GRAPHQL_PATH is set, so the saved GraphQL path is not effective. Next step: unset AFFINE_GRAPHQL_PATH ` +
      "or set it to the path used during login, then restart or reconnect the MCP client.",
    );
  }
  if (process.env.AFFINE_WORKSPACE_ID) {
    overridden.push(
      `AFFINE_WORKSPACE_ID is set to ${process.env.AFFINE_WORKSPACE_ID}, so the saved workspace is not effective. ` +
      `Next step: unset AFFINE_WORKSPACE_ID, then run 'affine-mcp workspace ${selectedWorkspaceId}' and restart the MCP client.`,
    );
  }
  const authOverrides = [
    "AFFINE_API_TOKEN",
    "AFFINE_COOKIE",
    "AFFINE_EMAIL",
    "AFFINE_PASSWORD",
  ].filter(name => Boolean(process.env[name]));
  if (hasAuthenticationHeader(parseConfiguredHeaders(process.env.AFFINE_HEADERS_JSON))) {
    authOverrides.push("AFFINE_HEADERS_JSON");
  }
  if (authOverrides.length > 0) {
    overridden.push(
      `${authOverrides.join(", ")} override saved credentials. Next step: remove or refresh these environment values ` +
      "and restart or reconnect the MCP client after re-login.",
    );
  }
  if (overridden.length > 0) {
    console.error("\nWarning: saved login settings were written, but environment variables still take precedence:");
    overridden.forEach(message => console.error(`  - ${message}`));
  }
}

async function loginWithEmail(
  baseUrl: string,
  graphqlEndpoint: string,
  preferredWorkspaceId?: string,
  headers?: Record<string, string>,
): Promise<LoginResult> {
  const email = await ask("Email: ");
  const password = await ask("Password: ", true);
  if (!email || !password) {
    throw new CliError("Email and password are required.");
  }

  console.error("Signing in...");
  let cookieHeader: string;
  try {
    const { loginWithPassword } = await import("./auth.js");
    ({ cookieHeader } = await loginWithPassword(baseUrl, email, password, headers));
  } catch (err: any) {
    throw actionableCliError(err, "Sign-in failed");
  }

  const auth = { cookie: cookieHeader, headers };
  try {
    const data = await gql(graphqlEndpoint, auth, "query { currentUser { name email } }");
    console.error(`✓ Signed in as: ${data.currentUser.name} <${data.currentUser.email}>\n`);
  } catch (err: any) {
    throw actionableCliError(err, "Session verification failed");
  }

  const workspace = await detectWorkspace(graphqlEndpoint, baseUrl, auth, preferredWorkspaceId);
  return {
    cookie: cookieHeader,
    email,
    password,
    workspaceId: workspace.id,
    workspaceName: workspace.displayName,
    workspaceUrl: workspace.url,
  };
}

async function loginWithToken(
  graphqlEndpoint: string,
  baseUrl: string,
  preferredWorkspaceId?: string,
  headers?: Record<string, string>,
): Promise<LoginResult> {
  console.error(
    "\nAFFiNE 0.27+ no longer provides legacy personal access tokens. " +
    "Only use this option when your target deployment still accepts a compatible GraphQL bearer token.\n",
  );

  const token = await ask("Compatible API token: ", true);
  if (!token) {
    throw new CliError("No token provided.");
  }

  console.error("Testing connection...");
  try {
    const data = await gql(graphqlEndpoint, { token, headers }, "query { currentUser { name email } }");
    console.error(`✓ Authenticated as: ${data.currentUser.name} <${data.currentUser.email}>\n`);
  } catch (err: any) {
    throw actionableCliError(err, "Authentication failed");
  }

  const workspace = await detectWorkspace(graphqlEndpoint, baseUrl, { token, headers }, preferredWorkspaceId);
  return {
    token,
    workspaceId: workspace.id,
    workspaceName: workspace.displayName,
    workspaceUrl: workspace.url,
  };
}

async function loginWithCookie(
  baseUrl: string,
  graphqlEndpoint: string,
  preferredWorkspaceId?: string,
  headers?: Record<string, string>,
): Promise<LoginResult> {
  console.error("\nTo use an existing browser session:");
  console.error(`  1. Sign in to ${baseUrl}`);
  console.error("  2. Open browser developer tools and inspect a request to /graphql");
  console.error("  3. Copy the complete Cookie request header value\n");

  const cookie = await ask("Session cookie: ", true);
  if (!cookie) {
    throw new CliError("No session cookie provided.");
  }

  console.error("Testing connection...");
  try {
    const data = await gql(graphqlEndpoint, { cookie, headers }, "query { currentUser { name email } }");
    console.error(`✓ Authenticated as: ${data.currentUser.name} <${data.currentUser.email}>\n`);
  } catch (err: any) {
    throw actionableCliError(err, "Authentication failed");
  }

  const workspace = await detectWorkspace(graphqlEndpoint, baseUrl, { cookie, headers }, preferredWorkspaceId);
  return {
    cookie,
    workspaceId: workspace.id,
    workspaceName: workspace.displayName,
    workspaceUrl: workspace.url,
  };
}

type LoginSetupSettings = (baseUrl: string, workspaceId: string) => Promise<Record<string, string>>;

async function login(args: string[], setupSettings?: LoginSetupSettings): Promise<boolean> {
  if (args.some((arg) => arg === "--cookie" || arg.startsWith("--cookie="))) {
    throw new CliError(
      "The --cookie option is not accepted because command-line arguments may be visible to other processes. Use --cookie-stdin instead.",
    );
  }
  const parsedArgs = [...args];
  const providedUrl = consumeOption(parsedArgs, "--url");
  const providedGraphqlPath = consumeOption(parsedArgs, "--graphql-path");
  const providedToken = consumeOption(parsedArgs, "--token");
  const useCookieStdin = consumeFlags(parsedArgs, "--cookie-stdin");
  const providedWorkspaceId = consumeOption(parsedArgs, "--workspace-id");
  const force = consumeFlags(parsedArgs, "--force", "-f");
  const saveCredentials = consumeFlags(parsedArgs, "--save-credentials");
  ensureNoUnexpectedArgs(parsedArgs, "login");
  if (providedToken && useCookieStdin) {
    throw new CliError("Use either --token or --cookie-stdin, not both.");
  }
  const nonInteractiveCookieStdin = useCookieStdin && process.stdin.isTTY !== true;

  console.error("Affine MCP Server — Login\n");

  const existing = loadConfigFile();
  const hasExistingAuth = Boolean(
    existing.AFFINE_API_TOKEN ||
    existing.AFFINE_COOKIE ||
    (existing.AFFINE_EMAIL && existing.AFFINE_PASSWORD) ||
    hasAuthenticationHeader(parseConfiguredHeaders(existing.AFFINE_HEADERS_JSON)),
  );
  if (hasExistingAuth) {
    console.error(`Existing config: ${CONFIG_FILE}`);
    console.error(`  URL:       ${existing.AFFINE_BASE_URL || "(default)"}`);
    console.error("  Auth:      (set)");
    console.error(`  Workspace: ${existing.AFFINE_WORKSPACE_ID || "(none)"}\n`);
    if (!force) {
      if (nonInteractiveCookieStdin) {
        throw new CliError("--force is required when --cookie-stdin would overwrite existing credentials.");
      }
      const overwrite = await ask("Overwrite? [y/N] ");
      if (!/^[yY]$/.test(overwrite)) {
        console.error("Keeping existing config.");
        return false;
      }
      console.error("");
    } else {
      console.error("Overwriting existing config (--force).\n");
    }
  }

  const pipedCookie = nonInteractiveCookieStdin ? await ask("", true) : undefined;
  const defaultUrl = "https://app.affine.pro";
  const configuredUrl = process.env.AFFINE_BASE_URL || existing.AFFINE_BASE_URL || defaultUrl;
  const rawUrl = providedUrl ?? (
    nonInteractiveCookieStdin
      ? configuredUrl
      : (await ask(`Affine URL [${configuredUrl}]: `)) || configuredUrl
  );
  // Resolve the plain-HTTP opt-in the same way the runtime does (environment
  // first, then the saved config file) and reuse the resolved options for both
  // validations below. `buildGraphqlEndpoint` re-validates the URL, so a
  // missing opt-in there would reject a URL that was just accepted.
  const baseUrlOptions: BaseUrlValidationOptions = {
    allowInsecureHttp: parseBooleanFlag(
      "AFFINE_ALLOW_INSECURE_HTTP",
      process.env.AFFINE_ALLOW_INSECURE_HTTP || existing.AFFINE_ALLOW_INSECURE_HTTP,
    ),
    insecureHttpOptInName: "AFFINE_ALLOW_INSECURE_HTTP",
    label: "AFFINE URL",
  };
  const baseUrl = validateBaseUrl(rawUrl, baseUrlOptions);
  const savedEndpointMatches = sameAffineBaseUrl(existing.AFFINE_BASE_URL || DEFAULT_AFFINE_BASE_URL, baseUrl, baseUrlOptions);
  const savedHeaders = savedEndpointMatches ? existing.AFFINE_HEADERS_JSON : undefined;
  const configuredHeaders = getEffectiveConfiguredHeaders(savedHeaders);
  const graphqlPath = validateGraphqlPath(
    providedGraphqlPath || process.env.AFFINE_GRAPHQL_PATH
      || (savedEndpointMatches ? existing.AFFINE_GRAPHQL_PATH : undefined) || "/graphql",
  );
  const graphqlEndpoint = buildGraphqlEndpoint(baseUrl, graphqlPath, baseUrlOptions);
  const providedCookie = nonInteractiveCookieStdin
    ? pipedCookie
    : useCookieStdin
      ? await ask("Session cookie: ", true)
      : undefined;
  if (useCookieStdin && !providedCookie) {
    throw new CliError("No session cookie received on stdin.");
  }

  let result: LoginResult;

  if (providedToken) {
    console.error("Testing provided token...");
    try {
      const info = await inspectConnection(graphqlEndpoint, { token: providedToken, headers: configuredHeaders });
      console.error(`✓ Authenticated as: ${info.userName} <${info.userEmail}>\n`);
    } catch (err: any) {
      throw actionableCliError(err, "Authentication failed");
    }
    const auth = { token: providedToken, headers: configuredHeaders };
    const workspace = await detectWorkspace(graphqlEndpoint, baseUrl, auth, providedWorkspaceId);
    result = {
      token: providedToken,
      workspaceId: workspace.id,
      workspaceName: workspace.displayName,
      workspaceUrl: workspace.url,
    };
  } else if (providedCookie) {
    console.error("Testing provided session cookie...");
    try {
      const info = await inspectConnection(graphqlEndpoint, { cookie: providedCookie, headers: configuredHeaders });
      console.error(`✓ Authenticated as: ${info.userName} <${info.userEmail}>\n`);
    } catch (err: any) {
      throw actionableCliError(err, "Authentication failed");
    }
    const auth = { cookie: providedCookie, headers: configuredHeaders };
    const workspace = await detectWorkspace(graphqlEndpoint, baseUrl, auth, providedWorkspaceId);
    result = {
      cookie: providedCookie,
      workspaceId: workspace.id,
      workspaceName: workspace.displayName,
      workspaceUrl: workspace.url,
    };
  } else {
    const isSelfHosted = !isAffineCloudUrl(baseUrl);
    if (isSelfHosted) {
      const method = await askAuthMethod(
        "\nAuth method — [1] Email/password (recommended)  [2] Paste session cookie  [3] Compatible API token: ",
        ["1", "2", "3"],
      );
      const loginResult = method === "2"
        ? await loginWithCookie(baseUrl, graphqlEndpoint, providedWorkspaceId, configuredHeaders)
        : method === "3"
          ? await loginWithToken(graphqlEndpoint, baseUrl, providedWorkspaceId, configuredHeaders)
          : await loginWithEmail(baseUrl, graphqlEndpoint, providedWorkspaceId, configuredHeaders);
      result = loginResult;
    } else {
      const method = await askAuthMethod(
        "\nAuth method — [1] Paste session cookie (recommended)  [2] Compatible API token: ",
        ["1", "2"],
      );
      const loginResult = method === "2"
        ? await loginWithToken(graphqlEndpoint, baseUrl, providedWorkspaceId, configuredHeaders)
        : await loginWithCookie(baseUrl, graphqlEndpoint, providedWorkspaceId, configuredHeaders);
      result = loginResult;
    }
  }

  // `--save-credentials` keeps the email/password that produced the session so
  // the server can sign in again on its own. The session cookie is deliberately
  // not persisted in that mode: configured cookie auth takes priority over
  // email/password, which would disable renewal before expiry.
  const persistEmailPassword = saveCredentials && Boolean(result.email && result.password);
  if (saveCredentials && !persistEmailPassword) {
    console.error(
      "\nNote: --save-credentials only applies to the email/password method; " +
      "the session credential was saved instead.\n",
    );
  }
  if (persistEmailPassword) {
    console.error(
      "\nWarning: --save-credentials stores the account password in " +
      `${CONFIG_FILE} (mode 600). Use a dedicated least-privilege AFFiNE account.\n`,
    );
  }

  const setupConfig = await setupSettings?.(baseUrl, result.workspaceId);
  writeConfigFile(stripAuthenticationHeadersFromConfig({
    ...existing,
    AFFINE_NATIVE_MCP_TOKEN: sameAffineBaseUrl(existing.AFFINE_BASE_URL, baseUrl, baseUrlOptions)
      && existing.AFFINE_WORKSPACE_ID === result.workspaceId ? existing.AFFINE_NATIVE_MCP_TOKEN : "",
    AFFINE_BASE_URL: baseUrl,
    AFFINE_GRAPHQL_PATH: graphqlPath === "/graphql" ? "" : graphqlPath,
    AFFINE_HEADERS_JSON: savedHeaders || "",
    AFFINE_API_TOKEN: result.token || "",
    AFFINE_COOKIE: persistEmailPassword ? "" : result.cookie || "",
    AFFINE_EMAIL: persistEmailPassword ? result.email! : "",
    AFFINE_PASSWORD: persistEmailPassword ? result.password! : "",
    AFFINE_WORKSPACE_ID: result.workspaceId,
    ...setupConfig,
  }));

  console.error(`\n✓ Saved to ${CONFIG_FILE} (mode 600)`);
  if (persistEmailPassword) {
    console.error(
      "The MCP server signs in with the saved email/password and renews the session before it expires.",
    );
  } else {
    console.error("The MCP server will use these credentials automatically. Re-run login if the session expires.");
  }
  console.error(`Selected workspace: ${result.workspaceName} (${result.workspaceId})`);
  console.error(`Open in AFFiNE: ${result.workspaceUrl}`);
  console.error("The selected workspace is the default scope when an MCP call omits workspaceId.");
  console.error("Next steps: run 'affine-mcp status' to verify the account, then 'affine-mcp doctor' to verify realtime access.");
  console.error("Generate client setup with 'affine-mcp snippet codex' (or claude/cursor), then apply it.");
  console.error("Restart or reconnect your MCP client so it reloads the saved credentials and workspace.");
  printEnvironmentOverrideWarnings(baseUrl, result.workspaceId);
  return true;
}

async function setupChoice<const T extends string>(
  label: string,
  choices: readonly T[],
  provided: string | undefined,
  useDefaults: boolean,
): Promise<T> {
  if (provided !== undefined) {
    const choice = choices.find(value => value === provided.trim().toLowerCase());
    if (!choice) throw new CliError(`Choose ${label} from ${choices.join(", ")}.`);
    return choice;
  }
  if (useDefaults) return choices[0];
  const value = await ask(`${label} (${choices.join(", ")}) [${choices[0]}]: `);
  return value ? setupChoice(label, choices, value, true) : choices[0];
}

function nativeFailureHint(error: unknown): string {
  if (error instanceof ToolFailure) {
    if (error.code === "native_mcp_auth_required") {
      return "The native MCP token was rejected or expired. Update AFFINE_NATIVE_MCP_TOKEN or run 'affine-mcp setup --mode native'.";
    }
    if (error.code === "native_mcp_access_denied") {
      return "Check that the native MCP token grants access to AFFINE_WORKSPACE_ID.";
    }
  }
  return "Check that the AFFiNE deployment offers workspace MCP and that the token and workspace match.";
}

async function verifyNativeSetup(baseUrl: string, workspaceId: string | undefined, token: string | undefined) {
  if (!workspaceId || !token) throw new CliError("Native MCP requires AFFINE_WORKSPACE_ID and AFFINE_NATIVE_MCP_TOKEN.");
  try {
    const allowInsecureHttp = parseBooleanFlag("AFFINE_ALLOW_INSECURE_HTTP",
      process.env.AFFINE_ALLOW_INSECURE_HTTP || loadConfigFile().AFFINE_ALLOW_INSECURE_HTTP);
    const { createNativeMcpClient } = await import("./nativeMcp.js");
    const { tools } = await createNativeMcpClient({ baseUrl, workspaceId, token, allowInsecureHttp }).discover();
    if (!tools.length) {
      throw new CliError("The endpoint returned no supported native read or search tools. Check the AFFiNE version and workspace MCP settings.");
    }
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError(nativeFailureHint(error));
  }
}

function ensureSetupTarget(baseUrl: string, workspaceId: string, stored: Record<string, string>) {
  const allowInsecureHttp = parseBooleanFlag("AFFINE_ALLOW_INSECURE_HTTP",
    process.env.AFFINE_ALLOW_INSECURE_HTTP || stored.AFFINE_ALLOW_INSECURE_HTTP);
  if ((process.env.AFFINE_BASE_URL && validateBaseUrl(process.env.AFFINE_BASE_URL, { allowInsecureHttp }) !== baseUrl)
    || (process.env.AFFINE_WORKSPACE_ID && process.env.AFFINE_WORKSPACE_ID !== workspaceId)) {
    throw new CliError("The environment overrides the chosen endpoint or workspace. Update those settings and run setup again.");
  }
}

async function setup(args: string[]) {
  const parsed = [...args];
  const selectedMode = consumeOption(parsed, "--mode");
  const selectedProfile = consumeOption(parsed, "--profile");
  const selectedClient = consumeOption(parsed, "--client");
  const providedUrl = consumeOption(parsed, "--url");
  const providedWorkspace = consumeOption(parsed, "--workspace-id");
  const useEnv = consumeFlags(parsed, "--use-env");
  const force = consumeFlags(parsed, "--force");
  if (parsed.length) throw new CliError("Unrecognized setup option. See 'affine-mcp setup --help'.");

  const stored = loadConfigFile();
  const { createEffectiveToolFilter, knownToolSurfaceProfiles } = await import("./toolSurface.js");
  const envMode = process.env.AFFINE_MCP_MODE ? nativeMode() : undefined;
  const savedMode = stored.AFFINE_MCP_MODE?.trim() || "extended";
  const mode = await setupChoice("Connection mode", ["extended", "native", "hybrid"],
    selectedMode ?? envMode ?? (useEnv ? savedMode : undefined), useEnv);
  if (envMode !== undefined && envMode !== mode) {
    throw new CliError("AFFINE_MCP_MODE overrides the chosen mode. Update the environment and run setup again.");
  }
  const requestedProfile = selectedProfile ?? process.env.AFFINE_TOOL_PROFILE
    ?? (useEnv && savedMode === mode ? stored.SETUP_TOOL_PROFILE : undefined);
  const profile = useEnv
    ? await setupChoice("Tool profile", knownToolSurfaceProfiles(),
      requestedProfile ?? (mode === "extended" ? "essentials" : "knowledge"), true)
    : mode === "extended"
    ? await setupChoice("Tool profile", ["essentials", "knowledge", "project", "canvas", "migration", "automation"],
      requestedProfile, useEnv)
    : await setupChoice("Tool profile", ["knowledge", "read_only", "full"], requestedProfile, true);
  const client = await setupChoice("MCP client", ["codex", "claude", "cursor"],
    selectedClient, useEnv);
  if (process.env.AFFINE_TOOL_PROFILE && process.env.AFFINE_TOOL_PROFILE.trim().toLowerCase() !== profile) {
    throw new CliError("AFFINE_TOOL_PROFILE overrides the chosen profile. Update the environment and run setup again.");
  }
  const settings = { AFFINE_MCP_MODE: mode, SETUP_TOOL_PROFILE: profile };

  if (useEnv) {
    if (providedUrl || providedWorkspace) {
      throw new CliError("For --use-env, set AFFINE_BASE_URL and AFFINE_WORKSPACE_ID in the environment or saved config.");
    }
    const effective = loadConfig({ mcpMode: mode });
    createEffectiveToolFilter({ ...effective, toolProfile: profile });
    if (!effective.defaultWorkspaceId) throw new CliError("Set AFFINE_WORKSPACE_ID before running setup --use-env.");
    if (mode !== "native") {
      let discovery: WorkspaceDiscovery;
      try {
        const { auth } = await resolveCliAuth(effective);
        discovery = await discoverWorkspaces(effective.graphqlEndpoint, auth, effective.defaultWorkspaceId);
      } catch {
        throw new CliError("Could not verify the configured AFFiNE account. Check authentication with 'affine-mcp doctor'.");
      }
      if (!discovery.workspaces.length) throw new CliError("The configured workspace is unavailable to the current account.");
    }
    if (mode !== "extended") {
      await verifyNativeSetup(effective.baseUrl, effective.defaultWorkspaceId, effective.nativeMcpToken);
    }
    writeConfigFile({ ...stored, ...settings });
    console.error("Setup settings saved. Supply the same environment credentials to the MCP client if it starts separately.");
  } else if (mode === "native") {
    const defaultUrl = process.env.AFFINE_BASE_URL || stored.AFFINE_BASE_URL || "https://app.affine.pro";
    const rawUrl = providedUrl || await ask(`AFFiNE URL [${defaultUrl}]: `) || defaultUrl;
    const allowInsecureHttp = parseBooleanFlag("AFFINE_ALLOW_INSECURE_HTTP",
      process.env.AFFINE_ALLOW_INSECURE_HTTP || stored.AFFINE_ALLOW_INSECURE_HTTP);
    const baseUrl = validateBaseUrl(rawUrl, { allowInsecureHttp });
    const defaultWorkspace = process.env.AFFINE_WORKSPACE_ID || stored.AFFINE_WORKSPACE_ID || "";
    const workspaceId = (providedWorkspace || await ask(`Workspace ID [${defaultWorkspace}]: `) || defaultWorkspace).trim();
    ensureSetupTarget(baseUrl, workspaceId, stored);
    if (process.env.AFFINE_NATIVE_MCP_TOKEN) {
      throw new CliError("Use setup --mode native --use-env for an environment token or unset AFFINE_NATIVE_MCP_TOKEN before saving a new one.");
    }
    if (fs.existsSync(CONFIG_FILE) && !force && !/^y$/i.test(await ask("Update saved setup? [y/N] "))) return;
    const token = await ask("Workspace MCP token: ", true);
    await verifyNativeSetup(baseUrl, workspaceId, token);
    const next = sameAffineBaseUrl(stored.AFFINE_BASE_URL, baseUrl, { allowInsecureHttp }) ? stored : {
      ...stored, AFFINE_API_TOKEN: "", AFFINE_COOKIE: "", AFFINE_EMAIL: "", AFFINE_PASSWORD: "",
      AFFINE_HEADERS_JSON: "", AFFINE_GRAPHQL_PATH: "",
    };
    writeConfigFile({ ...next, ...settings, AFFINE_BASE_URL: baseUrl, AFFINE_WORKSPACE_ID: workspaceId, AFFINE_NATIVE_MCP_TOKEN: token });
  } else {
    const loginArgs = [
      ...(providedUrl ? ["--url", providedUrl] : []),
      ...(providedWorkspace ? ["--workspace-id", providedWorkspace] : []),
      ...(force ? ["--force"] : []),
    ];
    const saved = await login(loginArgs, async (baseUrl, workspaceId) => {
      ensureSetupTarget(baseUrl, workspaceId, stored);
      if (mode !== "hybrid") return settings;
      if (process.env.AFFINE_NATIVE_MCP_TOKEN) {
        throw new CliError("Use setup --mode hybrid --use-env for an environment token or unset AFFINE_NATIVE_MCP_TOKEN before saving a new one.");
      }
      const token = await ask("Workspace MCP token: ", true);
      await verifyNativeSetup(baseUrl, workspaceId, token);
      return { ...settings, AFFINE_NATIVE_MCP_TOKEN: token };
    });
    if (!saved) return;
  }

  console.error(`Mode: ${mode}, tool profile: ${profile}. Run 'affine-mcp doctor' to verify setup.`);
  await snippet([client]);
}

async function listWorkspaces(args: string[]) {
  const parsedArgs = [...args];
  const asJson = consumeFlags(parsedArgs, "--json");
  ensureNoUnexpectedArgs(parsedArgs, "workspaces");

  const effective = loadConfig();
  let auth: CliAuth;
  try {
    ({ auth } = await resolveCliAuth(effective));
  } catch (error) {
    throw actionableCliError(error, "Workspace listing failed");
  }

  const discovery = await discoverWorkspaces(effective.graphqlEndpoint, auth);
  const items = discovery.workspaces.map(workspace => serializeWorkspace(
    workspace,
    effective.baseUrl,
    effective.defaultWorkspaceId,
  ));
  if (asJson) {
    console.log(JSON.stringify(items, null, 2));
    return;
  }

  console.log(
    "The default workspace is used when an MCP call omits workspaceId. " +
    "It does not limit your account to that workspace.",
  );
  if (effective.defaultWorkspaceId) {
    const current = items.find(workspace => workspace.isDefault);
    console.log(
      current
        ? `Default workspace: ${current.displayName} (${current.id})`
        : `Default workspace: ${effective.defaultWorkspaceId} (not available to this account)`,
    );
  } else {
    console.log("Default workspace: (none selected)");
    console.log("Run 'affine-mcp workspace <id>' after this list to choose one.");
  }
  console.log("");
  if (items.length === 0) {
    console.log("No workspaces are available to this account.");
    return;
  }
  items.forEach((workspace, index) => {
    console.log(
      `${index + 1}) ${workspace.displayName}${workspace.isDefault ? " [default]" : ""} — ${workspace.id}`,
    );
    console.log(`   ${workspace.url}`);
    if (workspace.owner || workspace.memberCount !== null) {
      const metadata = [
        workspace.owner ? `owner: ${workspace.owner}` : "",
        workspace.memberCount === null ? "" : `${workspace.memberCount} member${workspace.memberCount === 1 ? "" : "s"}`,
      ].filter(Boolean).join(", ");
      if (metadata) console.log(`   ${metadata}`);
    }
    if (!workspace.name) console.log("   Workspace name unavailable; the ID and URL are the fallback identifiers.");
  });
  if (discovery.profileError) {
    console.error(`Warning: ${discovery.profileError}`);
    console.error("Workspace membership was verified through GraphQL; names may be fallback labels.");
  }
}

async function switchWorkspace(args: string[]) {
  const parsedArgs = [...args];
  const asJson = consumeFlags(parsedArgs, "--json");
  const workspaceId = parsedArgs.shift();
  ensureNoUnexpectedArgs(parsedArgs, "workspace");

  const effective = loadConfig();
  const stored = loadConfigFile();
  if (stored.AFFINE_BASE_URL && !sameAffineBaseUrl(stored.AFFINE_BASE_URL, effective.baseUrl,
    { allowInsecureHttp: effective.allowInsecureHttp })) {
    throw new CliError(
      "The saved config targets a different AFFiNE base URL. No config was changed. " +
      "Run 'affine-mcp login --url <url>' for the account you want to save, or set AFFINE_WORKSPACE_ID in the MCP client's environment.",
    );
  }
  let auth: CliAuth;
  try {
    ({ auth } = await resolveCliAuth(effective));
  } catch (error) {
    throw actionableCliError(error, "Workspace switch failed");
  }

  let discovery: WorkspaceDiscovery | undefined;
  let selected: WorkspaceSelection;
  if (workspaceId) {
    discovery = await discoverWorkspaces(effective.graphqlEndpoint, auth);
    const match = discovery.workspaces.find(workspace => workspace.id === workspaceId);
    if (!match) {
      throw new CliError(
        `Workspace '${workspaceId}' is not available to the authenticated account. ` +
        "No config was changed.",
      );
    }
    selected = describeWorkspace(match, effective.baseUrl);
  } else {
    selected = await detectWorkspace(effective.graphqlEndpoint, effective.baseUrl, auth);
  }
  if (process.env.AFFINE_WORKSPACE_ID) {
    throw new CliError(
      `Workspace membership verified for ${selected.displayName} (${selected.id}), but AFFINE_WORKSPACE_ID ` +
      `is set to ${process.env.AFFINE_WORKSPACE_ID}, so it overrides saved config. ` +
      `Next step: unset AFFINE_WORKSPACE_ID, then run 'affine-mcp workspace ${selected.id}' again. No config was changed.`,
    );
  }

  const storedAuth = Boolean(
    stored.AFFINE_API_TOKEN
    || stored.AFFINE_COOKIE
    || stored.AFFINE_EMAIL
    || stored.AFFINE_PASSWORD
    || hasAuthenticationHeader(parseConfiguredHeaders(stored.AFFINE_HEADERS_JSON)),
  );
  if (effective.authSource === "env" && storedAuth) {
    throw new CliError(
      "Workspace membership was verified with environment credentials, but saved config contains another credential source. " +
      "No config was changed. Next step: run 'affine-mcp login' after removing the environment credentials, " +
      "or set AFFINE_WORKSPACE_ID in the MCP client's environment.",
    );
  }
  writeConfigFile({
    ...stored,
    AFFINE_WORKSPACE_ID: selected.id,
    AFFINE_NATIVE_MCP_TOKEN: stored.AFFINE_WORKSPACE_ID === selected.id ? stored.AFFINE_NATIVE_MCP_TOKEN : "",
  });
  if (asJson) {
    console.log(JSON.stringify({
      saved: true,
      workspace: serializeWorkspace(selected, effective.baseUrl, selected.id),
      configFile: CONFIG_FILE,
    }, null, 2));
  } else {
    console.error(`✓ Default workspace changed to ${selected.displayName} (${selected.id})`);
    console.error(`Open in AFFiNE: ${selected.url}`);
    console.error("Restart or reconnect your MCP client so it reloads the selected workspace.");
    if (discovery?.profileError) console.error(`Warning: ${discovery.profileError}`);
  }
}

async function status(args: string[]) {
  const parsedArgs = [...args];
  const asJson = consumeFlags(parsedArgs, "--json");
  ensureNoUnexpectedArgs(parsedArgs, "status");
  const effective = loadConfig();
  const summary = buildEffectiveConfigSummary(effective);
  try {
    const { auth, authKind } = await resolveCliAuth(effective);
    const inspection = await inspectConnection(effective.graphqlEndpoint, auth);
    let selectedWorkspace: WorkspaceSelection | undefined;
    let workspaceMembership: "member" | "missing" | "unknown" | null = null;
    let workspaceDiscoveryError: string | undefined;
    if (effective.defaultWorkspaceId) {
      try {
        const discovery = await discoverWorkspaces(effective.graphqlEndpoint, auth);
        const match = discovery.workspaces.find(workspace => workspace.id === effective.defaultWorkspaceId);
        if (match) {
          selectedWorkspace = describeWorkspace(match, effective.baseUrl);
          workspaceMembership = "member";
        } else {
          workspaceMembership = "missing";
        }
        workspaceDiscoveryError = discovery.profileError;
      } catch (error) {
        workspaceMembership = "unknown";
        workspaceDiscoveryError = error instanceof Error ? error.message : String(error);
      }
    }
    if (asJson) {
      console.log(JSON.stringify({
        configFile: CONFIG_FILE,
        configFileExists: summary.configFileExists,
        baseUrl: effective.baseUrl,
        baseUrlSource: summary.sources.baseUrl,
        graphqlEndpoint: effective.graphqlEndpoint,
        workspaceId: effective.defaultWorkspaceId || null,
        workspaceIdSource: summary.sources.workspaceId,
        authKind,
        userName: inspection.userName,
        userEmail: inspection.userEmail,
        workspaceCount: inspection.workspaceCount,
        workspaceName: selectedWorkspace?.displayName || null,
        workspaceUrl: selectedWorkspace?.url || null,
        workspaceMembership,
        workspaceDiscoveryError: workspaceDiscoveryError || null,
      }, null, 2));
      return;
    }

    console.error(`Config: ${CONFIG_FILE} (${summary.configFileExists ? "found" : "not used"})`);
    console.error(`URL:       ${effective.baseUrl} (${summary.sources.baseUrl})`);
    console.error(`GraphQL:   ${effective.graphqlEndpoint}`);
    console.error(`Auth:      ${authKind}`);
    if (selectedWorkspace) {
      console.error(`Workspace: ${selectedWorkspace.displayName} (${selectedWorkspace.id})`);
      console.error(`Workspace URL: ${selectedWorkspace.url}`);
    } else {
      console.error(`Workspace: ${effective.defaultWorkspaceId || "(none)"}`);
    }
    console.error(`Workspace membership: ${workspaceMembership || "not selected"}`);
    if (summary.sources.workspaceId === "env") {
      console.error("Workspace source: environment override. Next step: unset AFFINE_WORKSPACE_ID to use saved config.");
    }
    if (workspaceDiscoveryError) console.error(`Workspace metadata: ${workspaceDiscoveryError}`);
    console.error("");
    console.error(`User: ${inspection.userName} <${inspection.userEmail}>`);
    console.error(`Workspaces: ${inspection.workspaceCount}`);
  } catch (err: any) {
    throw actionableCliError(err, "Connection failed");
  }
}

function logout(args: string[]) {
  ensureNoUnexpectedArgs(args, "logout");
  if (!fs.existsSync(CONFIG_FILE)) {
    console.error("No config file found.");
    return;
  }

  const stored = loadConfigFile();
  const credentialKeys = ["AFFINE_API_TOKEN", "AFFINE_COOKIE", "AFFINE_EMAIL", "AFFINE_PASSWORD", "AFFINE_NATIVE_MCP_TOKEN"];
  let removed = credentialKeys.some((key) => Boolean(stored[key]));
  for (const key of credentialKeys) delete stored[key];

  const rawHeaders = stored.AFFINE_HEADERS_JSON;
  if (rawHeaders) {
    try {
      const parsedHeaders = JSON.parse(rawHeaders);
      if (parsedHeaders && typeof parsedHeaders === "object" && !Array.isArray(parsedHeaders)) {
        const headerEntries = Object.entries(parsedHeaders as Record<string, unknown>);
        const retainedHeaders = headerEntries.filter(
          ([name]) => !/^(authorization|cookie)$/i.test(name),
        );
        if (retainedHeaders.length !== headerEntries.length) {
          removed = true;
          if (retainedHeaders.length > 0) {
            stored.AFFINE_HEADERS_JSON = JSON.stringify(Object.fromEntries(retainedHeaders));
          } else {
            delete stored.AFFINE_HEADERS_JSON;
          }
        }
      }
    } catch {
      // Invalid header JSON is ignored by runtime config and is not an active credential source.
    }
  }

  if (!removed) {
    console.error("No saved credentials found.");
    return;
  }
  if (Object.keys(stored).length > 0) {
    writeConfigFile(stored);
    console.error(`Removed saved credentials; preserved runtime settings in ${CONFIG_FILE}`);
    return;
  }
  fs.unlinkSync(CONFIG_FILE);
  console.error(`Removed ${CONFIG_FILE}`);
}

function configPath(args: string[]) {
  ensureNoUnexpectedArgs(args, "config-path");
  console.log(CONFIG_FILE);
}

function showConfig(args: string[]) {
  const parsedArgs = [...args];
  const asJson = consumeFlags(parsedArgs, "--json");
  ensureNoUnexpectedArgs(parsedArgs, "show-config");

  const summary = buildEffectiveConfigSummary();
  if (asJson) {
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  console.log(`Config file: ${summary.configFile} (${summary.configFileExists ? "found" : "missing"})`);
  console.log(`Base URL: ${summary.baseUrl} (${summary.sources.baseUrl})`);
  console.log(`GraphQL path: ${summary.graphqlPath} (${summary.sources.graphqlPath})`);
  console.log(`GraphQL endpoint: ${summary.graphqlEndpoint}`);
  console.log(
    `Additional headers: ${summary.additionalHeadersConfigured ? "configured" : "(unset)"} ` +
    `(${summary.sources.additionalHeaders})`,
  );
  console.log(`Auth mode: ${summary.authMode} (${summary.sources.authMode})`);
  console.log(`Auth kind: ${summary.authKind}`);
  console.log(`Workspace: ${summary.workspaceId || "(none)"} (${summary.sources.workspaceId})`);
  if (summary.apiToken) console.log(`API token: ${summary.apiToken} (${summary.sources.apiToken})`);
  if (summary.cookie) console.log(`Cookie: ${summary.cookie} (${summary.sources.cookie})`);
  if (summary.email) console.log(`Email: ${summary.email} (${summary.sources.email})`);
  if (summary.publicBaseUrl) console.log(`Public base URL: ${summary.publicBaseUrl} (${summary.sources.publicBaseUrl})`);
  if (summary.oauthIssuerUrl) console.log(`OAuth issuer URL: ${summary.oauthIssuerUrl} (${summary.sources.oauthIssuerUrl})`);
  if (summary.authMode === "oauth") {
    console.log(`OAuth scopes: ${summary.oauthScopes.join(", ")} (${summary.sources.oauthScopes})`);
    console.log(
      `OAuth clock skew: ${summary.oauthClockSkewSeconds}s (${summary.sources.oauthClockSkewSeconds})`,
    );
  }
  console.log(`Transport: ${summary.transportMode} (${summary.sources.transportMode})`);
  console.log(`Login at start: ${summary.loginAtStart} (${summary.sources.loginAtStart})`);
  console.log(`HTTP bind: ${summary.http.host}:${summary.http.port} (${summary.sources.httpHost}/${summary.sources.httpPort})`);
  console.log(`HTTP auth token: ${summary.http.authToken || "(unset)"} (${summary.sources.httpAuthToken})`);
  console.log(
    `HTTP allowed origins: ${summary.http.allowedOrigins.join(", ") || "loopback only"} ` +
    `(${summary.sources.httpAllowedOrigins})`,
  );
  console.log(
    `HTTP allow all origins: ${summary.http.allowAllOrigins} (${summary.sources.httpAllowAllOrigins})`,
  );
}

type DoctorCheck = { name: string; ok: boolean; detail: string; code?: string };

function doctorAuthFailure(error: unknown, authKind: string): string {
  if (authKind === "none") {
    return "Could not configure AFFiNE authentication. Run 'affine-mcp login' or check the configured credentials.";
  }
  const message = error instanceof Error ? error.message : "";
  if (/\b401\b|unauthenticated|session expired|invalid token|authentication required/i.test(message)) {
    return authKind === "email-password"
      ? "AFFiNE rejected the saved account credentials. Check the email and password and run 'affine-mcp login' again."
      : "AFFiNE rejected the credential or session. Run 'affine-mcp login' again, or refresh the credential supplied by the client environment.";
  }
  if (/\b403\b|forbidden|access denied|permission denied/i.test(message)) {
    return "AFFiNE denied access. Check account and workspace permissions.";
  }
  return "Could not verify connection and authentication. Check the configured AFFiNE endpoint and credentials.";
}

async function checkExtendedDoctor(effective: ServerConfig, checks: DoctorCheck[]): Promise<string> {
  let authKind: string = resolveConfiguredAuth(effective).kind;
  let doctorAuth: CliAuth | undefined;
  try {
    const { auth, authKind: resolvedAuthKind } = await resolveCliAuth(effective);
    doctorAuth = auth;
    authKind = resolvedAuthKind;
    checks.push({
      name: "auth-configured",
      ok: true,
      detail: `Using ${resolvedAuthKind}`,
    });

    try {
      const data = await inspectConnection(effective.graphqlEndpoint, auth);
      checks.push({
        name: "graphql-auth",
        ok: true,
        detail: `${data.userEmail} (${data.workspaceCount} workspace(s))`,
      });
    } catch (err: any) {
      checks.push({
        name: "graphql-auth",
        ok: false,
        detail: doctorAuthFailure(err, resolvedAuthKind),
      });
    }
  } catch (err: any) {
    checks.push({
      name: "auth-configured",
      ok: false,
      detail: doctorAuthFailure(err, authKind),
    });
  }

  if (!effective.defaultWorkspaceId) {
    checks.push({
      name: "workspace-membership",
      ok: true,
      detail: "Skipped because no default workspace is selected. Run affine-mcp workspaces, then affine-mcp workspace <id>.",
    });
    checks.push({
      name: "realtime-root-read",
      ok: true,
      detail: "Skipped because no default workspace is selected.",
    });
  } else if (doctorAuth) {
    try {
      const discovery = await discoverWorkspaces(effective.graphqlEndpoint, doctorAuth, effective.defaultWorkspaceId);
      const selected = discovery.workspaces.find(workspace => workspace.id === effective.defaultWorkspaceId);
      checks.push({
        name: "workspace-membership",
        ok: Boolean(selected),
        detail: selected
          ? `${workspaceDisplayName(selected)} (${selected.id}) is available to the authenticated account`
          : `Workspace '${effective.defaultWorkspaceId}' is not available to the authenticated account. Run affine-mcp workspaces.`,
      });
      const diagnostic = selected?.profileError;
      const sync = selected?.syncStatus;
      checks.push({
        name: "realtime-root-read",
        ok: selected?.profileStatus === "available",
        detail: selected?.profileStatus === "available"
          ? `Read workspace root metadata for ${workspaceDisplayName(selected)} (${selected.id})`
          : diagnostic?.detail ?? "Could not read workspace root metadata over realtime. Check the workspace URL, membership, and session, then retry.",
        ...(diagnostic && { code: diagnostic.code }),
      });
      if (sync) {
        checks.push({
          name: "realtime-capabilities",
          ok: true,
          detail: `${sync.mode} sync${sync.mode === "batch" ? ` protocol ${sync.protocolVersion}` : ""}. ` +
            (sync.writesSupported ? "Reads and writes enabled by the sync protocol." : "Read-only in the current configuration."),
        });
      }
    } catch (error) {
      checks.push({
        name: "workspace-membership",
        ok: false,
        detail: doctorAuthFailure(error, authKind),
      });
      checks.push({
        name: "realtime-root-read",
        ok: false,
        detail: "Skipped because workspace membership could not be confirmed.",
      });
    }
  } else {
    checks.push({
      name: "workspace-membership",
      ok: false,
      detail: "Skipped because authentication did not resolve.",
    });
    checks.push({
      name: "realtime-root-read",
      ok: false,
      detail: "Skipped because authentication did not resolve.",
    });
  }

  return authKind;
}

async function doctor(args: string[]) {
  const parsedArgs = [...args];
  const asJson = consumeFlags(parsedArgs, "--json");
  ensureNoUnexpectedArgs(parsedArgs, "doctor");

  const effective = loadConfig();
  const summary = buildEffectiveConfigSummary(effective);
  const checks: DoctorCheck[] = [];

  checks.push({
    name: "config-source",
    ok: true,
    detail: summary.configFileExists
      ? `Environment overrides and ${summary.configFile}`
      : "Environment variables and built-in defaults (saved config is optional)",
  });

  const { fetch } = await import("undici");
  const healthController = new AbortController();
  const healthTimer = setTimeout(() => healthController.abort(), CLI_FETCH_TIMEOUT_MS);
  try {
    const response = await fetch(summary.baseUrl, { signal: healthController.signal });
    await response.body?.cancel();
    checks.push({
      name: "base-url",
      ok: true,
      detail: `Reachable (HTTP ${response.status})`,
    });
  } catch (err: any) {
    checks.push({
      name: "base-url",
      ok: false,
      detail: err?.message || "Could not reach base URL",
    });
  } finally {
    clearTimeout(healthTimer);
  }

  const mode = effective.mcpMode ?? "extended";
  checks.push({
    name: "mcp-mode",
    ok: true,
    detail: mode === "native" ? "Native workspace MCP read and search tools only."
      : mode === "hybrid" ? "Extended MCP tools and native workspace MCP read and search."
        : "Extended MCP tools.",
  });
  const authKind = mode === "native" ? "native-token" : await checkExtendedDoctor(effective, checks);
  if (mode !== "extended") {
    try {
      await verifyNativeSetup(effective.baseUrl, effective.defaultWorkspaceId, effective.nativeMcpToken);
      checks.push({
        name: "native-mcp",
        ok: true,
        detail: "Workspace MCP endpoint is ready for read or search.",
      });
    } catch (error) {
      checks.push({ name: "native-mcp", ok: false, detail: error instanceof CliError ? error.message : nativeFailureHint(error) });
    }
  }

  let filterSummary: {
    profile: string | null;
    disabledGroups: string[];
    disabledTools: string[];
    enabledToolCount: number | null;
    totalToolCount: number | null;
  } = {
    profile: null,
    disabledGroups: [],
    disabledTools: [],
    enabledToolCount: null,
    totalToolCount: null,
  };
  try {
    const { createEffectiveToolFilter } = await import("./toolSurface.js");
    const filter = createEffectiveToolFilter(effective);
    assertOAuthServiceWritePolicy({
      authMode: effective.authMode,
      allowServiceWrites: effective.oauthAllowServiceWrites,
      enabledWriteTools: filter.enabledWriteTools,
    });
    filterSummary = {
      profile: filter.profile,
      disabledGroups: [...filter.disabledGroups].sort(),
      disabledTools: [...filter.disabledTools].sort(),
      enabledToolCount: filter.enabledTools.length,
      totalToolCount: filter.totalToolCount,
    };
    checks.push({
      name: "tool-filter",
      ok: true,
      detail: `profile=${filter.profile}; enabled=${filter.enabledTools.length}/${filter.totalToolCount}; ` +
        `disabled groups=${filterSummary.disabledGroups.join(",") || "(none)"}; ` +
        `disabled tools=${filterSummary.disabledTools.join(",") || "(none)"}`,
    });
  } catch (error) {
    checks.push({
      name: "tool-filter",
      ok: false,
      detail: error instanceof Error ? error.message : String(error),
    });
  }

  if (effective.transportMode === "http") {
    try {
      const allowUnauthenticated = parseBooleanFlag(
        "AFFINE_MCP_HTTP_ALLOW_UNAUTHENTICATED", process.env.AFFINE_MCP_HTTP_ALLOW_UNAUTHENTICATED,
      );
      const allowQueryToken = parseBooleanFlag(
        "AFFINE_MCP_HTTP_ALLOW_QUERY_TOKEN", process.env.AFFINE_MCP_HTTP_ALLOW_QUERY_TOKEN,
      );
      if (effective.authMode === "oauth" && (allowUnauthenticated || allowQueryToken)) {
        throw new Error("OAuth mode forbids AFFINE_MCP_HTTP_ALLOW_UNAUTHENTICATED and AFFINE_MCP_HTTP_ALLOW_QUERY_TOKEN.");
      }
      const loopbackHost = isLoopbackHostname(effective.http.host);
      const protectedHttp = effective.authMode === "oauth" || Boolean(effective.http.authToken);
      const address = effective.http.host + ":" + effective.http.port;
      checks.push({
        name: "http-exposure",
        ok: loopbackHost || protectedHttp || allowUnauthenticated,
        detail: loopbackHost ? "Loopback bind on " + address
          : protectedHttp ? "Protected bind on " + address
          : allowUnauthenticated ? "Explicitly enabled unauthenticated bind on " + address
          : "Non-loopback bearer deployments require AFFINE_MCP_HTTP_TOKEN",
      });
    } catch (error) {
      checks.push({ name: "http-exposure", ok: false, detail: error instanceof Error ? error.message : String(error) });
    }
  }

  if (summary.authMode === "oauth") {
    checks.push({
      name: "oauth-transport",
      ok: effective.transportMode === "http",
      detail: effective.transportMode === "http"
        ? "HTTP transport enabled"
        : "OAuth mode requires MCP_TRANSPORT=http",
    });
    const oauthReady = Boolean(summary.publicBaseUrl && summary.oauthIssuerUrl && summary.oauthScopes.length > 0);
    if (!oauthReady || !effective.publicBaseUrl || !effective.oauthIssuerUrl) {
      checks.push({
        name: "oauth-config",
        ok: false,
        detail: "OAuth mode requires AFFINE_MCP_PUBLIC_BASE_URL and AFFINE_OAUTH_ISSUER_URL",
      });
    } else {
      const oauthConfig = {
        publicBaseUrl: effective.publicBaseUrl,
        issuerUrl: effective.oauthIssuerUrl,
        scopes: effective.oauthScopes,
        clockSkewSeconds: effective.oauthClockSkewSeconds,
      };
      try {
        const { probeOAuthReadiness, validateOAuthConfig } = await import("./oauth.js");
        validateOAuthConfig(oauthConfig, {
          allowAnyOrigin: effective.http.allowAllOrigins,
          httpAuthToken: effective.http.authToken,
        });
        checks.push({
          name: "oauth-config",
          ok: true,
          detail: `${summary.publicBaseUrl} -> ${summary.oauthIssuerUrl}`,
        });
        try {
          const readiness = await probeOAuthReadiness(oauthConfig);
          checks.push({
            name: "oauth-discovery",
            ok: true,
            detail: `${readiness.issuer} (${readiness.jwksUri})`,
          });
        } catch (err: any) {
          checks.push({
            name: "oauth-discovery",
            ok: false,
            detail: err?.message || "OAuth discovery or JWKS probe failed",
          });
        }
      } catch (err: any) {
        checks.push({
          name: "oauth-config",
          ok: false,
          detail: err?.message || "OAuth configuration is invalid",
        });
      }
    }
  }

  const ok = checks.every((check) => check.ok);

  if (asJson) {
    console.log(JSON.stringify({
      ok,
      config: summary,
      checks,
      mode,
      authKind,
      filter: filterSummary,
    }, null, 2));
    if (!ok) process.exitCode = 1;
    return;
  }

  console.log(`Doctor: ${ok ? "OK" : "FAILED"}`);
  console.log(`Base URL: ${summary.baseUrl}`);
  console.log(`GraphQL endpoint: ${summary.graphqlEndpoint}`);
  console.log(`Auth mode: ${summary.authMode}`);
  console.log(`MCP mode: ${mode}`);
  console.log(
    `Tool filter: ${filterSummary.profile || "invalid"} ` +
    `(${filterSummary.enabledToolCount ?? "?"}/${filterSummary.totalToolCount ?? "?"} enabled)`,
  );
  for (const check of checks) {
    console.log(`${check.ok ? "✓" : "✗"} ${check.name}: ${check.detail}`);
  }
  if (!ok) {
    throw new CliError("Doctor checks failed.");
  }
}

async function getSnippetEnv(): Promise<Record<string, string>> {
  const { createEffectiveToolFilter } = await import("./toolSurface.js");
  const effective = loadConfig();
  const env: Record<string, string> = {};
  if (effective.baseUrl) env.AFFINE_BASE_URL = effective.baseUrl;
  const filter = createEffectiveToolFilter(effective);
  env.AFFINE_MCP_MODE = filter.mode;
  env.AFFINE_TOOL_PROFILE = filter.profile;
  // Moving a snapshot to another client must preserve local access limits.
  for (const key of [
    "AFFINE_ALLOWED_WORKSPACES",
    "AFFINE_ALLOWED_DOCUMENTS",
    "AFFINE_ALLOWED_TOOLS",
    "AFFINE_DISABLED_GROUPS",
    "AFFINE_DISABLED_TOOLS",
  ]) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  if (effective.allowInsecureHttp) env.AFFINE_ALLOW_INSECURE_HTTP = "true";
  if (effective.defaultWorkspaceId) env.AFFINE_WORKSPACE_ID = effective.defaultWorkspaceId;
  if (effective.nativeMcpToken !== undefined) env.AFFINE_NATIVE_MCP_TOKEN = effective.nativeMcpToken;
  if (filter.mode !== "native") {
    if (effective.graphqlPath !== "/graphql") env.AFFINE_GRAPHQL_PATH = effective.graphqlPath;
    const headers = withoutAuthenticationHeaders(effective.headers);
    if (headers) env.AFFINE_HEADERS_JSON = JSON.stringify(headers);
    if (effective.apiToken) {
      env.AFFINE_API_TOKEN = effective.apiToken;
    } else if (effective.cookie) {
      env.AFFINE_COOKIE = effective.cookie;
    } else if (effective.email && effective.password) {
      env.AFFINE_EMAIL = effective.email;
      env.AFFINE_PASSWORD = effective.password;
      if (effective.loginAtStart !== "async") env.AFFINE_LOGIN_AT_START = effective.loginAtStart;
    }
  }
  if (effective.authMode === "oauth") {
    env.AFFINE_MCP_AUTH_MODE = "oauth";
    if (effective.publicBaseUrl) env.AFFINE_MCP_PUBLIC_BASE_URL = effective.publicBaseUrl;
    if (effective.oauthIssuerUrl) env.AFFINE_OAUTH_ISSUER_URL = effective.oauthIssuerUrl;
    if (effective.oauthScopes.length > 0) env.AFFINE_OAUTH_SCOPES = effective.oauthScopes.join(" ");
  }
  return env;
}

async function snippet(args: string[]) {
  const parsedArgs = [...args];
  const includeEnv = consumeFlags(parsedArgs, "--env");
  const target = parsedArgs[0];
  if (!target) throw new CliError(`Usage: ${COMMANDS.snippet.usage}`);
  if (!["claude", "cursor", "codex", "all"].includes(target)) {
    throw new CliError(`Unknown snippet target '${target}'. Expected claude, cursor, codex, or all.`);
  }
  ensureNoUnexpectedArgs(parsedArgs.slice(1), "snippet");
  const env = includeEnv ? await getSnippetEnv() : undefined;
  if (includeEnv) {
    console.error(
      "Warning: --env copies credentials, custom headers, and the current default workspace into the snippet. " +
      "The values are a snapshot; remove and regenerate this snippet after re-login or workspace changes.",
    );
  } else {
    console.error("Recommended: omit --env so the MCP client reads the current saved login settings.");
  }

  const client = { mcpServers: { affine: { command: "affine-mcp", env } } };
  if (target === "claude" || target === "cursor") {
    console.log(JSON.stringify(client, null, 2));
    return;
  }
  const codex = env
    ? `codex mcp add affine ${buildCodexEnvironmentArguments(env)} -- affine-mcp`
    : "codex mcp add affine -- affine-mcp";
  console.log(target === "codex" ? codex : JSON.stringify({ claude: client, cursor: client, codex }, null, 2));
}

async function repairProperties(args: string[]) {
  const remaining = [...args];
  const workspaceId = consumeOption(remaining, "--workspace-id");
  const expectedRevision = consumeOption(remaining, "--expected-revision");
  const apply = consumeFlags(remaining, "--apply");
  consumeFlags(remaining, "--json");
  const options = args.filter(arg => arg.startsWith("--"));
  if (remaining.length || new Set(options).size !== options.length) {
    throw new CliError("Invalid or duplicate options. See 'affine-mcp repair-doc-properties --help'.");
  }
  if (!workspaceId || workspaceId.length > 256 || workspaceId === "." || workspaceId === ".."
    || /^-|[\s\u0000-\u001f\u007f/\\,%?#]/u.test(workspaceId)) {
    throw new CliError("Provide an explicit workspace ID with --workspace-id.");
  }
  if (apply !== (expectedRevision !== undefined) || (expectedRevision && !/^[a-f0-9]{64}$/.test(expectedRevision))) {
    throw new CliError("Use --apply and --expected-revision together with the revision from a preview.");
  }

  try {
    const config = loadConfig();
    const { createEffectiveToolFilter } = await import("./toolSurface.js");
    const filter = createEffectiveToolFilter(config);
    // A repair spans the whole properties table, including deletions.
    const required = ["list_doc_properties"];
    if (apply) required.push("set_doc_property", "clear_doc_property");
    for (const name of required) {
      if (!filter.isEnabled(name)) {
        throw new CliError("The current mode or access policy does not permit this workspace operation.");
      }
      filter.accessPolicy.assertAllowed(name, { workspaceId });
    }
    if (apply) {
      assertOAuthServiceWritePolicy({
        authMode: config.authMode,
        allowServiceWrites: config.oauthAllowServiceWrites,
        enabledWriteTools: filter.enabledWriteTools,
      });
    }
    const { auth } = await resolveCliAuth(config);
    const { repairDocProperties } = await import("./propertyRepair.js");
    const result = await repairDocProperties({
      workspaceId,
      endpoint: config.graphqlEndpoint,
      cookie: auth.cookie,
      bearer: auth.token,
      ...(apply && { expectedRevision }),
    });
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    if (error instanceof CliError) throw error;
    if (error instanceof ToolFailure) {
      throw new CliError([error.message, error.recoveryGuidance].filter(Boolean).join(" "));
    }
    throw new CliError(apply
      ? "Could not confirm the property repair. Check the workspace and run a fresh preview before retrying."
      : "Could not preview the property repair. Check the configuration and realtime access with 'affine-mcp doctor'.");
  }
}

function help(args: string[]) {
  if (args.length > 1) {
    throw new CliError("Usage: affine-mcp help [command]");
  }
  printHelp(args[0]);
}

const COMMANDS: Record<string, CliCommandDefinition> = {
  help: {
    summary: "Show CLI help",
    usage: "affine-mcp help [command]",
    handler: help,
  },
  setup: {
    summary: "Guide first-time login, tool profile, and MCP client setup",
    usage: "affine-mcp setup [--mode extended|native|hybrid] [--profile <name>] [--client codex|claude|cursor] [--url <url>] [--workspace-id <id>] [--use-env] [--force]",
    handler: setup,
  },
  login: {
    summary: "Interactive login and config bootstrap",
    usage: "affine-mcp login [--url <url>] [--graphql-path <path>] [--token <token> | --cookie-stdin] [--workspace-id <id>] [--save-credentials] [--force]",
    handler: async args => { await login(args); },
  },
  workspaces: {
    summary: "List account workspaces without changing config",
    usage: "affine-mcp workspaces [--json]",
    handler: listWorkspaces,
  },
  workspace: {
    summary: "Validate and set the default workspace",
    usage: "affine-mcp workspace [workspace-id] [--json]",
    handler: switchWorkspace,
  },
  status: {
    summary: "Test the effective config and print current user info",
    usage: "affine-mcp status [--json]",
    handler: status,
  },
  logout: {
    summary: "Remove saved credentials and preserve runtime settings",
    usage: "affine-mcp logout",
    handler: logout,
  },
  "config-path": {
    summary: "Print the config file path",
    usage: "affine-mcp config-path",
    handler: configPath,
  },
  "show-config": {
    summary: "Print the effective config (redacted)",
    usage: "affine-mcp show-config [--json]",
    handler: showConfig,
  },
  doctor: {
    summary: "Run local config and connectivity diagnostics",
    usage: "affine-mcp doctor [--json]",
    handler: doctor,
  },
  "repair-doc-properties": {
    summary: "Preview a workspace property repair as JSON. Apply only with the preview revision.",
    usage: "affine-mcp repair-doc-properties --workspace-id <id> [--apply --expected-revision <revision>] [--json]",
    handler: repairProperties,
  },
  snippet: {
    summary: "Print ready-to-paste Claude/Cursor/Codex snippets",
    usage: "affine-mcp snippet <claude|cursor|codex|all> [--env]",
    handler: snippet,
  },
};

function getCommand(name: string): CliCommandDefinition | undefined {
  return Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined;
}

export async function runCli(command: string, args: string[] = []): Promise<boolean> {
  const normalizedCommand = command.trim().toLowerCase();
  const definition = getCommand(normalizedCommand);
  if (!definition) return false;
  try {
    if (args.length === 1 && parseFlag(args, "-h", "--help")) {
      printHelp(normalizedCommand);
    } else {
      await definition.handler(args);
    }
  } catch (err) {
    if (!(err instanceof Error)) throw err;
    console.error(`✗ ${err.message}`);
    process.exitCode = 1;
  } finally {
    closeNonInteractiveReader();
  }
  return true;
}
