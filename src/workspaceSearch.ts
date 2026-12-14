import * as Y from "yjs";
import { GraphQLResponseError, type GraphQLClient } from "./graphqlClient.js";
import { richTextValueToString } from "./markdown/richText.js";
import { ToolFailure } from "./util/mcp.js";
import { connectWorkspaceSocket, joinWorkspace, loadDoc, SocketAckTimeout, wsUrlFromGraphQLEndpoint } from "./ws.js";

export const SEARCH_KINDS = ["title", "block", "table_cell", "database_cell", "canvas"] as const;
export type SearchKind = typeof SEARCH_KINDS[number];
export const MAX_SCAN_DOCUMENTS = 20;
export const MAX_SEARCH_PAGE_DOCUMENTS = 100;
export const MAX_SEARCH_LIMIT = 50;
const MAX_INDEX_CANDIDATES = 100;
const MAX_CORPUS_ENTRIES = 5000;
const MAX_CORPUS_CHARS = 1_000_000;
const MAX_ENTRY_CHARS = 12_000;
const MAX_DOC_BYTES = 4 * 1024 * 1024;
const MAX_CORPUS_BYTES = 16 * 1024 * 1024;
const SCAN_DEADLINE_MS = 30_000;
const INDEX_DEADLINE_MS = 30_000;
const CAPABILITIES_DEADLINE_MS = 10_000;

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

const CAPABILITIES_QUERY = `query WorkspaceSearchCapabilities($workspaceId: String!) {
  workspace(id: $workspaceId) { id }
  serverConfig { features }
}`;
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

export function searchWorkspaceAccessFailure(error: unknown): ToolFailure | undefined {
  if (error instanceof GraphQLResponseError && error.identifier === "SPACE_ACCESS_DENIED") {
    return new ToolFailure("The requested workspace is unavailable.", "access_denied");
  }
}

function isDocumentUnavailable(error: unknown, workspaceId: string, docId: string): boolean {
  if (error instanceof ToolFailure) return error.code === "access_denied";
  if (error instanceof GraphQLResponseError && ["DOC_ACTION_DENIED", "DOC_NOT_FOUND"].includes(error.identifier)) {
    return true;
  }
  if (!(error instanceof Error)) return false;
  const message = error.message.replace(/^GraphQL error: /, "").trim();
  if (message === "Doc " + docId + " under Space " + workspaceId + " not found." ||
    message === "Doc " + docId + " not found.") return true;
  const deniedDoc = /^You do not have permission to perform [\w.:-]{1,64} action on doc ([\w-]{1,128})\.$/i.exec(message);
  if (deniedDoc?.[1] === docId) return true;
  return /^(?:forbidden|permission denied|access denied|(?:you are )?not allowed to perform this action|(?:doc(?:ument)?|page) (?:not found|does not exist))[.!]?$/i.test(message);
}

/** Stop waiting promptly while existing transport deadlines clean up in-flight requests. */
export function waitForSearch<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

