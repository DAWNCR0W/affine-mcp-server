import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { createRequire } from "module";

import {
  isRemotePlainHttpUrl,
  parseBooleanFlag,
} from "./networkSecurity.js";
import {
  hasAuthenticationHeader,
  resolveConfiguredAuth,
  withoutAuthenticationHeaders,
  type ConfiguredAuthKind,
  type ConfiguredAuthSource,
} from "./util/configuredAuth.js";

const require = createRequire(import.meta.url);
const pkg = require("../package.json");
export const VERSION: string = pkg.version;
export const DEFAULT_AFFINE_BASE_URL = "http://localhost:3010";

/**
 * AFFiNE gates GraphQL/REST requests behind a minimum web-client version,
 * advertised via the `x-affine-version` request header. Newer / self-hosted
 * servers reject sign-in with `403 ACTION_FORBIDDEN`
 * (`UNSUPPORTED_CLIENT_VERSION`) when the header is missing. This is the
 * HTTP counterpart to `AFFINE_WS_CLIENT_VERSION` (used for the realtime
 * socket); override it if your deployment pins a different minimum.
 */
export const AFFINE_CLIENT_VERSION: string =
  process.env.AFFINE_CLIENT_VERSION || "0.26.0";

export type NativeMcpMode = "extended" | "native" | "hybrid";

export function nativeMode(env: NodeJS.ProcessEnv = process.env): NativeMcpMode {
  const mode = env.AFFINE_MCP_MODE?.trim() || "extended";
  if (mode === "extended" || mode === "native" || mode === "hybrid") return mode;
  throw new Error("AFFINE_MCP_MODE must be extended, native, or hybrid.");
}

export type TransportMode = "stdio" | "http";
export type LoginAtStartMode = "async" | "sync";

export type HttpServerConfig = {
  host: string;
  port: number;
  authToken?: string;
  allowedOrigins: string[];
  allowAllOrigins: boolean;
};

export type ServerConfig = {
  mcpMode?: NativeMcpMode;
  nativeMcpToken?: string;
  allowInsecureHttp?: boolean;
  toolProfile?: string;
  baseUrl: string;
  graphqlEndpoint: string;
  apiToken?: string;
  cookie?: string;
  headers?: Record<string, string>;
  graphqlPath: string;
  email?: string;
  password?: string;
  defaultWorkspaceId?: string;
  authKind: ConfiguredAuthKind;
  authSource: ConfiguredAuthSource;
  authMode: "bearer" | "oauth";
  publicBaseUrl?: string;
  oauthIssuerUrl?: string;
  oauthScopes: string[];
  oauthClockSkewSeconds: number;
  transportMode: TransportMode;
  loginAtStart: LoginAtStartMode;
  http: HttpServerConfig;
  oauthAllowServiceWrites: boolean;
};

/** Config file location: $XDG_CONFIG_HOME/affine-mcp/config, or ~/.config/affine-mcp/config by default. */
const CONFIG_DIR = path.join(
  process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"),
  "affine-mcp"
);
export const CONFIG_FILE = path.join(CONFIG_DIR, "config");

/** Read key=value config file, returns empty object if missing */
export function loadConfigFile(): Record<string, string> {
  if (!fs.existsSync(CONFIG_FILE)) return {};
  const content = fs.readFileSync(CONFIG_FILE, "utf-8");
  const result: Record<string, string> = {};
  for (const line of content.split("\n")) {
    const trimmed = line.replace(/\r$/, "").trimStart();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    result[trimmed.slice(0, eq).trimEnd()] = trimmed.slice(eq + 1);
  }
  return result;
}

/** Write config file atomically with 600 permissions (temp + rename). */
export function writeConfigFile(vars: Record<string, string>) {
  const lines = [
    "# AFFiNE MCP Server configuration",
    "# Managed by the affine-mcp CLI",
    `# ${new Date().toISOString()}`,
  ];
  for (const [key, value] of Object.entries(vars)) {
    if (/[\r\n=]/.test(key) || /[\r\n]/.test(value)) {
      throw new Error("Saved config keys and values must fit on a single line.");
    }
    if (value) lines.push(`${key}=${value}`);
  }
  lines.push("");
  fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  const staging = fs.mkdtempSync(path.join(CONFIG_DIR, ".config-"));
  const tmpFile = path.join(staging, "config");
  try {
    fs.writeFileSync(tmpFile, lines.join("\n"), { mode: 0o600, flag: "wx" });
    fs.renameSync(tmpFile, CONFIG_FILE);
  } finally {
    fs.rmSync(staging, { force: true, recursive: true });
  }
}

