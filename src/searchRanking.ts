import { buildSemanticPassages, MAX_LOCAL_PASSAGES, rankWithLocalSemantics } from "./semanticSearch.js";
import {
  findWorkspaceSearchSnippet,
  normalizeWorkspaceSearchText,
  type WorkspaceSearchCorpusEntry,
} from "./workspaceSearch.js";

type WorkspaceRankedHit = {
  index: number;
  snippet: string;
  match: "literal" | "spacing" | "semantic";
  score?: number;
};

function hangulSpacingPattern(query: string): RegExp | undefined {
  // Ignore spacing between Hangul syllables, while leaving punctuation and
  // Latin word boundaries significant. The normalized display uses one space.
  if (!/^[가-힣]+(?: [가-힣]+)*$/u.test(query)) return;
  const syllables = query.replaceAll(" ", "");
  if (syllables.length < 2) return;
  return new RegExp(Array.from(syllables).join(" ?"), "u");
}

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
    const spacing = hangulSpacingPattern(normalized);
    const literalHits: WorkspaceRankedHit[] = [];
    const spacingHits: WorkspaceRankedHit[] = [];
    for (const index of [...new Set(candidates)].sort((left, right) => left - right)) {
      signal?.throwIfAborted();
      const entry = entries[index];
      if (!entry) continue;
      const literal = findWorkspaceSearchSnippet(entry.text, normalized);
      if (literal !== undefined) {
        literalHits.push({ index, snippet: literal, match: "literal" });
        continue;
      }
      if (!spacing) continue;
      const match = spacing.exec(normalizeWorkspaceSearchText(entry.text));
      if (!match) continue;
      const snippet = findWorkspaceSearchSnippet(entry.text, match[0]);
      if (snippet !== undefined) spacingHits.push({ index, snippet, match: "spacing" });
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
    const { passages, total } = buildSemanticPassages(entries, MAX_LOCAL_PASSAGES);
    const { ranked } = rankWithLocalSemantics(passages, normalized, signal);
    for (const hit of ranked) {
      const passage = passages[hit.index];
      const source = sourceKey(passage);
      if (seen.has(source)) continue;
      const index = sourceIndices.get(source);
      if (index === undefined) continue;
      seen.add(source);
      const excerpt = Array.from(passage.text);
      const snippet = (passage.offset > 0 ? "…" : "") +
        excerpt.slice(0, 260).join("") + (excerpt.length > 260 ? "…" : "");
      hits.push({ index, snippet, match: "semantic", score: Math.round(hit.score * 10_000) / 10_000 });
    }
    return { hits, rankingTruncated: total > passages.length };
  };
}
