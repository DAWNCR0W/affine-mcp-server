import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";

import { discoverAuthorizationServerMetadata } from "@modelcontextprotocol/sdk/client/auth.js";
import { isLoopbackHostname } from "./networkSecurity.js";
import { fetchResponseBody } from "./util/httpResponse.js";

export type OAuthConfig = {
  publicBaseUrl: string;
  issuerUrl: string;
  scopes: string[];
  clockSkewSeconds: number;
};

export type OAuthAccessTokenInfo = {
  clientId: string | null;
  expiresAt: number;
  scopes: string[];
  subject: string | null;
};

type AuthorizationServerMetadata = {
  issuer: string;
  jwks_uri: string;
};

const ALLOWED_JWT_ALGORITHMS = [
  "RS256",
  "RS384",
  "RS512",
  "PS256",
  "PS384",
  "PS512",
  "ES256",
  "ES384",
  "ES512",
  "EdDSA",
] as const;

const metadataCache = new Map<string, Promise<AuthorizationServerMetadata>>();
const jwksCache = new Map<string, ReturnType<typeof createRemoteJWKSet>>();
export const OAUTH_DISCOVERY_TIMEOUT_MS = 5_000;

/**
 * The SDK reads `response.json()` after its fetch function resolves. Buffer the
 * body here so the same abortable timeout covers headers and full body reads.
 */
