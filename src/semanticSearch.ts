import { createHash } from "node:crypto";
import { hasSpacingScript, normalizeWorkspaceSearchText, spacingGroup } from "./searchText.js";
import { codePointPrefixEnd, graphemes, wholeGraphemeSlice } from "./util/unicode.js";
import type { WorkspaceSearchCorpusEntry } from "./workspaceSearch.js";

export const LOCAL_SEMANTIC_MODEL = "corpus-lsa-v1";
export const MAX_LOCAL_PASSAGES = 512;
export const MAX_OLLAMA_PASSAGES = 96;
const MAX_VOCABULARY = 2048;
const MAX_TERMS_PER_PASSAGE = 120;
const PASSAGE_SIZE = 800;
const PASSAGE_OVERLAP = 150;

const STOP_WORDS = new Set(["a", "an", "and", "are", "be", "by", "for", "from", "in", "is", "of", "on", "or", "that", "the", "to", "was", "with"]);

export type SemanticPassage = WorkspaceSearchCorpusEntry & { offset: number };
export type RankedPassage = { index: number; score: number };

export function buildSemanticPassages(entries: readonly WorkspaceSearchCorpusEntry[], limit: number) {
  const byDocument = new Map<string, SemanticPassage[]>();
  let skippedOversizedCluster = false;
  for (const entry of entries) {
    const value = normalizeWorkspaceSearchText(entry.text);
    if (!value) continue;
    let passages = byDocument.get(entry.docId);
    if (!passages) byDocument.set(entry.docId, passages = []);
    const step = PASSAGE_SIZE - PASSAGE_OVERLAP;
    const segments = value.length > PASSAGE_SIZE ? graphemes.segment(value) : undefined;
    for (let offset = 0, start = 0; start < value.length;) {
      const rest = value.slice(start);
      const end = start + codePointPrefixEnd(rest, PASSAGE_SIZE);
      const text = value.slice(start, segments?.containing(end)?.index ?? end);
      if (text) passages.push({ ...entry, text, offset });
      else skippedOversizedCluster = true;
      if (end === value.length) break;
      // Overlap from a complete character. If a single cluster fills the
      // entire step, advance past it instead of revisiting the same start.
      const target = start + codePointPrefixEnd(rest, step);
      const cluster = segments?.containing(target);
      let next = cluster?.index ?? target;
      if (cluster && next === start) next += cluster.segment.length;
      offset += next === target ? step : Array.from(value.slice(start, next)).length;
      start = next;
    }
  }
  // Bound large scopes fairly so the first document cannot consume every slot.
  const passages: SemanticPassage[] = [];
  const total = [...byDocument.values()].reduce((size, rows) => size + rows.length, 0);
  for (let index = 0; passages.length < Math.min(limit, total); index++) {
    for (const rows of byDocument.values()) {
      if (index < rows.length) passages.push(rows[index]);
      if (passages.length >= limit) break;
    }
  }
  return { passages, total, skippedOversizedCluster };
}

export function passagePreview(passage: SemanticPassage): string {
  const { text, offset } = passage;
  const prefix = wholeGraphemeSlice(text, 0, codePointPrefixEnd(text, 260));
  return (offset > 0 ? "…" : "") + prefix + (prefix.length < text.length ? "…" : "");
}

const words = new Intl.Segmenter("en", { granularity: "word" });

function weightedTerms(text: string): Map<string, number> {
  const terms = new Map<string, number>();
  const add = (term: string, weight: number) => {
    const previous = terms.get(term);
    if (previous === undefined && terms.size >= MAX_TERMS_PER_PASSAGE) return;
    terms.set(term, Math.min(4, (previous ?? 0) + weight));
  };
  const addWord = (word: string) => {
    if (word.length <= 64 && !STOP_WORDS.has(word)) add(word, 1);
  };
  // Retain vowel signs, combining marks and joiners with their base letters.
  const folded = normalizeWorkspaceSearchText(text).toLowerCase().replaceAll("\u03c2", "\u03c3");
  for (const [run] of folded.matchAll(/[\p{L}\p{N}][\p{L}\p{M}\p{N}\u200c\u200d]*/gu)) {
    if (!hasSpacingScript(run)) {
      addWord(run);
      continue;
    }
    for (const { segment, isWordLike } of words.segment(run)) {
      if (isWordLike) addWord(segment);
    }
    // Overlapping pairs still match partial compounds when the dictionary
    // splits a query differently from its surrounding text.
    let previous = "";
    let previousGroup = -1;
    for (const { segment } of graphemes.segment(run)) {
      const group = spacingGroup(segment);
      if (group >= 0 && group === previousGroup) add("#" + previous + segment, 0.42);
      previous = segment;
      previousGroup = group;
    }
  }
  return terms;
}

