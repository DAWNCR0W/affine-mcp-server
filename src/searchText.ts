import { graphemes, wholeGraphemeSlice } from "./util/unicode.js";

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
  return /^\p{L}/u.test(cluster) ? spacingGroups.findIndex(pattern => pattern.test(cluster)) : -1;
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
    const end = Math.min(display.length, Math.max(hit.index + hit[0].length + 100, start + 220));
    const snippet = (start > 0 ? "…" : "") + wholeGraphemeSlice(display, start, end) +
      (end < display.length ? "…" : "");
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

  // NFKD has the same decomposed length before and after NFKC, even for a
  // ligature expanded to several letters or several letters composed to one.
  const from = comparable.slice(0, match.index).normalize("NFKD").length;
  const to = from + match[0].normalize("NFKD").length;
  // Only the final excerpt needs grapheme boundaries. Walking an entire
  // large block through Intl.Segmenter is costly on older Node releases.
  let offset = 0;
  let index = 0;
  let start = 0;
  for (const character of text) {
    if (offset <= from) start = index;
    offset += character.normalize("NFKD").length;
    index += character.length;
    if (offset >= to) return { index: start, length: index - start };
  }
}