export type BaseUrlValidationOptions = {
  allowInsecureHttp?: boolean;
  insecureHttpOptInName?: string;
  label?: string;
  warnOnInsecureHttp?: boolean;
};

/** Validate and sanitize a base URL. Throws on invalid or dangerous URLs. */
export function validateBaseUrl(
  input: string,
  options: BaseUrlValidationOptions = {},
): string {
  let parsed: URL;
  try {
    parsed = new URL(input);
  } catch {
    throw new Error(`Invalid URL: ${input}`);
  }
  // Reject credentials embedded in URL (SSRF vector)
  if (parsed.username || parsed.password) {
    throw new Error("URL must not contain embedded credentials (user:pass@host)");
  }
  // Only allow http and https schemes
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported URL scheme: ${parsed.protocol} (only http/https allowed)`);
  }
  if (isRemotePlainHttpUrl(parsed)) {
    const label = options.label || "URL";
    if (!options.allowInsecureHttp) {
      const optIn = options.insecureHttpOptInName
        ? ` Set ${options.insecureHttpOptInName}=true only for a trusted private network.`
        : "";
      throw new Error(`${label} must use HTTPS for non-loopback destinations.${optIn}`);
    }
    if (options.warnOnInsecureHttp !== false) {
      console.warn(
        `[affine-mcp] WARNING: ${label} uses plain HTTP for a non-loopback destination. ` +
          "Credentials and content are not protected in transit.",
      );
    }
  }
  // Return normalized URL without trailing slash
  return parsed.origin + parsed.pathname.replace(/\/+$/, "");
}

function validateOAuthIssuerUrl(input: string): string {
  const issuer = input.trim();
  const label = "AFFINE_OAUTH_ISSUER_URL";
  validateBaseUrl(issuer, { label });
  if (!/^https?:\/\//i.test(issuer) || /[?#]/.test(issuer)) {
    throw new Error(`${label} must be an absolute HTTP(S) URL without a query string or fragment.`);
  }
  // Path delimiters are part of the issuer identifier used in metadata and tokens.
  return issuer;
}

/** Compare a saved endpoint with the effective URL without logging stale settings. */
export function sameAffineBaseUrl(
  savedUrl: string | undefined,
  baseUrl: string,
  options: BaseUrlValidationOptions = {},
): boolean {
  if (!savedUrl) return false;
  try {
    return validateBaseUrl(savedUrl, { ...options, warnOnInsecureHttp: false }) === baseUrl;
  } catch {
    return false;
  }
}

/** Validate a same-origin GraphQL path and normalize its leading slash. */
export function validateGraphqlPath(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) {
    throw new Error("AFFINE_GRAPHQL_PATH must not be empty.");
  }
  if (trimmed.includes("?") || trimmed.includes("#")) {
    throw new Error("AFFINE_GRAPHQL_PATH must not include a query string or fragment.");
  }
  if (/^[a-z][a-z\d+.-]*:/i.test(trimmed) || trimmed.startsWith("//")) {
    throw new Error("AFFINE_GRAPHQL_PATH must be a path, not an absolute URL.");
  }
  return `/${trimmed.replace(/^\/+/, "")}`.replace(/\/$/, "") || "/";
}

/**
 * Build the exact GraphQL endpoint used by the CLI and runtime.
 *
 * `options` must be forwarded from the caller that validated `baseUrl`: this
 * helper re-validates the URL, so dropping the plain-HTTP opt-in here makes a
 * granted `AFFINE_ALLOW_INSECURE_HTTP=true` opt-in fail with
 * "must use HTTPS for non-loopback destinations".
 */
export function buildGraphqlEndpoint(
  baseUrl: string,
  graphqlPath: string,
  options: BaseUrlValidationOptions = {},
): string {
  return `${validateBaseUrl(baseUrl, options)}${validateGraphqlPath(graphqlPath)}`;
}

/**
 * Helper: read env var with config file fallback.
 * Environment variables always take priority over the config file.
 */
function env(name: string, file: Record<string, string>, fallback?: string): string | undefined {
  return process.env[name] || file[name] || fallback;
}

function parseHeadersJson(raw?: string): Record<string, string> | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      console.warn("Failed to parse AFFINE_HEADERS_JSON; expected a JSON object of string headers.");
      return undefined;
    }
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value !== "string") {
        console.warn(`Ignoring non-string AFFINE_HEADERS_JSON value for header '${key}'.`);
        continue;
      }
      headers[key] = value;
    }
    const sensitiveKeys = Object.keys(headers).filter((k) => /^(authorization|cookie)$/i.test(k));
    if (sensitiveKeys.length) {
      console.warn(
        `WARNING: AFFINE_HEADERS_JSON contains sensitive key(s): ${sensitiveKeys.join(", ")}. ` +
        `Authentication headers are normalized with explicit credential precedence.`
      );
    }
    return headers;
  } catch {
    console.warn("Failed to parse AFFINE_HEADERS_JSON; ignoring.");
    return undefined;
  }
}

const AUTH_CREDENTIAL_VARIABLES = [
  "AFFINE_API_TOKEN",
  "AFFINE_COOKIE",
  "AFFINE_EMAIL",
  "AFFINE_PASSWORD",
] as const;

/**
 * Resolve authentication as one source-scoped group.
 *
 * Mixing individual keys first and choosing an auth method afterwards lets a
 * saved token or cookie outrank environment email/password credentials. Once
 * the environment provides any authentication value, all saved authentication
 * values are ignored while unrelated saved headers remain available.
 */
function resolveAuthenticationConfig(file: Record<string, string>) {
  const environmentHeadersJson = process.env.AFFINE_HEADERS_JSON;
  const savedHeadersJson = file.AFFINE_HEADERS_JSON;
  const headersSource = environmentHeadersJson
    ? "env"
    : savedHeadersJson
      ? "config"
      : "unset";
  let headers = parseHeadersJson(environmentHeadersJson || savedHeadersJson);

  const environmentProvidesAuthentication = AUTH_CREDENTIAL_VARIABLES.some(
    (name) => Boolean(process.env[name]),
  ) || (headersSource === "env" && hasAuthenticationHeader(headers));

  const environmentHasEmail = Boolean(process.env.AFFINE_EMAIL);
  const environmentHasPassword = Boolean(process.env.AFFINE_PASSWORD);
  if (
    environmentProvidesAuthentication &&
    environmentHasEmail !== environmentHasPassword &&
    Boolean(file.AFFINE_EMAIL || file.AFFINE_PASSWORD)
  ) {
    console.warn(
      "[affine-mcp] WARNING: Environment provides only one of AFFINE_EMAIL or AFFINE_PASSWORD. " +
        "Saved email/password credentials are ignored; set both environment variables to use email/password authentication.",
    );
  }

  const credentials = environmentProvidesAuthentication ? process.env : file;
  if (environmentProvidesAuthentication && headersSource === "config") {
    headers = withoutAuthenticationHeaders(headers);
  }
  const savedAuthenticationConfigured = AUTH_CREDENTIAL_VARIABLES.some((name) => Boolean(file[name]))
    || (headersSource === "config" && hasAuthenticationHeader(headers));
  const authSource: ConfiguredAuthSource = environmentProvidesAuthentication
    ? "env"
    : savedAuthenticationConfigured ? "config" : "unset";

  return resolveConfiguredAuth({
    apiToken: credentials.AFFINE_API_TOKEN || undefined,
    cookie: credentials.AFFINE_COOKIE || undefined,
    email: credentials.AFFINE_EMAIL || undefined,
    password: credentials.AFFINE_PASSWORD || undefined,
    headers,
    source: authSource,
  });
}

function parseAuthMode(raw: string | undefined): "bearer" | "oauth" {
  if (!raw) return "bearer";
  const normalized = raw.trim().toLowerCase();
  if (normalized === "bearer" || normalized === "oauth") {
    return normalized;
  }
  throw new Error(`Invalid AFFINE_MCP_AUTH_MODE: ${raw}. Expected 'bearer' or 'oauth'.`);
}

function parseOAuthScopes(raw: string | undefined): string[] {
  const scopes = (raw || "mcp")
    .split(/[\s,]+/)
    .map((scope) => scope.trim())
    .filter(Boolean);
  return scopes.length > 0 ? scopes : ["mcp"];
}

function parsePositiveIntegerEnv(name: string, raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  if (!/^\d+$/.test(raw.trim())) {
    throw new Error(`${name} must be a positive integer. Received: ${raw}`);
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer. Received: ${raw}`);
  }
  return parsed;
}

