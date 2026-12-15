import { createHash } from "node:crypto";
import * as Y from "yjs";
import { decodeDocumentSnapshotBase64 } from "./documentSnapshot.js";
import type { GraphQLClient } from "./graphqlClient.js";
import { ToolFailure } from "./util/mcp.js";
import { wholeGraphemeSlice } from "./util/unicode.js";
import { hasDocumentAccess, validSearchId, waitForSearch } from "./workspaceSearch.js";
import {
  connectWorkspaceSocket, joinWorkspace, listWorkspaceLifecycleDocs, loadDoc,
  usesWorkspaceLifecycle, wsUrlFromGraphQLEndpoint, type WorkspaceSocket,
} from "./ws.js";

export const MAX_AUDIT_DOCUMENTS = 20;
const MAX_TOTAL_SNAPSHOT_BYTES = 16 * 1024 * 1024;
const MAX_NATIVE_VALUES = 50_000;
const MAX_NATIVE_DEPTH = 64;
const AUDIT_TIMEOUT_MS = 30_000;

type AuditInput = {
  workspaceId: string;
  docIds?: string[];
  maxDocuments?: number;
  offset?: number;
};

type AuditTarget = {
  docId: string;
  inTrash?: boolean;
};

export type AuditPage = AuditTarget & {
  title: string | null;
  fingerprint: string | null;
  references: Set<string>;
};

type Status = "readable" | "unreadable" | "missing" | "trashed" | "unscanned";
type Inventory = {
  scope: "selected_documents" | "visible_lifecycle_inventory" | "legacy_registered_inventory";
  targets: AuditTarget[];
  nextOffset: number | null;
};
type AuditGraphQL = Pick<GraphQLClient, "request" | "getConnectionAuth">
  & Partial<Pick<GraphQLClient, "baseUrl">>;
type AuditLinkContext = { workspaceId: string; baseUrl: string };

function nativeFields(value: unknown): [string, unknown][] | undefined {
  if (value instanceof Y.Map) return [...value];
  if (value && typeof value === "object" && (Object.getPrototypeOf(value) === Object.prototype
    || Object.getPrototypeOf(value) === null)) return Object.entries(value);
}

function fieldsValue(value: unknown, key: string): unknown {
  if (value instanceof Y.Map) return value.get(key);
  return value && typeof value === "object" && Object.hasOwn(value, key)
    ? (value as Record<string, unknown>)[key] : undefined;
}

function titleValue(value: unknown): string | null {
  const plain = value instanceof Y.Text ? value.toString() : value;
  return typeof plain === "string" ? plain.trim() || null : null;
}

function displayTitle(value: string | null): string | null {
  if (!value || value.length <= 512) return value;
  return wholeGraphemeSlice(value, 0, 511) + "…";
}

function readNativeUpdate(update: Uint8Array): Y.Doc {
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, update);
    if (doc.store.pendingStructs || doc.store.pendingDs) throw new Error("Incomplete document snapshot");
    return doc;
  } catch (error) {
    doc.destroy();
    throw error;
  }
}

function localDocumentLink(raw: unknown, context: AuditLinkContext | undefined): string | undefined {
  if (typeof raw !== "string" || !context) return;
  const value = raw.trim();
  try {
    if (/^LinkedPage:/i.test(value)) return decodeURIComponent(value.slice("LinkedPage:".length));
    if (/^affine:\/\/doc\//i.test(value)) {
      const match = /^\/([^/]+)\/?$/.exec(new URL(value).pathname);
      return match ? decodeURIComponent(match[1]) : undefined;
    }
    const base = new URL(context.baseUrl);
    const target = /^affine:\/\//i.test(value) ? value.replace(/^affine:/i, base.protocol) : value;
    if (!/^(?:https?:\/\/|\/(?!\/))/i.test(target)) return;
    const url = new URL(target, base.origin);
    if (url.origin !== base.origin || url.username || url.password) return;
    const prefix = base.pathname.replace(/\/+$/, "") + "/workspace/";
    if (!url.pathname.startsWith(prefix)) return;
    const path = /^([^/]+)\/([^/]+)\/?$/.exec(url.pathname.slice(prefix.length));
    if (path && decodeURIComponent(path[1]) === context.workspaceId) {
      const pageId = decodeURIComponent(path[2]);
      if (!["all", "collection", "tag", "trash"].includes(pageId)) return pageId;
    }
  } catch {
    // Malformed or nonlocal links are ordinary content, not audit references.
  }
}

