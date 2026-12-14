import * as Y from "yjs";
import type { GraphQLClient } from "./graphqlClient.js";
import { richTextValueToString } from "./markdown/richText.js";
import { ToolFailure } from "./util/mcp.js";
import { connectWorkspaceSocket, joinWorkspace, loadDoc, wsUrlFromGraphQLEndpoint } from "./ws.js";

export const SEARCH_KINDS = ["title", "block", "table_cell", "database_cell", "canvas"] as const;
export type SearchKind = typeof SEARCH_KINDS[number];
export const MAX_SCAN_DOCUMENTS = 20;
export const MAX_SEARCH_LIMIT = 50;
const MAX_CORPUS_ENTRIES = 5000;
const MAX_CORPUS_CHARS = 1_000_000;
const MAX_ENTRY_CHARS = 12_000;
const MAX_DOC_BYTES = 4 * 1024 * 1024;
const MAX_CORPUS_BYTES = 16 * 1024 * 1024;
const SCAN_DEADLINE_MS = 30_000;

export type WorkspaceSearchLocator = {
  blockId?: string;
  canvasBlockId?: string;
  elementId?: string;
  frameId?: string;
  rowId?: string;
  columnId?: string;
  mode?: "edgeless";
};

export type WorkspaceSearchCorpusEntry = {
  docId: string;
  title: string;
  kind: SearchKind;
  text: string;
  locator: WorkspaceSearchLocator;
};
export type WorkspaceSearchCoverage = {
  scope: "selected_documents";
  requestedDocuments: number;
  scannedDocuments: number;
  skippedDocuments: number;
  corpusTruncated: boolean;
};

type SearchGraphQL = Pick<GraphQLClient, "request">;
type ScanGraphQL = Pick<GraphQLClient, "request" | "getConnectionAuth">;

const INDEX_QUERY = `query WorkspaceSearchIndex($workspaceId: String!, $input: SearchDocsInput!) {
  workspace(id: $workspaceId) {
    id
    searchDocs(input: $input) { docId title blockId highlight }
  }
}`;
const SCOPE_QUERY = `query WorkspaceSearchScope($workspaceId: String!) {
  workspace(id: $workspaceId) { id }
}`;
// pageMeta asserts Doc.Read directly in stable and beta. The older doc field
// can return placeholder metadata after a miss, so its presence is insufficient.
const ACCESS_QUERY = `query WorkspaceSearchDocumentAccess($workspaceId: String!, $docId: String!) {
  workspace(id: $workspaceId) { id pageMeta(pageId: $docId) { __typename } }
}`;

function knownAccessError(error: unknown): boolean {
  return error instanceof ToolFailure && error.code === "access_denied";
}

/** Distinguish missing/denied docs from a broken upstream auth or permission API. */
export async function hasDocumentAccess(gql: SearchGraphQL, workspaceId: string, docId: string): Promise<boolean> {
  try {
    const data = await gql.request<{ workspace?: { id?: string; pageMeta?: { __typename?: string } | null } }>(
      ACCESS_QUERY, { workspaceId, docId },
    );
    return data?.workspace?.id === workspaceId && data.workspace.pageMeta?.__typename === "WorkspaceDocMeta";
  } catch (error) {
    if (knownAccessError(error) || (error instanceof Error &&
      /\b(?:forbidden|permission denied|access denied|not allowed|not found|does not exist)\b/i.test(error.message))) {
      return false;
    }
    if (error instanceof ToolFailure && (error.code === "auth_required" || error.code === "rate_limited")) throw error;
    throw new ToolFailure(
      "AFFiNE did not complete the document permission check.",
      "workspace_search_permission_unavailable",
      "Check the selected AFFiNE server and credentials. Search returns no unverified document excerpts.",
    );
  }
}

type IndexedHit = {
  docId: string;
  title: string;
  snippet: string;
  locator: WorkspaceSearchLocator;
};
const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
export const validSearchId = (id: string) => ID_PATTERN.test(id);

function boundedText(text: string, limit: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= limit) return trimmed;
  // Leave surrogate pairs intact at an excerpt boundary.
  return trimmed.slice(0, limit).replace(/[\uD800-\uDBFF]$/u, "");
}