function parseTransportMode(raw: string | undefined): TransportMode {
  const normalized = (raw || "stdio").trim().toLowerCase();
  if (normalized === "stdio") return "stdio";
  if (normalized === "http" || normalized === "streamable" || normalized === "sse") return "http";
  throw new Error(
    `Invalid MCP_TRANSPORT: ${raw}. Expected 'stdio', 'http', 'streamable', or 'sse'.`,
  );
}

export function parseLoginAtStart(raw: string | undefined): LoginAtStartMode {
  const normalized = raw?.trim().toLowerCase() || "async";
  if (normalized === "async" || normalized === "sync") return normalized;
  throw new Error(`Invalid AFFINE_LOGIN_AT_START: ${raw}. Expected 'async' or 'sync'.`);
}

function parseBooleanEnv(name: string, raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw.trim() === "") return fallback;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "true") return true;
  if (normalized === "false") return false;
  throw new Error(`${name} must be 'true' or 'false'. Received: ${raw}`);
}

function parsePort(raw: string | undefined): number {
  if (!raw) return 3000;
  if (!/^\d+$/.test(raw.trim())) {
    throw new Error(`PORT must be an integer from 0 through 65535. Received: ${raw}`);
  }
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`PORT must be an integer from 0 through 65535. Received: ${raw}`);
  }
  return port;
}