function collectReferences(blocks: Y.Map<unknown>, rootId: string, context?: AuditLinkContext): Set<string> {
  const references = new Set<string>();
  let values = 0;
  function add(id: unknown) {
    if (typeof id === "string" && validSearchId(id)) references.add(id);
  }
  function walk(value: unknown, depth = 0, skipDatabaseCells = false): void {
    if (++values > MAX_NATIVE_VALUES || depth > MAX_NATIVE_DEPTH) throw new Error("Document audit read limit");
    const visit = (child: unknown) => walk(child, depth + 1);
    if (value instanceof Y.Text) {
      value.toDelta().forEach(visit);
    } else if (value instanceof Y.Array || Array.isArray(value)) {
      (value instanceof Y.Array ? value.toArray() : value).forEach(visit);
    } else {
      const entries = nativeFields(value);
      if (!entries) return;
      const reference = fieldsValue(value, "reference");
      if (fieldsValue(reference, "type") === "LinkedPage") add(fieldsValue(reference, "pageId"));
      const attributes = fieldsValue(value, "attributes");
      add(localDocumentLink(fieldsValue(attributes, "link"), context));
      for (const [key, child] of entries) {
        if (skipDatabaseCells && key === "prop:cells") continue;
        visit(child);
      }
    }
  }
  function walkDatabaseCells(block: Y.Map<unknown>, rowIds: string[]): void {
    const stored = block.get("prop:columns");
    const columns = stored instanceof Y.Array ? stored.toArray() : stored;
    if (!Array.isArray(columns)) return;
    const types = new Map<string, unknown>();
    for (const column of columns) {
      const id = fieldsValue(column, "id");
      if (typeof id === "string") types.set(id, fieldsValue(column, "type"));
    }
    // Deleted rows and columns can leave cell records behind. Visit only
    // populated cells of current rows instead of building a dense grid.
    const cells = block.get("prop:cells");
    for (const rowId of new Set(rowIds)) {
      if (!(blocks.get(rowId) instanceof Y.Map)) continue;
      const row = nativeFields(fieldsValue(cells, rowId));
      if (!row) continue;
      if (++values > MAX_NATIVE_VALUES) throw new Error("Document audit read limit");
      for (const [id, cell] of row) {
        if (!types.has(id)) {
          if (++values > MAX_NATIVE_VALUES) throw new Error("Document audit read limit");
          continue;
        }
        if (types.get(id) === "link") add(localDocumentLink(fieldsValue(cell, "value"), context));
        walk(cell, 3);
      }
    }
  }
  const pending = [rootId];
  const seen = new Set<string>();
  while (pending.length) {
    const id = pending.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    const block = blocks.get(id);
    if (!(block instanceof Y.Map)) continue;
    const flavour = block.get("sys:flavour");
    if (flavour === "affine:embed-linked-doc" || flavour === "affine:embed-synced-doc") {
      add(block.get("prop:pageId"));
    }
    if (flavour === "affine:bookmark") add(localDocumentLink(block.get("prop:url"), context));
    walk(block, 0, flavour === "affine:database");
    const children = block.get("sys:children");
    const childIds = children instanceof Y.Array ? children.toArray() : children;
    if (Array.isArray(childIds)) {
      const ids = childIds.flat(1).filter((child): child is string => typeof child === "string");
      if (flavour === "affine:database") walkDatabaseCells(block, ids);
      for (const child of ids) pending.push(child);
    }
  }
  return references;
}