export async function searchWorkspaceIndex(gql: SearchGraphQL, workspaceId: string, query: string, limit: number, signal?: AbortSignal) {
  signal?.throwIfAborted();
  let data: { workspace?: { id?: string; searchDocs?: unknown } };
  try {
    data = await gql.request(INDEX_QUERY, { workspaceId, input: { keyword: query, limit } });
  } catch (error) {
    if (error instanceof Error && /search provider|Cannot query field ["\x27]searchDocs["\x27]|searchDocs.*(?:not|disabled|unavailable)|indexer|indexing.*(?:disabled|unavailable)/i.test(error.message)) {
      throw new ToolFailure(
        "AFFiNE's workspace search index is unavailable.",
        "workspace_search_index_unavailable",
        'Try mode "scan" with an explicit list of readable docIds, or check the AFFiNE indexer.',
      );
    }
    throw error;
  }
  signal?.throwIfAborted();
  if (data?.workspace?.id !== workspaceId || !Array.isArray(data.workspace.searchDocs)) {
    throw new ToolFailure("AFFiNE did not return the requested workspace search index.", "workspace_search_index_unavailable",
      'Try mode "scan" with explicitly selected docIds, or check workspace search settings and permissions.');
  }
  const candidates = data.workspace.searchDocs.slice(0, limit);
  // Do not return an index title or highlight without rechecking Doc.Read.
  const hits: IndexedHit[] = [];
  const examined = new Set<string>();
  for (let start = 0; start < candidates.length; start += 4) {
    signal?.throwIfAborted();
    const batch: { docId: string; title: string; highlight: string; blockId?: string }[] = [];
    for (const item of candidates.slice(start, start + 4)) {
      if (!item || typeof item.docId !== "string" || !validSearchId(item.docId) || item.docId === workspaceId ||
        examined.has(item.docId) || typeof item.title !== "string" || typeof item.highlight !== "string") continue;
      examined.add(item.docId);
      batch.push(item);
    }
    const allowed = await Promise.all(batch.map(item => hasDocumentAccess(gql, workspaceId, item.docId)));
    for (const [index, item] of batch.entries()) {
      if (!allowed[index]) continue;
      const locator = item.blockId && validSearchId(item.blockId) ? { blockId: item.blockId } : {};
      const highlight = item.highlight.replace(/<\/?b>/gi, "").replace(/\s+/g, " ");
      hits.push({ docId: item.docId, title: boundedText(item.title, 240), snippet: boundedText(highlight, 360), locator });
    }
  }
  signal?.throwIfAborted();
  return { hits, resultLimitReached: hits.length >= limit };
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) && !(value instanceof Y.AbstractType);
}

function field(value: unknown, key: string): unknown {
  if (value instanceof Y.Map) return value.get(key);
  return record(value) && Object.hasOwn(value, key) ? value[key] : undefined;
}

function entries(value: unknown): Iterable<[string, unknown]> {
  if (value instanceof Y.Map) return value.entries();
  return record(value) ? Object.entries(value) : [];
}

function array(value: unknown): unknown[] {
  return value instanceof Y.Array ? value.toArray() : Array.isArray(value) ? value : [];
}

