import { createHmac, randomBytes } from "node:crypto";
import type { GraphQLClient } from "./graphqlClient.js";
import { discoverSearchDocuments } from "./searchDiscovery.js";
import { createSearchFts } from "./searchFts.js";
import { createWorkspaceRanker } from "./searchRanking.js";
import { ToolFailure } from "./util/mcp.js";
import {
  collectWorkspaceSearchCorpus, MAX_SEARCH_PAGE_DOCUMENTS, workspaceSearchDeepLink,
  type SearchKind, type WorkspaceSearchCorpusEntry,
} from "./workspaceSearch.js";

type LocalRequest = {
  workspaceId: string;
  query: string;
  mode: "local" | "hybrid";
  kinds?: SearchKind[];
  docIds?: string[];
  limit: number;
  cursor?: string;
  signal?: AbortSignal;
};

function invalidCursor(): never {
  throw new ToolFailure("This continuation does not match the current workspace search.", "workspace_search_cursor_invalid",
    "Restart the same search without a cursor if the inventory, results, or server changed.");
}

export function searchStatus(partial: boolean, count: number) {
  return partial ? "partial" : count ? "matches" : "no_matches";
}

export function createLocalWorkspaceSearch() {
  const cursorKey = randomBytes(32);
  const index = createSearchFts();
  const rank = createWorkspaceRanker();

  return async (gql: Pick<GraphQLClient, "request" | "getConnectionAuth" | "baseUrl">, input: LocalRequest) => {
    const { workspaceId, query, mode, kinds, docIds, limit, cursor, signal } = input;
    const inventory = docIds ? { docIds, truncated: false } : await discoverSearchDocuments(gql, workspaceId, signal);
    const ids = inventory.docIds;
    // No document IDs or cached credentials in a continuation. Re-discover and
    // re-authorize on every call, including a second page of the same hits.
    const scope = createHmac("sha256", cursorKey)
      .update(JSON.stringify([workspaceId, query, mode, kinds, !!docIds, ids])).digest();
    const token = (offset: number, count = 0, skip = 0, digest = "") => {
      const position = [offset, count, skip, digest].join(".");
      return position + "." + createHmac("sha256", scope).update(position).digest("base64url");
    };
    const [start, size, skipped, priorDigest] = cursor?.split(".") ?? ["0", "0", "0", ""];
    const offset = Number(start);
    const count = Number(size);
    const skip = Number(skipped);
    if (cursor && (offset >= ids.length || cursor !== token(offset, count, skip, priorDigest))) invalidCursor();
    // A time-limited page can be smaller than the configured page size.
    // Re-read just that window when paginating within its matching excerpts.
    const page = ids.slice(offset, offset + (count || MAX_SEARCH_PAGE_DOCUMENTS));
    const { entries, processedDocuments, coverage, timedOut } = page.length
      ? await collectWorkspaceSearchCorpus(gql, workspaceId, page, { kinds, signal, workspacePage: true })
      : { entries: [] as WorkspaceSearchCorpusEntry[], processedDocuments: 0, timedOut: false,
          coverage: { scannedDocuments: 0, corpusTruncated: false } };
    if (page.length && !processedDocuments) {
      throw new ToolFailure("The search time budget expired before completing the first document.", "upstream_unavailable");
    }
    const nextOffset = offset + processedDocuments;
    if (timedOut && !coverage.scannedDocuments && nextOffset >= ids.length) {
      throw new ToolFailure("AFFiNE timed out before returning any readable documents.", "upstream_unavailable");
    }
    const { candidates, backend } = index(workspaceId, entries, query, signal);
    const { hits, rankingTruncated } = rank(workspaceId, entries, query, candidates, mode === "hybrid", signal);
    const resultLimitReached = hits.length > skip + limit;
    let digest = "";
    if (skip || resultLimitReached) {
      const hash = createHmac("sha256", scope);
      for (const entry of entries) hash.update(JSON.stringify(entry));
      digest = hash.digest("base64url");
      if (skip && (skip >= hits.length || digest !== priorDigest || count !== processedDocuments)) invalidCursor();
    }
    const results = hits.slice(skip, skip + limit).map(({ index: position, ...match }) => {
      const { text: _text, ...source } = entries[position];
      return { ...source, ...match, deepLink: workspaceSearchDeepLink(gql.baseUrl, workspaceId, source.docId, source.locator) };
    });
    const nextCursor = resultLimitReached ? token(offset, processedDocuments, skip + limit, digest)
      : nextOffset < ids.length ? token(nextOffset) : undefined;
    const skippedDocuments = processedDocuments - coverage.scannedDocuments;
    const warnings = [];
    if (timedOut) warnings.push("Some document reads timed out. Repeat the search to retry them.");
    else if (skippedDocuments) warnings.push("Some documents could not be read. Only checked content is covered.");
    if (inventory.truncated) warnings.push("The workspace inventory contained incomplete metadata.");
    if (coverage.corpusTruncated) warnings.push("A size or time limit restricted the content checked on this page.");
    if (rankingTruncated) warnings.push("Passage limits prevented ranking all content by topic. Literal matching covers all collected entries.");
    if (nextCursor) warnings.push("Repeat this search with coverage.nextCursor as cursor to check the next page.");
    return {
      workspaceId, mode, status: searchStatus(warnings.length > 0, results.length),
      coverage: {
        scope: docIds ? "selected_documents" : "workspace_documents",
        backend, requestedDocuments: page.length, scannedDocuments: coverage.scannedDocuments, skippedDocuments,
        inventoryTruncated: inventory.truncated, corpusTruncated: coverage.corpusTruncated,
        rankingTruncated, resultLimitReached, nextCursor,
      },
      results, warnings,
    };
  };
}