/** Conservative native page-body fingerprint. Ignore per-copy block IDs and page title. */
function fingerprintBody(blocks: Y.Map<unknown>, rootId: string): string | null {
  const seen = new Set<string>();
  let values = 0;
  let substantive = false;
  const hash = createHash("sha256");
  const emit = (value: string) => hash.update(value);
  function check(depth: number) {
    if (++values > MAX_NATIVE_VALUES || depth > MAX_NATIVE_DEPTH) throw new Error("Document audit fingerprint limit");
  }
  function valueOf(value: unknown, depth: number): void {
    check(depth);
    if (value === null || typeof value === "string" || typeof value === "boolean"
      || (typeof value === "number" && Number.isFinite(value))) {
      emit(JSON.stringify(value));
    } else if (value === undefined) {
      emit("undefined");
    } else if (value instanceof Y.Text) {
      emit("text:");
      valueOf(value.getAttributes(), depth + 1);
      valueOf(value.toDelta(), depth + 1);
    } else if (value instanceof Y.Array || Array.isArray(value)) {
      emit("[");
      for (const child of value instanceof Y.Array ? value.toArray() : value) {
        valueOf(child, depth + 1);
        emit(",");
      }
      emit("]");
    } else {
      const entries = nativeFields(value);
      if (!entries) throw new Error("Unsupported native content");
      emit("{");
      for (const [key, child] of entries.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
        emit(JSON.stringify(key) + ":");
        valueOf(child, depth + 1);
        emit(",");
      }
      emit("}");
    }
  }
  function blockOf(id: string, depth: number): void {
    check(depth);
    if (seen.has(id)) throw new Error("Non-tree page body");
    seen.add(id);
    const block = blocks.get(id);
    if (!(block instanceof Y.Map)) throw new Error("Missing page block");
    const flavour = block.get("sys:flavour");
    if (typeof flavour !== "string") throw new Error("Missing block type");
    const props = [...block].filter(([key]) => key.startsWith("prop:") && (id !== rootId || key !== "prop:title"));
    if (flavour !== "affine:page" && flavour !== "affine:note" && flavour !== "affine:surface"
      && (flavour !== "affine:paragraph" || Boolean(titleValue(block.get("prop:text"))))) substantive = true;
    if (flavour === "affine:surface") {
      const elements = block.get("prop:elements");
      const wrapped = fieldsValue(elements, "type") === "$blocksuite:internal:native$";
      const collection = wrapped ? fieldsValue(elements, "value") : elements;
      if (nativeFields(collection)?.some(([, element]) => typeof fieldsValue(element, "type") === "string")) {
        substantive = true;
      }
    }
    emit("(" + JSON.stringify(flavour));
    valueOf(Object.fromEntries(props), depth + 1);
    const children = block.get("sys:children");
    const list = children instanceof Y.Array ? children.toArray() : children ?? [];
    if (!Array.isArray(list) || list.some(child => typeof child !== "string")) throw new Error("Unsupported child order");
    for (const child of list) blockOf(child as string, depth + 1);
    emit(")");
  }
  try {
    blockOf(rootId, 0);
    if (!substantive || seen.size !== blocks.size) return null;
    return hash.digest("hex");
  } catch {
    return null;
  }
}

export function inspectAuditPage(update: Uint8Array, target: AuditTarget, context?: AuditLinkContext): AuditPage {
  const doc = readNativeUpdate(update);
  try {
    const blocks = doc.getMap("blocks");
    const roots = [...blocks].filter(([, block]) => fieldsValue(block, "sys:flavour") === "affine:page");
    if (roots.length !== 1) throw new Error("Expected one rooted AFFiNE page");
    const [rootId, root] = roots[0];
    return {
      ...target,
      title: titleValue(fieldsValue(root, "prop:title")),
      fingerprint: fingerprintBody(blocks, rootId),
      references: collectReferences(blocks, rootId, context),
    };
  } finally {
    doc.destroy();
  }
}

