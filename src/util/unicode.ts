export const graphemes = new Intl.Segmenter("en", { granularity: "grapheme" });

/** Slice at UTF-16 offsets without returning partial graphemes at either end. */
export function wholeGraphemeSlice(text: string, start: number, end: number): string {
  if (start <= 0 && end >= text.length) return text;
  const segments = graphemes.segment(text);
  if (start > 0) {
    const first = segments.containing(start);
    if (first && first.index !== start) start = first.index + first.segment.length;
  }
  if (end < text.length) end = segments.containing(end)?.index ?? end;
  return text.slice(start, end);
}

export function codePointPrefixEnd(value: string, limit: number): number {
  let end = 0;
  for (const character of value) {
    if (limit-- === 0) break;
    end += character.length;
  }
  return end;
}
