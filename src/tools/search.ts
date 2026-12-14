import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod/v3";
import type { GraphQLClient } from "../graphqlClient.js";
import { text, ToolFailure } from "../util/mcp.js";
import {
  collectWorkspaceSearchCorpus,
  findWorkspaceSearchSnippet,
  MAX_SCAN_DOCUMENTS,
  MAX_SEARCH_LIMIT,
  normalizeWorkspaceSearchText,
  SEARCH_KINDS,
  searchWorkspaceIndex,
  validSearchId,
  workspaceSearchDeepLink,
} from "../workspaceSearch.js";

export function registerSearchTools(server: McpServer, gql: GraphQLClient, defaults: { workspaceId?: string }) {
  const id = z.string().max(128).refine(validSearchId, "Use a valid AFFiNE workspace or document ID.");
  server.registerTool("search_workspace", {
    title: "Search Workspace Content",
    description: "Find indexed document content across one AFFiNE workspace, or scan explicitly selected documents for literal text in native blocks, cells, and canvas elements. Returns short excerpts, coverage, and links. No scan runs without explicit document IDs.",
    inputSchema: {
      workspaceId: id.optional(),
      query: z.string().trim().min(1).max(300).describe("Search text. Scan mode matches one literal substring with Unicode and whitespace normalization."),
      mode: z.enum(["indexed", "scan"]).optional().describe("Defaults to indexed. Supplying docIds selects scan if mode is omitted."),
      docIds: z.array(id).min(1).max(MAX_SCAN_DOCUMENTS).optional().describe("Explicit document scope for bounded scan. Indexed search does not support a document scope."),
      limit: z.number().int().min(1).max(MAX_SEARCH_LIMIT).optional().describe("Maximum results to return. Defaults to 20."),
      kinds: z.array(z.enum(SEARCH_KINDS)).min(1).max(SEARCH_KINDS.length).optional().describe("Optional scan-only result kinds."),
    },
  }, async (args, extra) => {
    const workspaceId = args.workspaceId || defaults.workspaceId;
    if (!workspaceId) throw new ToolFailure("workspaceId is required.", "workspace_required");
    if (!validSearchId(workspaceId)) throw new ToolFailure("Invalid workspaceId.", "invalid_arguments");
    const mode = args.mode ?? (args.docIds ? "scan" : "indexed");
    const limit = args.limit ?? 20;
    if (mode === "indexed") {
      if (args.docIds || args.kinds) {
        throw new ToolFailure(
          "Indexed search cannot enforce document or result-kind filters.",
          "invalid_arguments",
          'Use mode "scan" with explicit docIds to apply the narrower scope.',
        );
      }
      const { hits, resultLimitReached, indexCoverageLimited } = await searchWorkspaceIndex(gql, workspaceId, args.query, limit, extra?.signal);
      return text({
        workspaceId,
        mode,
        coverage: { scope: "workspace_index", resultLimitReached, indexCoverageLimited },
        results: hits.map(hit => ({
          ...hit,
          kind: "indexed",
          deepLink: workspaceSearchDeepLink(gql.baseUrl, workspaceId, hit.docId, hit.locator),
        })),
        warnings: [],
      }) as CallToolResult;
    }
    if (!args.docIds) throw new ToolFailure('Mode "scan" requires explicit docIds.', "invalid_arguments");
    const { entries, coverage } = await collectWorkspaceSearchCorpus(gql, workspaceId, args.docIds, {
      kinds: args.kinds,
      signal: extra?.signal,
    });
    const needle = normalizeWorkspaceSearchText(args.query);
    const results = [];
    let resultLimitReached = false;
    for (const { text: content, ...hit } of entries) {
      const snippet = findWorkspaceSearchSnippet(content, needle);
      if (snippet === undefined) continue;
      if (results.length >= limit) {
        resultLimitReached = true;
        break;
      }
      results.push({
        ...hit,
        snippet,
        deepLink: workspaceSearchDeepLink(gql.baseUrl, workspaceId, hit.docId, hit.locator),
      });
    }
    const warnings = [];
    if (coverage.skippedDocuments > 0) warnings.push("Some selected documents could not be scanned.");
    if (coverage.corpusTruncated) warnings.push("The scan reached a size or time limit. Narrow the document scope and try again.");
    return text({
      workspaceId,
      mode,
      coverage: { ...coverage, resultLimitReached },
      results,
      warnings,
    }) as CallToolResult;
  });
}