async function readInventory(socket: WorkspaceSocket, input: AuditInput): Promise<Inventory> {
  if (input.docIds) {
    return {
      scope: "selected_documents", targets: input.docIds.map(docId => ({ docId })), nextOffset: null,
    };
  }
  const offset = input.offset ?? 0;
  const max = input.maxDocuments ?? MAX_AUDIT_DOCUMENTS;
  const lifecycle = usesWorkspaceLifecycle(socket);
  let targets: AuditTarget[];
  if (lifecycle) {
    const visible = await listWorkspaceLifecycleDocs(socket, input.workspaceId);
    targets = visible.map(row => ({ docId: row.docId, inTrash: row.lifecycle === "trashed" }));
  } else {
    const snapshot = await loadDoc(socket, input.workspaceId, input.workspaceId);
    if (!snapshot.missing) throw new Error("Workspace inventory unavailable");
    const doc = readNativeUpdate(decodeDocumentSnapshotBase64(snapshot.missing));
    try {
      const pages = doc.getMap("meta").get("pages");
      if (!(pages instanceof Y.Array)) throw new Error("Workspace inventory unavailable");
      targets = pages.toArray().map((page: unknown) => {
        if (!(page instanceof Y.Map)) throw new Error("Workspace inventory unavailable");
        const docId = page.get("id");
        const trashDate = page.get("trashDate");
        const inTrash = page.get("inTrash") === true || page.get("trash") === true
          || (typeof trashDate === "number" && trashDate > 0);
        return { docId, inTrash };
      });
    } finally {
      doc.destroy();
    }
  }
  const ids = new Set<string>();
  targets = targets.filter(({ docId }) => {
    if (typeof docId !== "string" || !validSearchId(docId) || docId === input.workspaceId || ids.has(docId)) return false;
    ids.add(docId);
    return true;
  }).sort((a, b) => a.docId < b.docId ? -1 : a.docId > b.docId ? 1 : 0);
  return {
    scope: lifecycle ? "visible_lifecycle_inventory" : "legacy_registered_inventory",
    targets: targets.slice(offset, offset + max),
    nextOffset: offset + max < targets.length ? offset + max : null,
  };
}

function groupPages(pages: AuditPage[], key: (page: AuditPage) => string | null) {
  const groups = new Map<string, string[]>();
  for (const page of pages) {
    const match = key(page);
    if (!match) continue;
    const group = groups.get(match) ?? [];
    group.push(page.docId);
    groups.set(match, group);
  }
  return [...groups].filter(([, ids]) => ids.length > 1);
}