function strings(value: unknown): string[] {
  return array(value).flat(1).filter((entry): entry is string => typeof entry === "string");
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function humanText(value: unknown): string {
  if (typeof value === "string") return value;
  if (value instanceof Y.Text) return value.toString();
  return richTextValueToString(value);
}

function databaseCellText(value: unknown, definition: unknown, options?: Map<string, string>): string {
  const type = field(definition, "type");
  if (type === "select" || type === "multi-select") {
    const keys = typeof value === "string" ? [value] : strings(value);
    return keys.map(key => options?.get(key) ?? "").filter(Boolean).join(", ");
  }
  if (type === "attachment") {
    const values = Array.isArray(value) || value instanceof Y.Array ? array(value) : [...entries(value)].map(([, entry]) => entry);
    return values.map(entry => str(field(entry, "name"))).filter(Boolean).join(", ");
  }
  const text = humanText(value);
  if (text) return text;
  if (type === "link") return str(field(value, "text")) || str(field(value, "url"));
  if ((type === "date" || type === "created-time") && typeof value === "number") {
    const date = new Date(value);
    return Number.isNaN(date.valueOf()) ? "" : date.toISOString().slice(0, 10);
  }
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "";
  if (typeof value === "boolean") return String(value);
  return "";
}

function* tableTexts(block: Y.Map<unknown>, blockId: string, baseLocator: WorkspaceSearchLocator) {
  const found = new Set<string>();
  for (const [key, value] of block.entries()) {
    const match = /^prop:cells\.([^.:]+):([^.:]+)\.text$/.exec(key);
    if (!match) continue;
    const [, rowId, columnId] = match;
    found.add(`${rowId}:${columnId}`);
    yield { text: humanText(value), locator: { ...baseLocator, blockId, rowId, columnId } };
  }
  for (const [key, cell] of entries(block.get("prop:cells"))) {
    const match = /^([^:]+):([^:]+)$/.exec(key);
    if (!match || found.has(key)) continue;
    const [, rowId, columnId] = match;
    yield { text: humanText(field(cell, "text") ?? cell), locator: { ...baseLocator, blockId, rowId, columnId } };
  }
}

function* databaseTexts(blocks: Y.Map<unknown>, block: Y.Map<unknown>, blockId: string, baseLocator: WorkspaceSearchLocator) {
  const definitions = new Map<string, { definition: unknown; options: Map<string, string> }>();
  for (const definition of array(block.get("prop:columns"))) {
    const id = str(field(definition, "id"));
    if (!id) continue;
    const options = new Map<string, string>();
    for (const option of array(field(field(definition, "data"), "options"))) {
      const optionId = str(field(option, "id"));
      const value = str(field(option, "value"));
      if (optionId && value) options.set(optionId, value);
    }
    definitions.set(id, { definition, options });
  }
  const cells = block.get("prop:cells");
  for (const rowId of strings(block.get("sys:children"))) {
    if (!(blocks.get(rowId) instanceof Y.Map)) continue;
    for (const [columnId, cell] of entries(field(cells, rowId))) {
      const column = definitions.get(columnId);
      if (!column) continue;
      const text = databaseCellText(field(cell, "value"), column.definition, column.options);
      yield { text, locator: { ...baseLocator, blockId, rowId, columnId } };
    }
  }
}

/** Read only blocks reachable from the page. Do not index dangling map entries. */
function* extractDocumentText(doc: Y.Doc, docId: string, kinds: Set<SearchKind>) {
  const blocks = doc.getMap("blocks");
  const page = [...blocks.entries()].find(([, block]) => field(block, "sys:flavour") === "affine:page");
  if (!page) return;
  const [pageId, pageBlock] = page;
  const title = boundedText(humanText(field(pageBlock, "prop:title")), 240);
  const visited = new Set<string>();
  type BlockLocation = { blockId: string; onSurface: boolean; canvasBlockId?: string };
  const reachable: (BlockLocation & { block: Y.Map<unknown> })[] = [];
  const pending: BlockLocation[] = [{ blockId: pageId, onSurface: false }];
  const frames = new Map<string, string>();
  while (pending.length) {
    const { blockId, onSurface, canvasBlockId } = pending.pop()!;
    if (!validSearchId(blockId) || visited.has(blockId)) continue;
    visited.add(blockId);
    const block = blocks.get(blockId);
    if (!(block instanceof Y.Map)) continue;
    const flavour = block.get("sys:flavour");
    const onlyOnCanvas = flavour === "affine:note" &&
      (block.get("prop:displayMode") === "edgeless" ||
        (!block.get("prop:displayMode") && block.get("prop:hidden") === true));
    const canvasTarget = onlyOnCanvas ? blockId : canvasBlockId;
    reachable.push({ blockId, block, onSurface, canvasBlockId: canvasTarget });
    if (flavour === "affine:frame") {
      const owned = block.get("prop:childElementIds");
      for (const [member, included] of entries(owned)) if (included && !frames.has(member)) frames.set(member, blockId);
      for (const member of strings(owned)) if (!frames.has(member)) frames.set(member, blockId);
    }
    for (const childId of strings(block.get("sys:children")).reverse()) {
      pending.push({ blockId: childId, onSurface: onSurface || flavour === "affine:surface", canvasBlockId: canvasTarget });
    }
  }
  if (kinds.has("title")) yield { docId, title, kind: "title" as const, text: title, locator: {} };
  for (const { blockId, block, onSurface, canvasBlockId } of reachable) {
    const flavour = block.get("sys:flavour");
    const frameId = frames.get(canvasBlockId ?? blockId);
    const canvas = onSurface || canvasBlockId !== undefined || frameId !== undefined ||
      flavour === "affine:edgeless-text" || flavour === "affine:frame";
    const locator: WorkspaceSearchLocator = canvas ? {
      blockId, mode: "edgeless", ...(frameId && { frameId }),
      ...(canvasBlockId && canvasBlockId !== blockId && { canvasBlockId }),
    } : { blockId };
    if (canvas && kinds.has("canvas") || !canvas && kinds.has("block")) {
      const kind = canvas ? "canvas" as const : "block" as const;
      const text = ["prop:text", "prop:caption", "prop:name", "prop:latex", ...(flavour === "affine:page" ? [] : ["prop:title"])]
        .map(key => humanText(block.get(key))).filter(Boolean).join("\n");
      if (text) yield { docId, title, kind, text, locator };
    }
    if (flavour === "affine:table" && kinds.has("table_cell")) {
      for (const item of tableTexts(block, blockId, locator)) yield { docId, title, kind: "table_cell" as const, ...item };
    }
    if (flavour === "affine:database" && kinds.has("database_cell")) {
      for (const item of databaseTexts(blocks, block, blockId, locator)) yield { docId, title, kind: "database_cell" as const, ...item };
    }
    if (flavour === "affine:surface" && kinds.has("canvas")) {
      for (const [elementId, element] of entries(field(block.get("prop:elements"), "value"))) {
        if (!validSearchId(elementId)) continue;
        const text = ["text", "title", "label"].map(key => humanText(field(element, key))).filter(Boolean).join("\n");
        const frameId = frames.get(elementId);
        if (text) yield { docId, title, kind: "canvas" as const, text, locator: { elementId, frameId, mode: "edgeless" as const } };
      }
    }
  }
}

export async function collectWorkspaceSearchCorpus(
  gql: ScanGraphQL,
  workspaceId: string,
  docIds: readonly string[],
  options: { signal?: AbortSignal; kinds?: readonly SearchKind[] } = {},
): Promise<{ entries: WorkspaceSearchCorpusEntry[]; coverage: WorkspaceSearchCoverage }> {
  if (!docIds.length || docIds.length > MAX_SCAN_DOCUMENTS || !validSearchId(workspaceId) ||
    docIds.some(id => !validSearchId(id) || id === workspaceId) || new Set(docIds).size !== docIds.length) {
    throw new ToolFailure("A scan requires distinct document IDs in the selected workspace.", "invalid_arguments");
  }
  options.signal?.throwIfAborted();
  const scoped = await gql.request<{ workspace?: { id?: string } }>(SCOPE_QUERY, { workspaceId });
  if (scoped?.workspace?.id !== workspaceId) throw new ToolFailure("The requested workspace is unavailable.", "access_denied");
  const deadline = performance.now() + SCAN_DEADLINE_MS;
  const permitted: string[] = [];
  for (let start = 0; start < docIds.length && performance.now() < deadline; start += 4) {
    options.signal?.throwIfAborted();
    const batch = docIds.slice(start, start + 4);
    const access = await Promise.all(batch.map(docId => hasDocumentAccess(gql, workspaceId, docId)));
    permitted.push(...batch.filter((_, index) => access[index]));
  }
  const entries: WorkspaceSearchCorpusEntry[] = [];
  const coverage: WorkspaceSearchCoverage = {
    scope: "selected_documents",
    requestedDocuments: docIds.length,
    scannedDocuments: 0,
    skippedDocuments: docIds.length,
    corpusTruncated: performance.now() >= deadline,
  };
  if (!permitted.length || coverage.corpusTruncated) return { entries, coverage };

  options.signal?.throwIfAborted();
  const { endpoint, cookie, bearer } = await gql.getConnectionAuth();
  const socket = await connectWorkspaceSocket(wsUrlFromGraphQLEndpoint(endpoint), cookie, bearer);
  const stop = () => { socket.disconnect(); };
  const timer = setTimeout(stop, Math.max(0, deadline - performance.now()));
  options.signal?.addEventListener("abort", stop, { once: true });
  try {
    options.signal?.throwIfAborted();
    await joinWorkspace(socket, workspaceId);
    const kinds = new Set(options.kinds ?? SEARCH_KINDS);
    let bytes = 0;
    let chars = 0;
    for (const docId of permitted) {
      options.signal?.throwIfAborted();
      if (performance.now() >= deadline || bytes >= MAX_CORPUS_BYTES || chars >= MAX_CORPUS_CHARS || entries.length >= MAX_CORPUS_ENTRIES) {
        coverage.corpusTruncated = true;
        break;
      }
      const snapshot = await loadDoc(socket, workspaceId, docId).catch(error => {
        options.signal?.throwIfAborted();
        if (performance.now() >= deadline) return undefined;
        if (knownAccessError(error) || (error instanceof Error && /forbidden|permission|not allowed|does not exist/i.test(error.message))) return undefined;
        throw error;
      });
      if (!snapshot?.missing) {
        if (performance.now() >= deadline) coverage.corpusTruncated = true;
        continue;
      }
      // This check precedes decoding. The realtime call may already have
      // received the payload, but it cannot grow the Yjs decoding budget.
      const size = Buffer.byteLength(snapshot.missing, "base64");
      if (size > MAX_DOC_BYTES || bytes + size > MAX_CORPUS_BYTES) {
        coverage.corpusTruncated = true;
        continue;
      }
      bytes += size;
      const doc = new Y.Doc();
      try {
        Y.applyUpdate(doc, Buffer.from(snapshot.missing, "base64"));
        for (const entry of extractDocumentText(doc, docId, kinds)) {
          options.signal?.throwIfAborted();
          const remaining = Math.min(MAX_ENTRY_CHARS, MAX_CORPUS_CHARS - chars);
          if (remaining <= 0 || entries.length >= MAX_CORPUS_ENTRIES || performance.now() >= deadline) {
            coverage.corpusTruncated = true;
            break;
          }
          const text = boundedText(entry.text, remaining);
          if (!text) continue;
          if (entry.text.trim().length > remaining) coverage.corpusTruncated = true;
          entries.push({ ...entry, text });
          chars += text.length;
        }
        coverage.scannedDocuments++;
      } finally {
        doc.destroy();
      }
    }
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", stop);
    stop();
  }
  coverage.skippedDocuments -= coverage.scannedDocuments;
  return { entries, coverage };
}

export function workspaceSearchDeepLink(baseUrl: string, workspaceId: string, docId: string, locator: WorkspaceSearchLocator): string {
  const url = new URL(`/workspace/${encodeURIComponent(workspaceId)}/${encodeURIComponent(docId)}`, baseUrl);
  url.username = "";
  url.password = "";
  if (locator.mode) url.searchParams.set("mode", locator.mode);
  if (locator.elementId) url.searchParams.set("elementIds", locator.elementId);
  else if (locator.blockId) url.searchParams.set("blockIds", locator.canvasBlockId ?? locator.blockId);
  return url.toString();
}

export function normalizeWorkspaceSearchText(value: string): string {
  return value.normalize("NFKC").replace(/\s+/gu, " ").trim();
}

export function findWorkspaceSearchSnippet(value: string, needle: string): string | undefined {
  const display = normalizeWorkspaceSearchText(value);
  const index = display.toLowerCase().indexOf(needle);
  if (index < 0) return;
  const start = Math.max(0, index - 80);
  const end = Math.min(display.length, Math.max(index + needle.length + 100, start + 220));
  const snippet = display.slice(start, end).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/gu, "");
  return (start > 0 ? "…" : "") + snippet + (end < display.length ? "…" : "");
}
