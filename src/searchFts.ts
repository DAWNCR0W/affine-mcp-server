import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { normalizeWorkspaceSearchText } from "./searchText.js";
import type { WorkspaceSearchCorpusEntry } from "./workspaceSearch.js";

const INDEX_TTL_MS = 30_000;
const MAX_INDEX_ENTRIES = 5000;
const MAX_INDEX_CHARS = 1_000_000;

type IndexedDocument = { digest: string; rowIds: number[] };
type SearchFtsResult = {
  candidates: number[];
  backend: "sqlite_fts5" | "literal";
  reusedDocuments: number;
  updatedDocuments: number;
};

function gramsText(value: string): string {
  // A coarse superset only. Lower then upper unifies both forms of Greek
  // sigma and sharp S without relying on SQLite's case tables. Expansions
  // and removed separators may add candidates, never decide final matches.
  return normalizeWorkspaceSearchText(value).toLowerCase().toUpperCase().replace(/[^\p{L}\p{M}\p{N}]/gu, "");
}

function literal(length: number): SearchFtsResult {
  return {
    candidates: Array.from({ length }, (_, index) => index),
    backend: "literal",
    reusedDocuments: 0,
    updatedDocuments: 0,
  };
}

/** Incrementally index the caller's freshly read and authorized corpus. */
export function createSearchFts() {
  let db: DatabaseSync | undefined;
  let workspace: string | undefined;
  let available = true;
  let eviction: ReturnType<typeof setTimeout> | undefined;
  let expiresAt = 0;
  let documents = new Map<string, IndexedDocument>();
  let nextRowId = 1;

  function clear() {
    clearTimeout(eviction);
    eviction = undefined;
    db?.close();
    db = undefined;
    workspace = undefined;
    expiresAt = 0;
    documents.clear();
    nextRowId = 1;
  }

  return (
    workspaceId: string,
    entries: readonly WorkspaceSearchCorpusEntry[],
    query: string,
    signal?: AbortSignal,
  ): SearchFtsResult => {
    signal?.throwIfAborted();
    if (!available) return literal(entries.length);
    if (entries.length > MAX_INDEX_ENTRIES ||
      entries.reduce((sum, entry) => sum + entry.text.length, 0) > MAX_INDEX_CHARS) {
      clear();
      return literal(entries.length);
    }

    const needle = gramsText(query);
    // SQLite counts Unicode code points, not UTF-16 units. Keep the direct
    // path for short non-ASCII phrases with only one possible trigram.
    const length = Array.from(needle).length;
    const useLiteral = length < 3 || (length === 3 && /[^A-Z0-9]/u.test(needle));
    try {
      if (db && (workspace !== workspaceId || performance.now() >= expiresAt)) clear();
      if (!db) {
        if (!entries.length || useLiteral) return literal(entries.length);
        // If opening or creating the virtual table fails, retain the portable matcher.
        available = false;
        const sqlite = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite") | undefined;
        if (!sqlite) return literal(entries.length);
        db = new sqlite.DatabaseSync(":memory:");
        db.exec(`PRAGMA temp_store = MEMORY;
          PRAGMA page_size = 4096;
          PRAGMA max_page_count = 8192;
          CREATE VIRTUAL TABLE search_fts USING fts5(
            body, tokenize = 'trigram case_sensitive 1', content = '', contentless_delete = 1
          );`);
        available = true;
        workspace = workspaceId;
        expiresAt = performance.now() + INDEX_TTL_MS;
        eviction = setTimeout(clear, INDEX_TTL_MS);
        eviction.unref();
      }
      if (!entries.length) {
        clear();
        return literal(0);
      }

      const positions = new Map<string, number[]>();
      for (const [index, entry] of entries.entries()) {
        const indexes = positions.get(entry.docId);
        if (indexes) indexes.push(index);
        else positions.set(entry.docId, [index]);
      }
      const current = new Map<string, IndexedDocument>();
      const rows = new Array<number>(entries.length);
      const insert = db.prepare("INSERT INTO search_fts (rowid, body) VALUES (?, ?)");
      const remove = db.prepare("DELETE FROM search_fts WHERE rowid = ?");
      // A contentless FTS5 delete may report the previous internal segment
      // rowid in run().lastInsertRowid. It can exceed Number.MAX_SAFE_INTEGER
      // even though every rowid we supply is small.
      insert.setReadBigInts(true);
      remove.setReadBigInts(true);
      let reusedDocuments = 0;
      let updatedDocuments = 0;

      db.exec("BEGIN");
      for (const [docId, old] of documents) {
        if (!positions.has(docId)) for (const rowId of old.rowIds) remove.run(rowId);
      }
      for (const [docId, indexes] of positions) {
        signal?.throwIfAborted();
        // Hash the ordered source text with unambiguous entry boundaries.
        // JSON encoding also distinguishes lone surrogates before UTF-8 hashing.
        const hash = createHash("sha256");
        for (const index of indexes) hash.update(JSON.stringify(entries[index].text) + "\n");
        const digest = hash.digest("hex");
        const old = documents.get(docId);
        let rowIds: number[];
        if (old?.digest === digest) {
          rowIds = old.rowIds;
          reusedDocuments++;
        } else {
          if (old) for (const rowId of old.rowIds) remove.run(rowId);
          rowIds = indexes.map(index => {
            const rowId = nextRowId++;
            insert.run(rowId, gramsText(entries[index].text));
            return rowId;
          });
          updatedDocuments++;
        }
        indexes.forEach((index, position) => { rows[index] = rowIds[position]; });
        current.set(docId, { digest, rowIds });
      }
      db.exec("COMMIT");
      documents = current;

      signal?.throwIfAborted();
      if (useLiteral) return { ...literal(entries.length), reusedDocuments, updatedDocuments };
      const hits = db.prepare("SELECT rowid FROM search_fts WHERE search_fts MATCH ?").all('"' + needle + '"');
      const matching = new Set(hits.map(hit => hit.rowid));
      const candidates: number[] = [];
      rows.forEach((rowId, index) => { if (matching.has(rowId)) candidates.push(index); });
      return { candidates, backend: "sqlite_fts5", reusedDocuments, updatedDocuments };
    } catch {
      // Closing also rolls back isolated pending writes. Broken or absent
      // SQLite support must leave the full corpus available to the matcher.
      clear();
      signal?.throwIfAborted();
      return literal(entries.length);
    }
  };
}