export function summarizeWorkspaceAudit(
  pages: AuditPage[],
  statuses: ReadonlyMap<string, Status>,
  scope: Inventory["scope"],
  nextOffset: number | null,
  requestedDocuments: number,
  truncated: boolean,
) {
  const documents = pages.map(({ docId, title, inTrash }) => ({
    docId, title: displayTitle(title), inTrash: inTrash ?? null,
  }));
  const duplicateTitles = groupPages(pages, page => page.title?.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim() ?? null)
    .map(([normalizedTitle, docIds]) => ({ normalizedTitle: displayTitle(normalizedTitle)!, docIds }));
  const duplicateContent = groupPages(pages, page => page.fingerprint)
    .map(([sha256, docIds]) => ({ sha256, docIds }));
  const incoming = new Map(pages.map(page => [page.docId, [] as string[]]));
  const referenceIssues = [];
  for (const page of pages) {
    const broken: string[] = [];
    const trashed: string[] = [];
    let unreadable = 0;
    let outsideScope = 0;
    let unscanned = 0;
    for (const target of page.references) {
      if (target === page.docId) continue;
      switch (statuses.get(target)) {
        case "readable": incoming.get(target)?.push(page.docId); break;
        case "missing": broken.push(target); break;
        case "trashed": trashed.push(target); break;
        case "unreadable": unreadable++; break;
        case "unscanned": unscanned++; break;
        default: outsideScope++; break;
      }
    }
    if (broken.length || trashed.length || unreadable || outsideScope || unscanned) {
      referenceIssues.push({
        sourceDocId: page.docId, brokenTargetDocIds: broken, trashedTargetDocIds: trashed,
        unreadableTargets: unreadable, outsideScopeTargets: outsideScope,
        ...(unscanned ? { unscannedTargets: unscanned } : {}),
      });
    }
  }
  const incomingBacklinks = [...incoming].map(([docId, sourceDocIds]) => ({ docId, sourceDocIds }));
  const orphanCandidates = pages
    .filter(page => !incoming.get(page.docId)?.length && !page.inTrash)
    .map(({ docId }) => ({ docId, reason: "no_incoming_links_from_audited_documents" }));

  const warnings = ["Hidden, unreadable, and unscanned documents may still link to these pages. Treat orphan candidates as review items."];
  if (scope === "legacy_registered_inventory") warnings.push("Legacy inventory only includes documents recorded in workspace metadata.");
  if (nextOffset !== null || truncated || documents.length < requestedDocuments) warnings.push("The audit covered part of the requested or visible scope. Review remaining pages separately.");
  const cleanupPlan: string[] = [];
  if (duplicateTitles.length || duplicateContent.length) cleanupPlan.push("Compare duplicate candidates and check incoming links before choosing which document to keep.");
  if (referenceIssues.length) cleanupPlan.push("Open the affected source pages and confirm the target. Repair or remove a link only after confirming its intended destination.");
  if (orphanCandidates.length) cleanupPlan.push("Verify organization and links from other pages before linking or moving an orphan candidate.");
  if (nextOffset !== null) cleanupPlan.push("Continue the inventory at nextOffset. Repeat with explicit document IDs to compare documents from different pages.");

  return {
    coverage: { scope, requestedDocuments, scannedDocuments: documents.length, skippedDocuments: requestedDocuments - documents.length, nextOffset, truncated, backlinkScope: "audited_documents" },
    documents, duplicateTitles, duplicateContent, incomingBacklinks, referenceIssues, orphanCandidates, cleanupPlan, warnings,
  };
}