async function fetchOAuthMetadata(input: string | URL, init?: RequestInit): Promise<Response> {
  const { response, body } = await fetchResponseBody(
    signal => fetch(input, {
      ...init,
      redirect: "manual",
      signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal,
    }),
    { label: "OAuth metadata discovery", timeoutMs: OAUTH_DISCOVERY_TIMEOUT_MS },
  );
  const hasBody = ![204, 205, 304].includes(response.status);
  return new Response(hasBody ? body : null, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

export function isLoopbackUrl(url: string): boolean {
  try {
    return isLoopbackHostname(new URL(url).hostname);
  } catch {
    return false;
  }
}

function permitsOAuthUrl(url: URL): boolean {
  return url.protocol === "https:" || (url.protocol === "http:" && isLoopbackHostname(url.hostname));
}

export function getOAuthResourceUrl(publicBaseUrl: string): string {
  const normalized = publicBaseUrl.replace(/\/$/, "");
  return normalized.endsWith("/mcp") ? normalized : `${normalized}/mcp`;
}

export function getOAuthProtectedResourceMetadataUrl(publicBaseUrl: string): string {
  return `${publicBaseUrl.replace(/\/$/, "")}/.well-known/oauth-protected-resource`;
}

export function getOAuthProtectedResourceMetadataPaths(publicBaseUrl: string): string[] {
  const primaryPath = new URL(getOAuthProtectedResourceMetadataUrl(publicBaseUrl)).pathname;
  const resourcePath = new URL(getOAuthResourceUrl(publicBaseUrl)).pathname;
  const aliasPath = `/.well-known/oauth-protected-resource${resourcePath === "/" ? "" : resourcePath}`;
  return [...new Set([primaryPath, aliasPath])];
}

export function buildOAuthProtectedResourceMetadata(config: OAuthConfig) {
  return {
    resource: getOAuthResourceUrl(config.publicBaseUrl),
    authorization_servers: [config.issuerUrl],
    scopes_supported: config.scopes,
  };
}

export function validateOAuthConfig(config: OAuthConfig, opts: { allowAnyOrigin: boolean; httpAuthToken?: string }) {
  if (opts.allowAnyOrigin) {
    throw new Error("AFFINE_MCP_HTTP_ALLOW_ALL_ORIGINS=true is not allowed when AFFINE_MCP_AUTH_MODE=oauth.");
  }
  if (opts.httpAuthToken) {
    throw new Error("AFFINE_MCP_HTTP_TOKEN is not allowed when AFFINE_MCP_AUTH_MODE=oauth.");
  }

  const publicUrl = new URL(config.publicBaseUrl);
  const issuerUrl = new URL(config.issuerUrl);

  if (!permitsOAuthUrl(publicUrl)) {
    throw new Error("AFFINE_MCP_PUBLIC_BASE_URL must use HTTPS for non-local OAuth deployments.");
  }
  if (!permitsOAuthUrl(issuerUrl)) {
    throw new Error("AFFINE_OAUTH_ISSUER_URL must use HTTPS for non-local OAuth deployments.");
  }
}

function buildAudienceList(config: OAuthConfig): string[] {
  const publicBaseUrl = config.publicBaseUrl.replace(/\/$/, "");
  const resourceUrl = getOAuthResourceUrl(config.publicBaseUrl);
  return [...new Set([publicBaseUrl, resourceUrl])];
}

function getScopesFromPayload(payload: JWTPayload): string[] {
  const scopes = new Set<string>();
  if (typeof payload.scope === "string") {
    for (const scope of payload.scope.split(/\s+/).map((entry) => entry.trim()).filter(Boolean)) {
      scopes.add(scope);
    }
  }
  const scp = payload.scp;
  if (typeof scp === "string") {
    for (const scope of scp.split(/\s+/).map((entry) => entry.trim()).filter(Boolean)) {
      scopes.add(scope);
    }
  } else if (Array.isArray(scp)) {
    for (const scope of scp) {
      if (typeof scope === "string" && scope.trim()) {
        scopes.add(scope.trim());
      }
    }
  }
  return [...scopes];
}

async function loadAuthorizationServerMetadata(issuerUrl: string): Promise<AuthorizationServerMetadata> {
  let pending = metadataCache.get(issuerUrl);
  if (!pending) {
    pending = (async () => {
      const issuer = new URL(issuerUrl);
      const discovered = await discoverAuthorizationServerMetadata(issuer, {
        fetchFn: fetchOAuthMetadata,
      });
      if (!discovered?.issuer || typeof discovered.issuer !== "string") {
        throw new Error(`Could not discover authorization server metadata from ${issuerUrl}`);
      }
      // Origin-only issuers historically accepted an implicit root slash.
      const sameRoot = issuer.pathname === "/" && new URL(discovered.issuer).href === issuer.href;
      if (discovered.issuer !== issuerUrl && !sameRoot) {
        throw new Error("OAuth metadata issuer does not match the configured issuer.");
      }
      if (!("jwks_uri" in discovered) || typeof discovered.jwks_uri !== "string" || !discovered.jwks_uri) {
        throw new Error(`Authorization server metadata from ${issuerUrl} did not provide jwks_uri`);
      }
      const jwks = new URL(discovered.jwks_uri);
      const localDiscovery = jwks.protocol === "http:" && isLoopbackUrl(issuerUrl) && isLoopbackHostname(jwks.hostname);
      if ((jwks.protocol !== "https:" && !localDiscovery) || jwks.username || jwks.password) {
        throw new Error("OAuth signing-key URL must use HTTPS outside loopback and contain no credentials.");
      }
      return {
        issuer: discovered.issuer,
        jwks_uri: jwks.href,
      };
    })().catch((error) => {
      // Only evict this generation. A future retry must not remove a newer
      // in-flight entry if cache ownership changes between attempts.
      if (metadataCache.get(issuerUrl) === pending) metadataCache.delete(issuerUrl);
      throw error;
    });
    metadataCache.set(issuerUrl, pending);
  }
  return pending;
}

export async function probeOAuthReadiness(config: OAuthConfig): Promise<{ issuer: string; jwksUri: string }> {
  const metadata = await loadAuthorizationServerMetadata(config.issuerUrl);
  const keys = getJwks(metadata);
  if (!keys.fresh || !keys.jwks()?.keys.length) await keys.reload();
  if (!keys.jwks()?.keys.length) {
    throw new Error("OAuth signing-key set has no keys.");
  }
  return {
    issuer: metadata.issuer,
    jwksUri: metadata.jwks_uri,
  };
}

function getJwks(metadata: AuthorizationServerMetadata) {
  let jwks = jwksCache.get(metadata.jwks_uri);
  if (!jwks) {
    jwks = createRemoteJWKSet(new URL(metadata.jwks_uri));
    jwksCache.set(metadata.jwks_uri, jwks);
  }
  return jwks;
}

export async function verifyOAuthAccessToken(token: string, config: OAuthConfig): Promise<OAuthAccessTokenInfo> {
  const metadata = await loadAuthorizationServerMetadata(config.issuerUrl);
  const { payload } = await jwtVerify(token, getJwks(metadata), {
    issuer: metadata.issuer,
    audience: buildAudienceList(config),
    algorithms: [...ALLOWED_JWT_ALGORITHMS],
    clockTolerance: config.clockSkewSeconds,
  });

  if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp)) {
    throw new Error("Token does not include a valid exp claim");
  }

  const scopes = getScopesFromPayload(payload);
  return {
    clientId:
      typeof payload.client_id === "string"
        ? payload.client_id
        : typeof payload.azp === "string"
          ? payload.azp
          : null,
    expiresAt: payload.exp,
    scopes,
    subject: typeof payload.sub === "string" ? payload.sub : null,
  };
}
