import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod/v3";
import type { GraphQLClient } from "../graphqlClient.js";
import { createSearchMatcher, normalizeWorkspaceSearchText } from "../searchText.js";
import { embedWithOllama, getOllamaConfig } from "../semanticOllama.js";
import {
  buildSemanticPassages,
  createLocalSemanticRanker,
  LOCAL_SEMANTIC_MODEL,
  MAX_LOCAL_PASSAGES,
  MAX_OLLAMA_PASSAGES,
  passagePreview,
  rankEmbeddings,
} from "../semanticSearch.js";
import { text, ToolFailure } from "../util/mcp.js";
import {
  collectWorkspaceSearchCorpus,
  MAX_SCAN_DOCUMENTS,
  SEARCH_KINDS,
  validSearchId,
  workspaceSearchDeepLink,
} from "../workspaceSearch.js";

export function registerSemanticTools(server: McpServer, gql: GraphQLClient, defaults: { workspaceId?: string }) {
  const rankLocal = createLocalSemanticRanker();
  const id = z.string().max(128).refine(validSearchId, "Use a valid AFFiNE workspace or document ID.");
  server.registerTool("semantic_search", {
    title: "Search Selected Documents by Topic",
    description: "Rank excerpts from explicitly selected AFFiNE documents. The default is offline corpus-based semantic retrieval. Ollama is available only when an operator configured a local embedding model.",
    inputSchema: {
      workspaceId: id.optional(),
      query: z.string().trim().min(1).max(300).describe("Natural-language query. Supply a term used in the selected documents for corpus-based retrieval."),
      docIds: z.array(id).min(1).max(MAX_SCAN_DOCUMENTS).describe("Explicit scope. Only readable content in these documents is considered."),
      limit: z.number().int().min(1).max(30).optional().describe("Maximum distinct source excerpts. Defaults to 10."),
      kinds: z.array(z.enum(SEARCH_KINDS)).min(1).max(SEARCH_KINDS.length).optional().describe("Only use these kinds of source entries."),
      provider: z.enum(["local", "ollama"]).optional().describe("Use local corpus analysis by default. Ollama must be requested explicitly."),
    },
  }, async (args, extra) => {
    const workspaceId = args.workspaceId || defaults.workspaceId;
    if (!workspaceId) throw new ToolFailure("workspaceId is required.", "workspace_required");
    const provider = args.provider ?? "local";
    const ollama = provider === "ollama" ? getOllamaConfig() : undefined;
    const query = normalizeWorkspaceSearchText(args.query);
    const limit = args.limit ?? 10;
    const corpus = await collectWorkspaceSearchCorpus(gql, workspaceId, args.docIds, { signal: extra?.signal, kinds: args.kinds });
    const { passages, total, skippedOversizedCluster } = buildSemanticPassages(
      corpus.entries, ollama ? MAX_OLLAMA_PASSAGES : MAX_LOCAL_PASSAGES,
    );

    let ranking;
    if (ollama) {
      const vectors = passages.length ? await embedWithOllama(ollama, [query, ...passages.map(passage => passage.text)], extra?.signal) : [];
      ranking = { ranked: rankEmbeddings(vectors), dimensions: vectors[0]?.length ?? 0 };
    } else {
      ranking = rankLocal(workspaceId, passages, query, extra?.signal);
    }

    const seen = new Set<string>();
    const matchText = createSearchMatcher(query, true);
    const results = [];
    let resultLimitReached = false;
    for (const hit of ranking.ranked) {
      const { offset: _offset, text: passage, ...source } = passages[hit.index];
      const location = JSON.stringify([source.docId, source.kind, source.locator]);
      if (seen.has(location)) continue;
      if (results.length >= limit) {
        resultLimitReached = true;
        break;
      }
      seen.add(location);
      const snippet = matchText(passage)?.snippet ?? passagePreview(passages[hit.index]);
      results.push({
        ...source,
        snippet,
        score: Math.round(hit.score * 10_000) / 10_000,
        deepLink: workspaceSearchDeepLink(gql.baseUrl, workspaceId, source.docId, source.locator),
      });
    }
    const rankingTruncated = skippedOversizedCluster || passages.length < total;
    const warnings: string[] = [];
    if (corpus.coverage.skippedDocuments > 0) warnings.push("Some selected documents could not be searched.");
    if (skippedOversizedCluster) warnings.push("A character exceeded the passage size limit and was skipped during ranking.");
    if (corpus.coverage.corpusTruncated || passages.length < total) warnings.push("The bounded corpus was truncated. Narrow the scope for more coverage.");
    if (!ollama && passages.length && ranking.dimensions === 0) {
      warnings.push("The local corpus did not contain enough terms from this query. Try a term used in the source material.");
    }
    return text({
      workspaceId,
      model: {
        provider,
        id: ollama?.model ?? LOCAL_SEMANTIC_MODEL,
        dimensions: ranking.dimensions,
        ...("indexReused" in ranking && { indexReused: ranking.indexReused }),
      },
      coverage: {
        ...corpus.coverage,
        passagesRanked: passages.length,
        totalPassages: total,
        rankingTruncated,
        resultLimitReached,
      },
      results,
      warnings,
    }) as CallToolResult;
  });
}
