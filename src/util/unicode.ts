export const graphemes = new Intl.Segmenter("en", { granularity: "grapheme" });

/** Trim partial context, but always include the full clusters touched by a match. */
export function graphemeRange(text: string, start: number, end: number, match?: { start: number; end: number }) {
  if (start <= 0 && end >= text.length) return { start: 0, end: text.length };
  const segments = graphemes.segment(text);
  if (start > 0) {
    const first = segments.containing(start);
    if (first && first.index !== start) {
      const after = first.index + first.segment.length;
      start = match && after > match.start ? first.index : after;
    }
  }
  if (end < text.length) {
    const last = segments.containing(end);
    if (last && last.index !== end) {
      end = match && last.index < match.end ? last.index + last.segment.length : last.index;
    }
  }
  return { start, end: Math.max(start, end) };
}

/** Slice at UTF-16 offsets without returning partial graphemes at either end. */
export function wholeGraphemeSlice(text: string, start: number, end: number): string {
  const range = graphemeRange(text, start, end);
  return text.slice(range.start, range.end);
}

export function codePointPrefixEnd(value: string, limit: number): number {
  let end = 0;
  for (const character of value) {
    if (limit-- === 0) break;
    end += character.length;
  }
  return end;
}
