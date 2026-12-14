import { createNativeMcpClient } from "./nativeMcp.js";
import type express from "express";
import type { NextFunction, Request, Response } from "express";
import { fetch } from "undici";

import { VERSION, AFFINE_CLIENT_VERSION, type ServerConfig } from "./config.js";
import type { HttpAuthState } from "./httpAuth.js";
import { getOAuthResourceUrl, probeOAuthReadiness } from "./oauth.js";
import { fetchResponseBody } from "./util/httpResponse.js";

const READINESS_TIMEOUT_MS = 5_000;

async function probeAffineGraphql(config: ServerConfig): Promise<void> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "User-Agent": `affine-mcp-server/${VERSION}`,
    ...(config.headers || {}),
  };
  if (!Object.keys(headers).some((name) => name.toLowerCase() === "x-affine-version")) {
    headers["x-affine-version"] = AFFINE_CLIENT_VERSION;
  }
  if (config.apiToken) headers.Authorization = `Bearer ${config.apiToken}`;
  else if (config.cookie) headers.Cookie = config.cookie;

  const { response, body } = await fetchResponseBody(
    signal => fetch(config.graphqlEndpoint, {
      method: "POST",
      headers,
      body: JSON.stringify({ query: "query AffineMcpReadiness { __typename }" }),
      redirect: "manual",
      signal,
    }),
    { label: "AFFiNE GraphQL readiness", timeoutMs: READINESS_TIMEOUT_MS },
  );
  if (!response.ok) {
    throw new Error(`AFFiNE GraphQL returned HTTP ${response.status}.`);
  }
  let payload: {
    data?: { __typename?: unknown };
    errors?: Array<{ message?: unknown }>;
  } | null;
  try {
    payload = JSON.parse(body);
  } catch {
    throw new Error("AFFiNE GraphQL returned invalid JSON.");
  }
  if (payload?.errors?.length) {
    throw new Error("AFFiNE GraphQL readiness query returned errors.");
  }
  if (typeof payload?.data?.__typename !== "string") {
    throw new Error("AFFiNE GraphQL returned an unexpected readiness response.");
  }
}

export function registerHttpDiagnosticsRoutes(
  app: express.Express,
  config: ServerConfig,
  authState: HttpAuthState,
  corsMiddleware: (req: Request, res: Response, next: NextFunction) => void,
) {
  app.get("/healthz", corsMiddleware, (_req: Request, res: Response) => {
    res.json({
      status: "ok",
      authMode: config.authMode,
      protected: config.authMode === "oauth" || Boolean(authState.httpAuthToken),
    });
  });

  app.get("/readyz", corsMiddleware, async (_req: Request, res: Response) => {
    let oauthReadiness: Awaited<ReturnType<typeof probeOAuthReadiness>> | null = null;
    if (config.authMode === "oauth" && authState.oauthConfig) {
      try {
        oauthReadiness = await probeOAuthReadiness(authState.oauthConfig);
      } catch (error) {
        const message = error instanceof Error ? error.message : "OAuth readiness check failed.";
        res.status(503).json({
          status: "not_ready",
          authMode: "oauth",
          component: "oauth",
          error: message,
        });
        return;
      }
    }

    let component = "affine-graphql";
    try {
      const native = config.mcpMode === "native" || config.mcpMode === "hybrid";
      if (config.mcpMode !== "native") await probeAffineGraphql(config);
      if (native) {
        component = "affine-mcp";
        const discovered = await createNativeMcpClient({
          baseUrl: config.baseUrl,
          workspaceId: config.defaultWorkspaceId,
          token: config.nativeMcpToken,
          allowInsecureHttp: config.allowInsecureHttp,
          timeoutMs: READINESS_TIMEOUT_MS,
        }).discover();
        if (!discovered.tools.length) throw new Error("Official AFFiNE MCP reported no supported tools.");
      }
      res.json({
        status: "ok",
        authMode: config.authMode,
        upstream: native ? (config.mcpMode === "native" ? "affine-mcp" : "affine-hybrid") : "affine-graphql",
        ...(config.mcpMode === "native" ? {} : { graphqlPath: config.graphqlPath }),
        ...(oauthReadiness && authState.oauthConfig
          ? {
              issuer: oauthReadiness.issuer,
              jwksUri: oauthReadiness.jwksUri,
              resource: getOAuthResourceUrl(authState.oauthConfig.publicBaseUrl),
            }
          : {}),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "AFFiNE GraphQL readiness check failed.";
      res.status(503).json({
        status: "not_ready",
        authMode: config.authMode,
        component,
        error: message,
      });
    }
  });
}