/** Distinguish missing/denied docs from a broken upstream auth or permission API. */
export async function hasDocumentAccess(
  gql: SearchGraphQL, workspaceId: string, docId: string, signal?: AbortSignal,
): Promise<boolean> {
  try {
    signal?.throwIfAborted();
    const data = await waitForSearch(
      gql.request<{ workspace?: { id?: string; pageMeta?: { __typename?: string } | null } }>(
        ACCESS_QUERY, { workspaceId, docId }, signal,
      ),
      signal,
    );
    signal?.throwIfAborted();
    return data?.workspace?.id === workspaceId && data.workspace.pageMeta?.__typename === "WorkspaceDocMeta";
  } catch (error) {
    signal?.throwIfAborted();
    const workspaceDenial = searchWorkspaceAccessFailure(error);
    if (workspaceDenial) throw workspaceDenial;
    if (isDocumentUnavailable(error, workspaceId, docId)) return false;
    const knownFailure = error instanceof ToolFailure &&
      ["auth_required", "rate_limited", "upstream_unavailable"].includes(error.code);
    throw new ToolFailure(
      "AFFiNE did not complete the document permission check.",
      knownFailure ? error.code : "workspace_search_permission_unavailable",
      knownFailure && error.recoveryGuidance ? error.recoveryGuidance :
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

function indexUnavailable() {
  return new ToolFailure(
    "AFFiNE's workspace search index is unavailable.",
    "workspace_search_index_unavailable",
    'Try mode "local" for a workspace search, or mode "scan" with explicit docIds.',
  );
}

async function checkIndexCapability(gql: SearchGraphQL, workspaceId: string, signal: AbortSignal) {
  // Some backend versions return a generic resolver error when the indexer
  // is disabled. Read the deployment feature list before invoking searchDocs.
  type Capabilities = { workspace?: { id?: string }; serverConfig?: { features?: unknown } };
  let data: Capabilities;
  try {
    data = await waitForSearch(gql.request<Capabilities>(CAPABILITIES_QUERY, { workspaceId }, signal), signal);
  } catch (error) {
    signal.throwIfAborted();
    // Older servers without feature discovery can still implement searchDocs.
    if (!(error instanceof ToolFailure) && error instanceof Error &&
      /Cannot query field ["'](?:serverConfig|features)["'] on type ["'](?:Query|ServerConfigType)["']/i.test(error.message)) return;
    throw searchWorkspaceAccessFailure(error) ?? error;
  }
  if (data?.workspace?.id !== workspaceId) throw new ToolFailure("The requested workspace is unavailable.", "access_denied");
  const features = data.serverConfig?.features;
  if (Array.isArray(features) && features.every(feature => typeof feature === "string") &&
      !features.some(feature => feature.toLowerCase() === "indexer")) throw indexUnavailable();
}

export async function searchWorkspaceIndex(gql: SearchGraphQL, workspaceId: string, query: string, limit: number, signal?: AbortSignal) {
  signal?.throwIfAborted();
  // A slow capability probe must not consume the actual index query budget.
  // A probe timeout alone cannot authorize a local scan. Try the index itself.
  const probe = AbortSignal.timeout(CAPABILITIES_DEADLINE_MS);
  try {
    await checkIndexCapability(gql, workspaceId, signal ? AbortSignal.any([signal, probe]) : probe);
  } catch (error) {
    signal?.throwIfAborted();
    if (!probe.aborted || error !== probe.reason) throw error;
  }
  signal?.throwIfAborted();
  const deadline = AbortSignal.timeout(INDEX_DEADLINE_MS);
  const budget = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const candidateLimit = Math.min(MAX_INDEX_CANDIDATES, Math.max(20, limit * 3));
  let data: { workspace?: { id?: string; searchDocs?: unknown } };
  try {
    data = await waitForSearch(gql.request(INDEX_QUERY, { workspaceId, input: { keyword: query, limit: candidateLimit } }, budget), budget);
  } catch (error) {
    signal?.throwIfAborted();
    if (error === deadline.reason && deadline.aborted) throw new ToolFailure("AFFiNE workspace index did not respond before the deadline.", "upstream_unavailable");
    if (error instanceof ToolFailure) throw error;
    // Only positive provider signals permit automatic traversal. In particular,
    // permission synchronization errors and unrelated HTTP failures must propagate.
    const message = error instanceof Error
      ? error.message.replace(/^GraphQL (?:error|HTTP 400): /, "").trim() : "";
    const provider = /^(?:SEARCH_PROVIDER_NOT_FOUND|SEARCH_PROVIDER_UNAVAILABLE|SEARCH_INDEX_FAILED|SEARCH_INDEX_NOT_READY|SEARCH_UNAVAILABLE)$/;
    const missingField = /^(?:Cannot query field ["']searchDocs["'] on type ["']\w+["']|Unknown type ["']SearchDocsInput["'])\.?$/i;
    // GraphQL may report both the missing input type and field. Every
    // validation error must be about search before local discovery can run.
    const missingSearch = message.split(/;\s*/).every(part => missingField.test(part));
    const unavailable = /^Search provider (?:not found|is (?:temporarily )?unavailable|is disabled)\.?$/i;
    const notReady = /^Search index (?:for Space [\w-]+ )?is (?:not ready(?: yet)?|(?:temporarily )?unavailable|disabled)\.?$/i;
    if (error instanceof GraphQLResponseError
      ? provider.test(error.identifier) || (error.identifier === "GRAPHQL_VALIDATION_FAILED" && missingSearch)
      : provider.test(message) || unavailable.test(message) || notReady.test(message) || missingSearch) {
      throw indexUnavailable();
    }
    throw searchWorkspaceAccessFailure(error) ?? error;
  }
  signal?.throwIfAborted();
  if (data?.workspace?.id !== workspaceId) {
    throw new ToolFailure("The requested workspace is unavailable.", "access_denied");
  }
  if (!Array.isArray(data.workspace.searchDocs)) {
    throw new ToolFailure("AFFiNE returned an invalid workspace search response.", "workspace_search_response_invalid");
  }
  const candidates = data.workspace.searchDocs.slice(0, candidateLimit);
  // Do not return an index title or highlight without rechecking Doc.Read.
  const hits: IndexedHit[] = [];
  const examined = new Set<string>();
  let readBudgetExhausted = false;
  try {
    for (let start = 0; start < candidates.length && hits.length < limit; start += 4) {
      signal?.throwIfAborted();
      const batch: { docId: string; title: string; highlight: string; blockId?: string }[] = [];
      for (const item of candidates.slice(start, start + 4)) {
        if (!item || typeof item.docId !== "string" || !validSearchId(item.docId) || item.docId === workspaceId ||
          examined.has(item.docId) || typeof item.title !== "string" || typeof item.highlight !== "string") continue;
        examined.add(item.docId);
        batch.push(item);
      }
      const allowed = await waitForSearch(Promise.all(batch.map(item => hasDocumentAccess(gql, workspaceId, item.docId, budget))), budget);
      for (const [index, item] of batch.entries()) {
        if (!allowed[index]) continue;
        const locator = item.blockId && validSearchId(item.blockId) ? { blockId: item.blockId } : {};
        const highlight = item.highlight.replace(/<\/?b>/gi, "").replace(/\s+/g, " ");
        hits.push({ docId: item.docId, title: boundedText(item.title, 240), snippet: boundedText(highlight, 360), locator });
      }
    }
  } catch (error) {
    signal?.throwIfAborted();
    if (!deadline.aborted || error !== deadline.reason) throw error;
    readBudgetExhausted = true;
  }
  signal?.throwIfAborted();
  return {
    hits: hits.slice(0, limit),
    resultLimitReached: hits.length >= limit,
    indexCoverageLimited: readBudgetExhausted || data.workspace.searchDocs.length >= candidateLimit,
  };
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
  const fullTitle = humanText(field(pageBlock, "prop:title"));
  const title = boundedText(fullTitle, 240);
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
  if (kinds.has("title")) yield { docId, title, kind: "title" as const, text: fullTitle, locator: {} };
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
  options: { signal?: AbortSignal; kinds?: readonly SearchKind[]; deadlineMs?: number; workspacePage?: boolean } = {},
): Promise<{ entries: WorkspaceSearchCorpusEntry[]; coverage: WorkspaceSearchCoverage; processedDocuments: number; timedOut: boolean }> {
  if (!docIds.length || docIds.length > (options.workspacePage ? MAX_SEARCH_PAGE_DOCUMENTS : MAX_SCAN_DOCUMENTS) || !validSearchId(workspaceId) ||
    docIds.some(id => !validSearchId(id) || id === workspaceId) || new Set(docIds).size !== docIds.length) {
    throw new ToolFailure("A scan requires distinct document IDs in the selected workspace.", "invalid_arguments");
  }
  options.signal?.throwIfAborted();
  const duration = Math.max(1, Math.min(SCAN_DEADLINE_MS, options.deadlineMs ?? SCAN_DEADLINE_MS));
  const deadline = performance.now() + duration;
  const deadlineSignal = AbortSignal.timeout(duration);
  const budget = options.signal ? AbortSignal.any([options.signal, deadlineSignal]) : deadlineSignal;
  const entries: WorkspaceSearchCorpusEntry[] = [];
  const coverage: WorkspaceSearchCoverage = {
    scope: "selected_documents",
    requestedDocuments: docIds.length,
    scannedDocuments: 0,
    skippedDocuments: docIds.length,
    corpusTruncated: false,
  };
  let socket: Awaited<ReturnType<typeof connectWorkspaceSocket>> | undefined;
  let processedDocuments = 0;
  let workspaceVerified = false;
  let timedOut = false;
  const kinds = new Set(options.kinds ?? SEARCH_KINDS);
  let bytes = 0;
  let chars = 0;
  try {
    const scoped = await waitForSearch(gql.request<{ workspace?: { id?: string } }>(SCOPE_QUERY, { workspaceId }, budget), budget);
    budget.throwIfAborted();
    if (scoped?.workspace?.id !== workspaceId) throw new ToolFailure("The requested workspace is unavailable.", "access_denied");
    workspaceVerified = true;
    // Check permission close to each read. A slow workspace can still make
    // progress without waiting for the entire inventory to be authorized.
    pages: for (let start = 0; start < docIds.length; start += 4) {
      budget.throwIfAborted();
      const batch = docIds.slice(start, start + 4);
      const access = await waitForSearch(Promise.all(batch.map(docId => hasDocumentAccess(gql, workspaceId, docId, budget))), budget);
      budget.throwIfAborted();
      for (const [index, docId] of batch.entries()) {
        if (!access[index]) {
          processedDocuments++;
          continue;
        }
        if (performance.now() >= deadline || bytes >= MAX_CORPUS_BYTES || chars >= MAX_CORPUS_CHARS || entries.length >= MAX_CORPUS_ENTRIES) {
          coverage.corpusTruncated = true;
          break pages;
        }
        if (!socket) {
          const { endpoint, cookie, bearer } = await waitForSearch(gql.getConnectionAuth(), budget);
          budget.throwIfAborted();
          const connecting = connectWorkspaceSocket(wsUrlFromGraphQLEndpoint(endpoint), cookie, bearer).then(connected => {
            if (budget.aborted) connected.disconnect();
            return connected;
          });
          socket = await waitForSearch(connecting, budget);
          budget.throwIfAborted();
          await waitForSearch(joinWorkspace(socket, workspaceId), budget);
          budget.throwIfAborted();
        }
        const snapshot = await waitForSearch(loadDoc(socket, workspaceId, docId), budget).catch(error => {
          budget.throwIfAborted();
          if (options.workspacePage && error instanceof SocketAckTimeout) {
            timedOut = true;
            return undefined;
          }
          if (isDocumentUnavailable(error, workspaceId, docId)) return undefined;
          throw error;
        });
        processedDocuments++;
        if (typeof snapshot?.missing !== "string" || !snapshot.missing) continue;
        // Preflight the decoded size and never decode an unbounded payload.
        const size = Buffer.byteLength(snapshot.missing, "base64");
        if (size > MAX_DOC_BYTES) {
          coverage.corpusTruncated = true;
          continue;
        }
        if (bytes + size > MAX_CORPUS_BYTES) {
          coverage.corpusTruncated = true;
          if (!options.workspacePage) continue;
          processedDocuments--;
          break pages;
        }
        bytes += size;
        const doc = new Y.Doc();
        const firstEntry = entries.length;
        try {
          try {
            Y.applyUpdate(doc, Buffer.from(snapshot.missing, "base64"));
            if (doc.store.pendingStructs || doc.store.pendingDs ||
              ![...doc.getMap("blocks").values()].some(block => field(block, "sys:flavour") === "affine:page")) continue;
          } catch {
            // An incomplete or invalid snapshot is not an empty searchable page.
            continue;
          }
          for (const entry of extractDocumentText(doc, docId, kinds)) {
            options.signal?.throwIfAborted();
            const remaining = Math.min(MAX_ENTRY_CHARS, MAX_CORPUS_CHARS - chars);
            if (performance.now() >= deadline) {
              // Decoding can exhaust the deadline before the first entry.
              // Never count an unchecked document or move the cursor past it.
              coverage.corpusTruncated = true;
              entries.length = firstEntry;
              processedDocuments--;
              break pages;
            }
            if (remaining <= 0 || entries.length >= MAX_CORPUS_ENTRIES ||
                (options.workspacePage && firstEntry > 0 && remaining < MAX_ENTRY_CHARS && entry.text.trim().length > remaining)) {
              coverage.corpusTruncated = true;
              // Retry the whole document on a fresh page if earlier documents
              // used up its budget. Always advance on a single oversized doc.
              if (options.workspacePage && firstEntry > 0) {
                entries.length = firstEntry;
                processedDocuments--;
                break pages;
              }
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
    }
  } catch (error) {
    options.signal?.throwIfAborted();
    if (!deadlineSignal.aborted || error !== deadlineSignal.reason) throw searchWorkspaceAccessFailure(error) ?? error;
    if (!workspaceVerified) {
      throw new ToolFailure("AFFiNE did not confirm workspace access before the search deadline.", "upstream_unavailable");
    }
    coverage.corpusTruncated = true;
  } finally {
    socket?.disconnect();
  }
  options.signal?.throwIfAborted();
  coverage.skippedDocuments -= coverage.scannedDocuments;
  return { entries, coverage, processedDocuments, timedOut };
}

export function workspaceSearchDeepLink(baseUrl: string, workspaceId: string, docId: string, locator: WorkspaceSearchLocator): string {
  const url = new URL(baseUrl);
  url.pathname = url.pathname.replace(/\/+$/, "") + "/workspace/" + encodeURIComponent(workspaceId) + "/" + encodeURIComponent(docId);
  url.username = "";
  url.password = "";
  url.search = "";
  url.hash = "";
  if (locator.mode) url.searchParams.set("mode", locator.mode);
  if (locator.elementId) url.searchParams.set("elementIds", locator.elementId);
  else if (locator.blockId) url.searchParams.set("blockIds", locator.canvasBlockId ?? locator.blockId);
  return url.toString();
}

export function normalizeWorkspaceSearchText(value: string): string {
  return value.normalize("NFKC").replace(/\s+/gu, " ").trim();
}

export function unicodeLiteralPattern(value: string): RegExp {
  return new RegExp(value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "iu");
}

export function findWorkspaceSearchSnippet(value: string, needle: string): string | undefined {
  const display = normalizeWorkspaceSearchText(value);
  const query = normalizeWorkspaceSearchText(needle);
  if (!query) return;
  // Unicode case-insensitive regex matching uses simple folding (including
  // sigma variants) and returns offsets directly in the display string.
  const match = unicodeLiteralPattern(query).exec(display);
  if (!match) return;
  const start = Math.max(0, match.index - 80);
  const end = Math.min(display.length, Math.max(match.index + match[0].length + 100, start + 220));
  const snippet = display.slice(start, end).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/gu, "");
  return (start > 0 ? "…" : "") + snippet + (end < display.length ? "…" : "");
}