type Sparse = { offsets: number[]; weights: number[] };

function denseDot(left: Float64Array, right: Float64Array): number {
  let sum = 0;
  for (let index = 0; index < left.length; index++) sum += left[index] * right[index];
  return sum;
}

function dotDense(row: Sparse, dense: Float64Array): number {
  let sum = 0;
  for (let index = 0; index < row.offsets.length; index++) sum += row.weights[index] * dense[row.offsets[index]];
  return sum;
}

function projectWithGram(rows: readonly Sparse[], axis: Float64Array): Float64Array {
  const output = new Float64Array(axis.length);
  for (const row of rows) {
    const score = dotDense(row, axis);
    if (!score) continue;
    for (let index = 0; index < row.offsets.length; index++) {
      output[row.offsets[index]] += row.weights[index] * score;
    }
  }
  return output;
}

function orthonormalize(vector: Float64Array, basis: readonly Float64Array[]): boolean {
  for (const axis of basis) {
    const overlap = denseDot(vector, axis);
    for (let index = 0; index < axis.length; index++) vector[index] -= axis[index] * overlap;
  }
  const magnitude = Math.sqrt(denseDot(vector, vector));
  if (magnitude < 1e-8) return false;
  for (let index = 0; index < vector.length; index++) vector[index] /= magnitude;
  return true;
}

/** Approximate the leading right singular vectors of a sparse TF-IDF matrix. */
function latentBasis(rows: readonly Sparse[], terms: number): Float64Array[] {
  const dimensions = Math.min(12, terms, Math.max(1, Math.floor(Math.sqrt(rows.length))));
  const basis: Float64Array[] = [];
  let seed = 431;
  for (let axis = 0; axis < dimensions; axis++) {
    let vector: Float64Array = new Float64Array(terms);
    for (let term = 0; term < terms; term++) {
      seed = (seed * 16807) % 2147483647;
      vector[term] = seed / 2147483647 - 0.5;
    }
    let converged = true;
    for (let iteration = 0; iteration < 6; iteration++) {
      vector = projectWithGram(rows, vector);
      if (!orthonormalize(vector, basis)) {
        converged = false;
        break;
      }
    }
    if (converged) basis.push(vector);
  }
  return basis;
}

type LocalIndex = {
  termIndex: Map<string, number>;
  idf: number[];
  rows: Sparse[];
  basis: Float64Array[];
};

function sparse(terms: Map<string, number>, indexes: Map<string, number>, idf: readonly number[]): Sparse {
  const offsets: number[] = [];
  const weights: number[] = [];
  for (const [term, frequency] of terms) {
    const offset = indexes.get(term);
    if (offset === undefined) continue;
    offsets.push(offset);
    weights.push(Math.sqrt(frequency) * idf[offset]);
  }
  const magnitude = Math.hypot(...weights);
  return { offsets, weights: magnitude > 0 ? weights.map(weight => weight / magnitude) : weights };
}

function fitLocalIndex(passages: readonly SemanticPassage[], signal?: AbortSignal): LocalIndex {
  // Repeated boilerplate or copied blocks need only one segmentation per
  // fit. Keep all rows for document frequency and individual source links.
  const byText = new Map<string, Map<string, number>>();
  const termsByPassage = passages.map(({ text }) => {
    signal?.throwIfAborted();
    let terms = byText.get(text);
    if (!terms) byText.set(text, terms = weightedTerms(text));
    return terms;
  });
  const frequencies = new Map<string, number>();
  for (const terms of termsByPassage) {
    for (const term of terms.keys()) frequencies.set(term, 1 + (frequencies.get(term) ?? 0));
  }
  const vocabulary = [...frequencies.entries()].sort((left, right) => right[1] - left[1]).slice(0, MAX_VOCABULARY);
  const termIndex = new Map(vocabulary.map(([term], offset) => [term, offset]));
  const idf = vocabulary.map(([, frequency]) => Math.log((passages.length + 1) / (frequency + 1)) + 0.35);
  const rows = termsByPassage.map(terms => sparse(terms, termIndex, idf));
  signal?.throwIfAborted();
  return { termIndex, idf, rows, basis: vocabulary.length ? latentBasis(rows, vocabulary.length) : [] };
}

