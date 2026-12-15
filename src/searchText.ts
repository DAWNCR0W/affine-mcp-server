import { graphemes, graphemeRange } from "./util/unicode.js";

export function normalizeWorkspaceSearchText(value: string): string {
  return value.normalize("NFKC").replace(/\s+/gu, " ").trim();
}

function escapePattern(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function unicodeLiteralPattern(value: string): RegExp {
  return new RegExp(escapePattern(value), "iu");
}

// Han and kana alternate within Japanese words. Keep other writing systems
// separate, even in a single query. Script extensions include punctuation
// and digits, so require a letter at the start of a grapheme.
const spacingGroups = [
  /[\p{Script=Han}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}]/u,
  /\p{Script=Hangul}/u,
  /\p{Script=Thai}/u,
  /\p{Script=Lao}/u,
  /\p{Script=Khmer}/u,
  /\p{Script=Myanmar}/u,
];

export function hasSpacingScript(value: string): boolean {
  return spacingGroups.some(pattern => pattern.test(value));
}

export function spacingGroup(cluster: string): number {
  const base = /^\p{L}/u.exec(cluster)?.[0];
  return base ? spacingGroups.findIndex(pattern => pattern.test(base)) : -1;
}

function spacingPattern(query: string): RegExp | undefined {
  if (!hasSpacingScript(query)) return;
  let previous = -1;
  let space = false;
  let flexible = false;
  let pattern = "";
  for (const { segment } of graphemes.segment(query)) {
    if (segment === " ") {
      space = true;
      continue;
    }
    const group = spacingGroup(segment);
    if (group >= 0 && group === previous) {
      pattern += " ?";
      flexible = true;
    } else if (space) {
      pattern += " ";
    }
    pattern += escapePattern(segment);
    space = false;
    previous = group;
  }
  return flexible ? new RegExp(pattern, "iu") : undefined;
}

// Compile once per request. Match on the display string so case folding
// cannot shift the excerpt offsets, even when the index expands a character.
export function createSearchMatcher(needle: string, matchSpacing = false) {
  const query = normalizeWorkspaceSearchText(needle);
  const literal = query && unicodeLiteralPattern(query);
  const spacing = matchSpacing ? spacingPattern(query) : undefined;
  return (value: string) => {
    if (!literal) return;
    const display = normalizeWorkspaceSearchText(value);
    const exact = literal.exec(display);
    const hit = exact ?? spacing?.exec(display);
    if (!hit) return;
    const start = Math.max(0, hit.index - 80);
    const matchEnd = hit.index + hit[0].length;
    const end = Math.min(display.length, Math.max(matchEnd + 100, start + 220));
    const range = graphemeRange(display, start, end, { start: hit.index, end: matchEnd });
    const snippet = (range.start > 0 ? "…" : "") + display.slice(range.start, range.end) +
      (range.end < display.length ? "…" : "");
    return { snippet, match: exact ? "literal" as const : "spacing" as const };
  };
}

export function findWorkspaceSearchSnippet(value: string, needle: string): string | undefined {
  return createSearchMatcher(needle)(value)?.snippet;
}

/** Locate an NFKC match in the original text for copyable block excerpts. */
export function findOriginalMatch(text: string, pattern: RegExp) {
  const comparable = text.normalize("NFKC");
  const match = pattern.exec(comparable);
  if (!match) return;
  if (text === comparable) return { index: match.index, length: match[0].length };

  // NFKC can expand ligatures, compose letters and reorder different marks.
  // Equal decomposed code points retain their relative order. Count their
  // occurrences before and in the match, then locate those occurrences in
  // the source. Only the distinct code points in the query need counters.
  const wanted = new Map<string, { skip: number; take: number }>();
  for (const unit of match[0].normalize("NFKD")) {
    const counter = wanted.get(unit);
    if (counter) counter.take++;
    else wanted.set(unit, { skip: 0, take: 1 });
  }
  for (const unit of comparable.slice(0, match.index).normalize("NFKD")) {
    const counter = wanted.get(unit);
    if (counter) counter.skip++;
  }
  let index = 0;
  let start: number | undefined;
  for (const character of text) {
    for (const unit of character.normalize("NFKD")) {
      const counter = wanted.get(unit);
      if (!counter) continue;
      if (counter.skip) {
        counter.skip--;
        continue;
      }
      start ??= index;
      if (--counter.take === 0) wanted.delete(unit);
      if (!wanted.size) return { index: start, length: index + character.length - start };
    }
    index += character.length;
  }
}