export async function auditWorkspace(gql: AuditGraphQL, input: AuditInput, callerSignal?: AbortSignal) {
  const { workspaceId, docIds, maxDocuments, offset } = input;
  if (!validSearchId(workspaceId) || (docIds && (!docIds.length || docIds.length > MAX_AUDIT_DOCUMENTS
    || new Set(docIds).size !== docIds.length || docIds.some(docId => !validSearchId(docId) || docId === workspaceId)
    || maxDocuments !== undefined || offset !== undefined))
    || (maxDocuments !== undefined && (!Number.isInteger(maxDocuments) || maxDocuments < 1 || maxDocuments > MAX_AUDIT_DOCUMENTS))
    || (offset !== undefined && (!Number.isSafeInteger(offset) || offset < 0 || offset > 1_000_000))) {
    throw new ToolFailure("Use distinct page IDs or a bounded inventory page in the selected workspace.", "invalid_arguments");
  }
  const deadline = AbortSignal.timeout(AUDIT_TIMEOUT_MS);
  const requestSignal = callerSignal ? AbortSignal.any([deadline, callerSignal]) : deadline;
  callerSignal?.throwIfAborted();
  const scoped = await gql.request<{ workspace?: { id?: string } }>(
    "query WorkspaceAuditScope($workspaceId: String!) { workspace(id: $workspaceId) { id } }", { workspaceId }, requestSignal,
  );
  if (scoped?.workspace?.id !== workspaceId) throw new ToolFailure("The requested workspace is unavailable.", "access_denied");
  deadline.throwIfAborted();
  callerSignal?.throwIfAborted();
  const { endpoint, cookie, bearer } = await waitForSearch(gql.getConnectionAuth(), requestSignal);
  const baseUrl = gql.baseUrl ?? new URL(endpoint).origin;
  requestSignal.throwIfAborted();
  const connecting = connectWorkspaceSocket(wsUrlFromGraphQLEndpoint(endpoint), cookie, bearer).then(socket => {
    if (requestSignal.aborted) socket.disconnect();
    return socket;
  });
  const socket = await waitForSearch(connecting, requestSignal);
  const stop = () => { socket.disconnect(); };
  deadline.addEventListener("abort", stop, { once: true });
  callerSignal?.addEventListener("abort", stop, { once: true });
  try {
    deadline.throwIfAborted();
    callerSignal?.throwIfAborted();
    await waitForSearch(joinWorkspace(socket, workspaceId), requestSignal);
    const inventory = await waitForSearch(readInventory(socket, input), requestSignal).catch(() => {
      requestSignal.throwIfAborted();
      throw new ToolFailure("Could not read a bounded workspace inventory. Retry with explicit docIds.", "workspace_audit_inventory_unavailable");
    });
    const statuses = new Map<string, Status>(inventory.targets.map(target => [target.docId, "unreadable"]));
    const pages: AuditPage[] = [];
    let bytes = 0;
    let truncated = false;
    let targetIndex = 0;
    for (; targetIndex < inventory.targets.length; targetIndex++) {
      const target = inventory.targets[targetIndex];
      callerSignal?.throwIfAborted();
      if (deadline.aborted || bytes >= MAX_TOTAL_SNAPSHOT_BYTES) {
        truncated = true;
        break;
      }
      const allowed = await hasDocumentAccess(gql, workspaceId, target.docId, requestSignal).catch(error => {
        callerSignal?.throwIfAborted();
        if (!deadline.aborted) throw error;
        return false;
      });
      callerSignal?.throwIfAborted();
      if (deadline.aborted) {
        truncated = true;
        break;
      }
      if (!allowed) continue;
      try {
        if (target.inTrash === true) {
          statuses.set(target.docId, "trashed");
          continue;
        }
        const snapshot = await waitForSearch(loadDoc(socket, workspaceId, target.docId), requestSignal);
        if (snapshot.notFound === true) {
          statuses.set(target.docId, "missing");
          continue;
        }
        if (!snapshot.missing) continue;
        const update = decodeDocumentSnapshotBase64(snapshot.missing);
        // An item that cannot fit on an otherwise empty batch is unreadable;
        // advancing past it prevents a cursor from returning the same item forever.
        if (update.length > MAX_TOTAL_SNAPSHOT_BYTES) continue;
        if (bytes + update.length > MAX_TOTAL_SNAPSHOT_BYTES) {
          truncated = true;
          break;
        }
        bytes += update.length;
        pages.push(inspectAuditPage(update, target, { workspaceId, baseUrl }));
        statuses.set(target.docId, "readable");
      } catch {
        callerSignal?.throwIfAborted();
        if (deadline.aborted) {
          truncated = true;
          break;
        }
      }
    }
    if (truncated) {
      for (const target of inventory.targets.slice(targetIndex)) statuses.set(target.docId, "unscanned");
    }
    const nextOffset = truncated && inventory.scope !== "selected_documents"
      ? (offset ?? 0) + targetIndex
      : inventory.nextOffset;
    return {
      workspaceId,
      ...summarizeWorkspaceAudit(pages, statuses, inventory.scope, nextOffset, inventory.targets.length, truncated),
    };
  } finally {
    deadline.removeEventListener("abort", stop);
    callerSignal?.removeEventListener("abort", stop);
    stop();
  }
}
