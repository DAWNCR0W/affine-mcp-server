import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod/v3";
import type { GraphQLClient } from "../graphqlClient.js";
import { createLocalWorkspaceSearch, searchStatus } from "../localWorkspaceSearch.js";
import { createSearchMatcher } from "../searchText.js";
import { text, ToolFailure } from "../util/mcp.js";
import {
  collectWorkspaceSearchCorpus,
  MAX_SCAN_DOCUMENTS,
  MAX_SEARCH_LIMIT,
  SEARCH_KINDS,
  searchWorkspaceIndex,
  validSearchId,
  workspaceSearchDeepLink,
  waitForSearch,
} from "../workspaceSearch.js";

export function registerSearchTools(server: McpServer, gql: GraphQLClient, defaults: { workspaceId?: string }) {
  const searchLocal = createLocalWorkspaceSearch();
  const id = z.string().max(128).refine(validSearchId, "Use a valid AFFiNE workspace or document ID.");
  server.registerTool("search_workspace", {
    title: "Search Workspace Content",
    description: "Search AFFiNE content. Auto uses the server index and falls back to permission-checked local search if unavailable. Local and hybrid need no document IDs or search provider. Check status and follow coverage.nextCursor before concluding there are no matches.",
    inputSchema: {
      workspaceId: id.optional(),
      query: z.string().trim().min(1).max(300).describe("Unicode search text. Local and hybrid also match spacing variations within Chinese, Japanese, Korean, Thai, Lao, Khmer and Myanmar text."),
      mode: z.enum(["auto", "indexed", "scan", "local", "hybrid"]).optional().describe("Auto by default. Indexed requires the server index. Scan requires docIds. Local matches text. Hybrid adds offline topic ranking."),
      docIds: z.array(id).min(1).max(MAX_SCAN_DOCUMENTS).optional().describe("Restrict the search to these documents. Defaults to scan when supplied."),
      limit: z.number().int().min(1).max(MAX_SEARCH_LIMIT).optional().describe("Maximum results per page. Defaults to 20."),
      kinds: z.array(z.enum(SEARCH_KINDS)).min(1).max(SEARCH_KINDS.length).optional().describe("Restrict source kinds. Requires scan, local or hybrid."),
      cursor: z.string().regex(/^\d{1,9}\.\d{1,3}\.\d{1,4}\.[\w-]{0,43}\.[\w-]{43}$/).optional().describe("Repeat the same local or hybrid search with coverage.nextCursor. Auto also accepts continuations after falling back."),
    },
  }, async (args, extra) => {
    const workspaceId = args.workspaceId || defaults.workspaceId;
    if (!workspaceId) throw new ToolFailure("workspaceId is required.", "workspace_required");
    if (!validSearchId(workspaceId)) throw new ToolFailure("Invalid workspaceId.", "invalid_arguments");
    const mode = (!args.mode || args.mode === "auto") && args.docIds ? "scan" : args.mode ?? "auto";
    const limit = args.limit ?? 20;
    const deadline = AbortSignal.timeout(50_000);
    const signal = extra?.signal ? AbortSignal.any([extra.signal, deadline]) : deadline;
    if ((mode === "indexed" && (args.docIds || args.kinds || args.cursor)) ||
        (mode === "scan" && (!args.docIds || args.cursor)) ||
        (args.docIds && (args.docIds.includes(workspaceId) || new Set(args.docIds).size !== args.docIds.length))) {
      throw new ToolFailure("Invalid workspace search scope or continuation.", "invalid_arguments",
        'Use distinct docIds for a scan. Use "local" or "hybrid" for filtered workspace search.');
    }
    // Pin one account across discovery, GraphQL permissions and realtime reads.
    signal.throwIfAborted();
    const auth = await waitForSearch(gql.getConnectionAuth(), signal);
    const client: Pick<GraphQLClient, "request" | "getConnectionAuth" | "baseUrl"> = {
      baseUrl: gql.baseUrl,
      getConnectionAuth: async () => auth,
      request: (query, variables, budget) => gql.request(query, variables, budget, auth),
    };
    const tryIndex = mode === "indexed" || (mode === "auto" && !args.kinds && !args.cursor);
    if (tryIndex) {
      try {
        const { hits, resultLimitReached, indexCoverageLimited } = await searchWorkspaceIndex(client, workspaceId, args.query, limit, signal);
        const partial = resultLimitReached || indexCoverageLimited;
        return text({
          workspaceId, mode: "indexed", indexStatus: "available", status: searchStatus(partial, hits.length),
          coverage: { scope: "workspace_index", resultLimitReached, indexCoverageLimited },
          results: hits.map(hit => ({
            ...hit,
            kind: "indexed",
            deepLink: workspaceSearchDeepLink(gql.baseUrl, workspaceId, hit.docId, hit.locator),
          })),
          warnings: partial ? ['Index coverage is limited. Use mode "local" for paged content search.'] : [],
        }) as CallToolResult;
      } catch (error) {
        signal.throwIfAborted();
        if (mode !== "auto" || !(error instanceof ToolFailure) || error.code !== "workspace_search_index_unavailable") throw error;
      }
    }
    if (mode !== "scan") {
      const result = await searchLocal(client, {
        ...args, workspaceId, mode: mode === "hybrid" ? "hybrid" : "local", limit, signal,
      });
      if (tryIndex) result.warnings.unshift("AFFiNE search index unavailable. Searched readable documents locally.");
      return text({ ...result, indexStatus: tryIndex ? "unavailable" : "not_requested" }) as CallToolResult;
    }
    const { entries, coverage } = await collectWorkspaceSearchCorpus(client, workspaceId, args.docIds!, {
      kinds: args.kinds,
      signal,
    });
    const matchText = createSearchMatcher(args.query);
    const results = [];
    let resultLimitReached = false;
    for (const { text: content, ...hit } of entries) {
      const snippet = matchText(content)?.snippet;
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
    if (resultLimitReached) warnings.push('More matches are available. Increase limit up to 50, narrow the scan or use mode "local" with the same docIds for pagination.');
    return text({
      workspaceId,
      mode,
      status: searchStatus(warnings.length > 0 || resultLimitReached, results.length),
      indexStatus: "not_requested",
      coverage: { ...coverage, resultLimitReached },
      results,
      warnings,
    }) as CallToolResult;
  });
}
