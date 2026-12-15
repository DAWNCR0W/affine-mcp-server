import type * as Y from "yjs";
import { z } from "zod/v3";
import { documentRevision } from "../util/documentRevision.js";
import { ToolFailure } from "../util/mcp.js";

export const databasePageInput = {
  offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional()
    .describe("Zero-based row offset. Start at 0 to request page metadata. The default page size is 200."),
  pageRevision: z.string().regex(/^[a-f0-9]{64}$/).optional()
    .describe("Pass the first page's pageRevision on later pages to detect document changes. Keep the same query."),
};

export type DatabasePageInput = { offset?: number; limit?: number; pageRevision?: string };

/** Keep limit-only reads unchanged. CSV opts into paging with either offset or limit. */
export function databasePage<T>(doc: Y.Doc, rows: T[], input: DatabasePageInput) {
  if (input.offset === undefined && input.pageRevision === undefined) {
    return { items: input.limit === undefined ? rows : rows.slice(0, input.limit), page: {} };
  }
  const offset = input.offset ?? 0;
  const limit = input.limit ?? 200;
  const pageRevision = documentRevision(doc);
  if (input.pageRevision !== undefined && input.pageRevision !== pageRevision) {
    throw new ToolFailure("The document changed between database pages.", "database_page_changed",
      "Restart at offset 0 without pageRevision. Discard earlier pages before combining results.");
  }
  const items = rows.slice(offset, offset + limit);
  const hasMore = offset + items.length < rows.length;
  return {
    items,
    page: { offset, limit, totalCount: rows.length, hasMore, nextOffset: hasMore ? offset + items.length : null, pageRevision },
  };
}

/** Compare precomputed display keys. Missing values sort last in both directions. */
export function compareDatabaseKeys(left: unknown[], right: unknown[], sorting: { dir: "asc" | "desc" }[]) {
  for (let i = 0; i < sorting.length; i++) {
    const a = left[i], b = right[i];
    if (a === b) continue;
    if (a === null) return 1;
    if (b === null) return -1;
    const order = typeof a === "number" && typeof b === "number" ? a - b
      : String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
    if (order) return sorting[i].dir === "desc" ? -order : order;
  }
  return 0;
}
