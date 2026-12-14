import { createHash } from "node:crypto";
import {
  normalizeWorkspaceSearchText,
  type WorkspaceSearchCorpusEntry,
} from "./workspaceSearch.js";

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
  for (const entry of entries) {
    const value = normalizeWorkspaceSearchText(entry.text);
    if (!value) continue;
    let passages = byDocument.get(entry.docId);
    if (!passages) byDocument.set(entry.docId, passages = []);
    const characters = Array.from(value);
    for (let offset = 0; offset < characters.length; offset += PASSAGE_SIZE - PASSAGE_OVERLAP) {
      const text = characters.slice(offset, offset + PASSAGE_SIZE).join("");
      passages.push({ ...entry, text, offset });
      if (offset + PASSAGE_SIZE >= characters.length) break;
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
  return { passages, total };
}

function weightedTerms(text: string): Map<string, number> {
  const terms = new Map<string, number>();
  const add = (term: string, weight: number) => {
    const previous = terms.get(term);
    if (previous === undefined && terms.size >= MAX_TERMS_PER_PASSAGE) return;
    terms.set(term, Math.min(4, (previous ?? 0) + weight));
  };
  for (const match of normalizeWorkspaceSearchText(text).toLowerCase().matchAll(/[\p{L}\p{N}]+/gu)) {
    const word = match[0];
    if (word.length <= 64 && !STOP_WORDS.has(word)) add(word, 1);
    // Hangul forms often differ by particles and inflections. These features
    // preserve a shared root even when the complete words differ.
    for (const { 0: run } of word.matchAll(/[가-힣]+/gu)) {
      for (let index = 0; index + 1 < run.length; index++) add("#" + run.slice(index, index + 2), 0.42);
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
  const termsByPassage = passages.map(passage => weightedTerms(passage.text));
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