function rankLocalIndex({ termIndex, idf, rows, basis }: LocalIndex, query: string, signal?: AbortSignal) {
  const querySparse = sparse(weightedTerms(query), termIndex, idf);
  if (!querySparse.offsets.length) return { ranked: [] as RankedPassage[], dimensions: 0 };
  const queryLatent = basis.map(axis => dotDense(querySparse, axis));
  const queryDense = new Float64Array(termIndex.size);
  querySparse.offsets.forEach((term, index) => { queryDense[term] = querySparse.weights[index]; });
  // Independent topics can project onto the same low-dimensional axis,
  // especially when a tiny corpus has tied singular values. Require a
  // query term or a term shared with a passage containing a query term.
  const connected = new Uint8Array(termIndex.size);
  for (const row of rows) {
    if (row.offsets.some(offset => queryDense[offset] > 0)) {
      for (const offset of row.offsets) connected[offset] = 1;
    }
  }
  const ranked: RankedPassage[] = [];
  for (const [index, row] of rows.entries()) {
    signal?.throwIfAborted();
    if (!row.offsets.some(offset => connected[offset])) continue;
    const lexical = dotDense(row, queryDense);
    // The projected dot product incorporates both neighborhood similarity and
    // the amount of query/passage signal retained in the reduced space.
    let latent = 0;
    for (let axis = 0; axis < basis.length; axis++) latent += queryLatent[axis] * dotDense(row, basis[axis]);
    const score = Math.max(0, Math.min(1, 0.35 * lexical + 0.65 * latent));
    if (score >= 0.075) ranked.push({ index, score });
  }
  ranked.sort((left, right) => right.score - left.score || left.index - right.index);
  return { ranked, dimensions: basis.length };
}

export function rankWithLocalSemantics(passages: readonly SemanticPassage[], query: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  return rankLocalIndex(fitLocalIndex(passages, signal), query, signal);
}

/** Accept only freshly authorized passages. A changed snapshot yields a different fingerprint. */
export function createLocalSemanticRanker() {
  const cache = new Map<string, { index: LocalIndex; eviction: ReturnType<typeof setTimeout> }>();
  const remove = (key: string) => {
    clearTimeout(cache.get(key)?.eviction);
    cache.delete(key);
  };
  return (workspaceId: string, passages: readonly SemanticPassage[], query: string, signal?: AbortSignal) => {
    signal?.throwIfAborted();
    if (!passages.length) return { ranked: [] as RankedPassage[], dimensions: 0, indexReused: false };
    const hash = createHash("sha256").update(JSON.stringify([workspaceId]));
    for (const passage of passages) hash.update(JSON.stringify(passage));
    const fingerprint = hash.digest("hex");
    const existing = cache.get(fingerprint);
    if (existing) return { ...rankLocalIndex(existing.index, query, signal), indexReused: true };
    const index = fitLocalIndex(passages, signal);
    if (cache.size >= 4) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) remove(oldest);
    }
    const eviction = setTimeout(() => cache.delete(fingerprint), 60_000);
    eviction.unref();
    cache.set(fingerprint, { index, eviction });
    return { ...rankLocalIndex(index, query, signal), indexReused: false };
  };
}

export function rankEmbeddings(vectors: readonly number[][]): RankedPassage[] {
  const norm = (vector: number[]) => Math.hypot(...vector);
  const [query, ...passages] = vectors;
  if (!query) return [];
  const queryNorm = norm(query);
  if (!queryNorm) return [];
  const ranked: RankedPassage[] = [];
  for (const [index, vector] of passages.entries()) {
    const magnitude = norm(vector) * queryNorm;
    if (!magnitude) continue;
    let sum = 0;
    for (let dimension = 0; dimension < query.length; dimension++) sum += query[dimension] * vector[dimension];
    const score = Math.min(1, sum / magnitude);
    if (score >= 0.08) ranked.push({ index, score });
  }
  return ranked.sort((left, right) => right.score - left.score || left.index - right.index);
}
