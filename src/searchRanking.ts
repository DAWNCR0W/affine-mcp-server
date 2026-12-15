import { buildSemanticPassages, MAX_LOCAL_PASSAGES, passagePreview, rankWithLocalSemantics } from "./semanticSearch.js";
import { createSearchMatcher, normalizeWorkspaceSearchText } from "./searchText.js";
import type { WorkspaceSearchCorpusEntry } from "./workspaceSearch.js";

type WorkspaceRankedHit = {
  index: number;
  snippet: string;
  match: "literal" | "spacing" | "semantic";
  score?: number;
};

function sourceKey({ docId, kind, locator }: WorkspaceSearchCorpusEntry): string {
  const { blockId, canvasBlockId, elementId, frameId, rowId, columnId, mode } = locator;
  return JSON.stringify([docId, kind, blockId, canvasBlockId, elementId, frameId, rowId, columnId, mode]);
}

export function createWorkspaceRanker() {
  return (
    _workspaceId: string,
    entries: readonly WorkspaceSearchCorpusEntry[],
    query: string,
    candidates: readonly number[],
    hybrid: boolean,
    signal?: AbortSignal,
  ): { hits: WorkspaceRankedHit[]; rankingTruncated: boolean } => {
    signal?.throwIfAborted();
    const normalized = normalizeWorkspaceSearchText(query);
    if (!normalized) return { hits: [], rankingTruncated: false };
    const matchText = createSearchMatcher(normalized, true);
    const literalHits: WorkspaceRankedHit[] = [];
    const spacingHits: WorkspaceRankedHit[] = [];
    for (const index of [...new Set(candidates)].sort((left, right) => left - right)) {
      signal?.throwIfAborted();
      const entry = entries[index];
      if (!entry) continue;
      const hit = matchText(entry.text);
      if (!hit) continue;
      const group = hit.match === "literal" ? literalHits : spacingHits;
      group.push({ index, ...hit });
    }
    const keywords = literalHits.concat(spacingHits);
    if (!hybrid) return { hits: keywords, rankingTruncated: false };

    const sourceIndices = new Map<string, number>();
    for (const [index, entry] of entries.entries()) {
      const source = sourceKey(entry);
      if (!sourceIndices.has(source)) sourceIndices.set(source, index);
    }
    const seen = new Set<string>();
    const hits = keywords.filter(hit => {
      const source = sourceKey(entries[hit.index]);
      if (seen.has(source)) return false;
      seen.add(source);
      return true;
    });

    // The semantic pass considers the current authorized corpus, including
    // entries excluded by the keyword index. It keeps no index between calls.
    const { passages, total, skippedOversizedCluster } = buildSemanticPassages(entries, MAX_LOCAL_PASSAGES);
    const { ranked } = rankWithLocalSemantics(passages, normalized, signal);
    for (const hit of ranked) {
      const passage = passages[hit.index];
      const source = sourceKey(passage);
      if (seen.has(source)) continue;
      const index = sourceIndices.get(source);
      if (index === undefined) continue;
      seen.add(source);
      const snippet = passagePreview(passage);
      hits.push({ index, snippet, match: "semantic", score: Math.round(hit.score * 10_000) / 10_000 });
    }
    return { hits, rankingTruncated: skippedOversizedCluster || total > passages.length };
  };
}
