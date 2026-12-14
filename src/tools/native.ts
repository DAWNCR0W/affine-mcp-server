import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod/v3";
import type { GraphQLClient } from "../graphqlClient.js";
import { createNativeMcpClient } from "../nativeMcp.js";
import { text, toolError, ToolFailure } from "../util/mcp.js";

const workspaceId = z.string().min(1).max(128).optional().describe(
  "Must match the configured native MCP workspace. Defaults to that workspace.",
);

const upstreamTransientCodes = new Set([
  "native_mcp_rate_limited",
  "native_mcp_timed_out",
  "native_mcp_unavailable",
]);

export function registerNativeTools(
  server: McpServer,
  gql: Pick<GraphQLClient, "baseUrl">,
  defaults: { workspaceId?: string; token?: string; allowInsecureHttp?: boolean; baseUrl?: string },
) {
  let client: ReturnType<typeof createNativeMcpClient> | undefined;
  function getClient() {
    return client ??= createNativeMcpClient({
      baseUrl: defaults.baseUrl ?? gql.baseUrl,
      workspaceId: defaults.workspaceId,
      token: defaults.token,
      allowInsecureHttp: defaults.allowInsecureHttp,
    });
  }

  async function execute(operation: () => Promise<Record<string, unknown>>) {
    try {
      const structuredContent = await operation();
      return { ...text(structuredContent), structuredContent };
    } catch (error) {
      const failure = error instanceof ToolFailure
        ? error
        : new ToolFailure("Could not initialize official AFFiNE MCP.", "native_mcp_configuration_invalid");
      const result = toolError(failure, { retryable: upstreamTransientCodes.has(failure.code) });
      return { ...result, structuredContent: result.structuredContent as Record<string, unknown> };
    }
  }

  server.registerTool(
    "native_capabilities",
    {
      title: "Discover Official AFFiNE MCP Tools",
      description: "Check the official MCP endpoint using the configured workspace credential and list supported native read and search tools.",
      inputSchema: { workspaceId },
      annotations: { readOnlyHint: true },
    },
    async (input, { signal }) => execute(() => getClient().discover({ ...input, signal })),
  );

  server.registerTool(
    "native_read_document",
    {
      title: "Read with Official AFFiNE MCP",
      description: "Read Markdown by document ID from the official AFFiNE workspace endpoint, using its workspace credential.",
      inputSchema: { workspaceId, docId: z.string().min(1).max(128) },
      annotations: { readOnlyHint: true },
    },
    async (input, { signal }) => execute(() => getClient().readDocument({ ...input, signal })),
  );

  server.registerTool(
    "native_search",
    {
      title: "Search with Official AFFiNE MCP",
      description: "Search document and canvas text through the official AFFiNE endpoint. When its search provider is unavailable and docIds are supplied, search the selected documents' Markdown through the same native credential and report coverage.",
      inputSchema: {
        workspaceId,
        query: z.string().trim().min(1).max(2000),
        docIds: z.array(z.string().min(1).max(128)).max(50).optional().describe("Optional allowlist of document IDs to search."),
        limit: z.number().int().min(1).max(20).optional().describe("Maximum hits. The official endpoint defaults to 10."),
      },
      annotations: { readOnlyHint: true },
    },
    async (input, { signal }) => execute(() => getClient().search({ ...input, signal })),
  );
}