function parseHttpHost(raw: string | undefined): string {
  const host = (raw || "127.0.0.1").trim();
  if (!host) throw new Error("AFFINE_MCP_HTTP_HOST must not be empty.");
  if (host.includes("://") || /[/?#]/.test(host)) {
    throw new Error("AFFINE_MCP_HTTP_HOST must be a host name or IP address, not a URL.");
  }
  return host;
}

function parseAllowedOrigins(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean)
    .map((origin) => {
      let parsed: URL;
      try {
        parsed = new URL(origin);
      } catch {
        throw new Error(`Invalid origin in AFFINE_MCP_HTTP_ALLOWED_ORIGINS: ${origin}`);
      }
      if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.origin !== origin) {
        throw new Error(
          `AFFINE_MCP_HTTP_ALLOWED_ORIGINS entries must be http(s) origins without paths: ${origin}`,
        );
      }
      return parsed.origin;
    });
}

export function loadConfig(overrides: { mcpMode?: NativeMcpMode } = {}): ServerConfig {
  const file = loadConfigFile();
  const allowInsecureHttp = parseBooleanFlag(
    "AFFINE_ALLOW_INSECURE_HTTP",
    env("AFFINE_ALLOW_INSECURE_HTTP", file),
  );
  const baseUrl = validateBaseUrl(
    env("AFFINE_BASE_URL", file, DEFAULT_AFFINE_BASE_URL)!,
    {
      allowInsecureHttp,
      insecureHttpOptInName: "AFFINE_ALLOW_INSECURE_HTTP",
      label: "AFFINE_BASE_URL",
    },
  );
  const mcpMode = nativeMode({ AFFINE_MCP_MODE: overrides.mcpMode ?? env("AFFINE_MCP_MODE", file) });
  const defaultWorkspaceId = env("AFFINE_WORKSPACE_ID", file);
  // A workspace key saved by setup must never follow an endpoint or workspace override.
  const savedNativeToken = defaultWorkspaceId && file.AFFINE_WORKSPACE_ID === defaultWorkspaceId
    && sameAffineBaseUrl(file.AFFINE_BASE_URL, baseUrl, { allowInsecureHttp })
    ? file.AFFINE_NATIVE_MCP_TOKEN : undefined;
  const nativeMcpToken = mcpMode === "extended" ? undefined :
    process.env.AFFINE_NATIVE_MCP_TOKEN ?? savedNativeToken;
  const toolProfile = process.env.AFFINE_TOOL_PROFILE?.trim() || file.SETUP_TOOL_PROFILE;
  const authMode = parseAuthMode(env("AFFINE_MCP_AUTH_MODE", file, "bearer"));
  const savedEndpointMatches = sameAffineBaseUrl(file.AFFINE_BASE_URL || DEFAULT_AFFINE_BASE_URL, baseUrl, { allowInsecureHttp });
  const endpointFile = savedEndpointMatches ? file : {};
  if (mcpMode !== "native" && !savedEndpointMatches
    && (AUTH_CREDENTIAL_VARIABLES.some(name => file[name]) || file.AFFINE_HEADERS_JSON)) {
    console.warn("[affine-mcp] Saved authentication and headers belong to a different AFFiNE base URL. Set credentials for the active URL or log in again.");
  }
  const {
    apiToken,
    cookie,
    email,
    password,
    headers,
    kind: authKind,
    source: authSource,
  } = mcpMode === "native" ? resolveConfiguredAuth({}) : resolveAuthenticationConfig(endpointFile);
  const graphqlPath = validateGraphqlPath(env("AFFINE_GRAPHQL_PATH", endpointFile, "/graphql")!);
  const graphqlEndpoint = `${baseUrl}${graphqlPath}`;
  const publicBaseUrlRaw = env("AFFINE_MCP_PUBLIC_BASE_URL", file);
  const oauthIssuerUrlRaw = env("AFFINE_OAUTH_ISSUER_URL", file);
  const publicBaseUrl = publicBaseUrlRaw
    ? validateBaseUrl(publicBaseUrlRaw, { label: "AFFINE_MCP_PUBLIC_BASE_URL" })
    : undefined;
  const oauthIssuerUrl = oauthIssuerUrlRaw ? validateOAuthIssuerUrl(oauthIssuerUrlRaw) : undefined;
  const oauthScopes = parseOAuthScopes(env("AFFINE_OAUTH_SCOPES", file, "mcp"));
  const oauthClockSkewSeconds = parsePositiveIntegerEnv(
    "AFFINE_OAUTH_CLOCK_SKEW_SECONDS",
    env("AFFINE_OAUTH_CLOCK_SKEW_SECONDS", file),
    60,
  );
  const transportMode = parseTransportMode(env("MCP_TRANSPORT", file, "stdio"));
  const loginAtStart = parseLoginAtStart(env("AFFINE_LOGIN_AT_START", file, "async"));
  const http: HttpServerConfig = {
    host: parseHttpHost(env("AFFINE_MCP_HTTP_HOST", file, "127.0.0.1")),
    port: parsePort(env("PORT", file, "3000")),
    authToken: env("AFFINE_MCP_HTTP_TOKEN", file)?.trim() || undefined,
    allowedOrigins: parseAllowedOrigins(env("AFFINE_MCP_HTTP_ALLOWED_ORIGINS", file)),
    allowAllOrigins: parseBooleanEnv(
      "AFFINE_MCP_HTTP_ALLOW_ALL_ORIGINS",
      env("AFFINE_MCP_HTTP_ALLOW_ALL_ORIGINS", file, "false"),
      false,
    ),
  };
  const oauthAllowServiceWrites = parseBooleanEnv(
    "AFFINE_OAUTH_ALLOW_SERVICE_WRITES",
    env("AFFINE_OAUTH_ALLOW_SERVICE_WRITES", file),
    false,
  );

  return {
    mcpMode,
    nativeMcpToken,
    allowInsecureHttp,
    toolProfile,
    baseUrl,
    graphqlEndpoint,
    apiToken,
    cookie,
    headers,
    graphqlPath,
    email,
    password,
    defaultWorkspaceId,
    authKind,
    authSource,
    authMode,
    publicBaseUrl,
    oauthIssuerUrl,
    oauthScopes,
    oauthClockSkewSeconds,
    transportMode,
    loginAtStart,
    http,
    oauthAllowServiceWrites,
  };
}
