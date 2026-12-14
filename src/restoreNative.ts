import * as Y from "yjs";
import { isDeepStrictEqual } from "node:util";
import { createLifecycleDocument } from "./lifecycle.js";
import { hasUnsafeMarkdownLinkScheme } from "./markdown/safety.js";
import { blobSourceIdToUrl, normalizeBlockUrl } from "./urlSafety.js";
import { ensureDocumentCreator, readDocumentCreator } from "./util/docCreator.js";
import { captureDocUpdate } from "./util/docUpdate.js";
import { documentRevision, isDocumentRegistered } from "./util/documentRevision.js";
import { ToolFailure } from "./util/mcp.js";
import { secureAffineId } from "./util/random.js";
import {
  assertLifecycleWritable, assertSyncWritable, listWorkspaceLifecycleDocs, loadDoc,
  pushDocUpdate, usesWorkspaceLifecycle, type WorkspaceSocket,
} from "./ws.js";

export type NativeBackupSource = { sourceDocId: string; title: string; update: Uint8Array };
export type NativeBackupRestoreDocument = NativeBackupSource & { docId: string };
export type NativeBackupRestorePlan = {
  documents: NativeBackupRestoreDocument[]; warnings: string[]; needsDestinationRouting?: true;
};
export type NativeBackupRestoreOutcome = {
  sourceDocId: string; docId: string; status: "restored" | "unconfirmed" | "not_attempted";
  revision?: string; error?: string;
};

const SAFE_BLOCKS = new Set([
  "affine:page", "affine:surface", "affine:note", "affine:paragraph", "affine:list",
  "affine:code", "affine:divider", "affine:callout", "affine:latex", "affine:table",
  "affine:bookmark", "affine:image", "affine:attachment", "affine:database",
  "affine:frame", "affine:edgeless-text", "affine:surface-ref", "affine:embed-linked-doc",
  "affine:embed-synced-doc", "affine:embed-youtube", "affine:embed-github",
  "affine:embed-figma", "affine:embed-loom",
]);
const PROVIDER_BLOCKS = new Map<string, Parameters<typeof normalizeBlockUrl>[1]>([
  ["affine:embed-youtube", "embed_youtube"], ["affine:embed-github", "embed_github"],
  ["affine:embed-figma", "embed_figma"], ["affine:embed-loom", "embed_loom"],
]);
const URL_FIELDS = new Set(["url", "href", "link", "src", "prop:url", "prop:iframeUrl", "iframeUrl"]);
const INLINE_LINK = Symbol("inline rich-text link");
const RICH_TEXT_ATTRIBUTES = Symbol("rich-text attributes");
const ROOT_BLOCK = Symbol("page block");
const SURFACE_WRAPPER = Symbol("surface element store");
const SURFACE_ELEMENTS = Symbol("surface elements");
const SURFACE_ELEMENT = Symbol("surface element");
const OMITTED_COMMENTS = "Comment anchors were removed because workspace backup does not restore comments.";
const MAX_DOCUMENTS = 200;
const MAX_UPDATE_BYTES = 10 * 1024 * 1024;
const MAX_CLONE_NODES = 250_000;
const MAX_CLONE_DEPTH = 80;

type RenameReferences = {
  docIds: ReadonlyMap<string, string>;
  sourceWorkspaceId?: string;
  sourceBaseUrl?: URL;
  destinationWorkspaceId?: string;
  destinationBaseUrl?: URL;
  needsDestinationRouting?: true;
  blobIds: ReadonlyMap<string, string>;
  warnings: Set<string>;
};

function invalid(message: string): never {
  throw new ToolFailure(message, "backup_native_invalid");
}

function decodeUpdate(bytes: Uint8Array): Y.Doc {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0 || bytes.length > MAX_UPDATE_BYTES) {
    invalid("Native backup document exceeds the 10 MiB snapshot limit or has no content.");
  }
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, bytes);
    if (doc.store.pendingStructs || doc.store.pendingDs) invalid("Native backup contains an incomplete Yjs snapshot.");
    return doc;
  } catch (error) {
    doc.destroy();
    if (error instanceof ToolFailure) throw error;
    return invalid("Native backup contains an invalid Yjs update.");
  }
}

function valueAt(value: unknown, key: string): unknown {
  if (value instanceof Y.Map) return value.get(key);
  return value && typeof value === "object" && Object.hasOwn(value, key)
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

function sequence(value: unknown): unknown[] {
  return value instanceof Y.Array ? value.toArray() : Array.isArray(value) ? value : [];
}

function decodeIdentifier(value: string): string {
  try { return decodeURIComponent(value); } catch { return invalid("Native backup contains an invalid link identifier."); }
}

function remapDocId(id: unknown, context: RenameReferences): string {
  if (typeof id !== "string" || !id || !context.docIds.has(id)) {
    throw new ToolFailure(
      "Native backup contains a link to a document outside the selected bundle. Include its target before restoring.",
      "backup_native_external_document",
    );
  }
  return context.docIds.get(id)!;
}

function remapBlobId(id: unknown, context: RenameReferences): string {
  if (typeof id !== "string" || !id || id !== id.trim()) invalid("Native backup contains an invalid blob reference.");
  const mapped = context.blobIds.get(id) ?? id;
  // Ensure a key remains a key when accepted by AFFiNE's URL normalizer.
  if (decodeIdentifier(blobSourceIdToUrl(mapped).slice("affine://blob/".length)) !== mapped) {
    invalid("Native backup contains an invalid blob reference.");
  }
  return mapped;
}

function restoreBaseUrl(value: string | undefined): URL | undefined {
  if (value === undefined) return undefined;
  const normalized = normalizeBlockUrl(value, "bookmark");
  if (!/^https?:\/\//i.test(normalized)) invalid("Backup routing requires an HTTP or HTTPS AFFiNE base URL.");
  const url = new URL(normalized);
  if (url.search || url.hash) invalid("Backup routing base URLs must not contain query parameters or fragments.");
  return url;
}

function destinationPageUrl(id: string, original: string, context: RenameReferences, source?: URL): string {
  const targetId = remapDocId(id, context);
  if (!context.destinationBaseUrl || !context.destinationWorkspaceId) {
    context.needsDestinationRouting = true;
    return original;
  }
  const target = new URL(context.destinationBaseUrl.href);
  const prefix = target.pathname.replace(/\/+$/, "");
  target.pathname = `${prefix}/workspace/${encodeURIComponent(context.destinationWorkspaceId)}/${encodeURIComponent(targetId)}`;
  target.search = source?.search ?? "";
  target.hash = source?.hash ?? "";
  if (target.searchParams.has("commentId")) {
    target.searchParams.delete("commentId");
    context.warnings.add(OMITTED_COMMENTS);
  }
  return target.href;
}

function remapWorkspaceUrl(parsed: URL, original: string, context: RenameReferences): string | undefined {
  const base = context.sourceBaseUrl;
  if (!base) {
    const match = /^\/workspace\/([^/]+)\/[^/]+\/?$/.exec(parsed.pathname);
    if (match && decodeIdentifier(match[1]) === context.sourceWorkspaceId) {
      context.warnings.add("Some workspace-shaped links were preserved because the backup did not record an AFFiNE source origin.");
    }
    return undefined;
  }
  if (parsed.origin !== base.origin) return undefined;
  const prefix = base.pathname.replace(/\/+$/, "");
  if (!parsed.pathname.startsWith(`${prefix}/workspace/`)) return undefined;
  const match = /^\/workspace\/([^/]+)\/([^/]+)\/?$/.exec(parsed.pathname.slice(prefix.length));
  if (!match || decodeIdentifier(match[1]) !== context.sourceWorkspaceId) return undefined;
  const pageId = decodeIdentifier(match[2]);
  if (["all", "collection", "tag", "trash"].includes(pageId)) return undefined;
  return destinationPageUrl(pageId, original, context, parsed);
}

function remapUrl(
  raw: string, context: RenameReferences, provider?: Parameters<typeof normalizeBlockUrl>[1], inlineLink = false,
): string {
  const value = raw.trim();
  if (!value) return "";
  if (/^LinkedPage:/i.test(value)) {
    return destinationPageUrl(decodeIdentifier(value.slice("LinkedPage:".length)), value, context);
  }
  if (inlineLink && !/^(?:[a-z][a-z0-9+.-]*:|[/\\]{2})/i.test(value)) {
    const decoded = decodeIdentifier(value);
    if (/^(?:[a-z][a-z0-9+.-]*:|[/\\]{2})/i.test(decoded) ||
        /[\\\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(decoded) ||
        hasUnsafeMarkdownLinkScheme(value) || hasUnsafeMarkdownLinkScheme(decoded)) {
      invalid("Native backup contains an unsafe relative inline link.");
    }
    return value.startsWith("/") && context.sourceBaseUrl
      ? remapWorkspaceUrl(new URL(value, context.sourceBaseUrl.origin), value, context) ?? value
      : value;
  }
  if (!provider && context.sourceBaseUrl && /^affine:\/\/(?!blob\/|doc\/)/i.test(value)) {
    const webVersion = value.replace(/^affine:/i, context.sourceBaseUrl.protocol);
    const canonicalWeb = normalizeBlockUrl(webVersion, "bookmark");
    const remapped = remapWorkspaceUrl(new URL(canonicalWeb), value, context);
    if (remapped !== undefined) return remapped;
  }
  const canonical = normalizeBlockUrl(value, provider ?? "bookmark");
  if (canonical.startsWith("affine://doc/")) {
    return destinationPageUrl(decodeIdentifier(canonical.slice("affine://doc/".length)), canonical, context);
  }
  if (canonical.startsWith("affine://blob/")) {
    return blobSourceIdToUrl(remapBlobId(decodeIdentifier(canonical.slice("affine://blob/".length)), context));
  }
  if (!provider && /^https?:/i.test(canonical)) {
    return remapWorkspaceUrl(new URL(canonical), canonical, context) ?? canonical;
  }
  return canonical;
}

function validateBlockGraph(blocks: Y.Map<unknown>): void {
  const childrenById = new Map<string, string[]>();
  let roots = 0;
  for (const [id, block] of blocks) {
    const flavour = valueAt(block, "sys:flavour");
    if (!(block instanceof Y.Map) || valueAt(block, "sys:id") !== id || typeof flavour !== "string" || !SAFE_BLOCKS.has(flavour)) {
      invalid("Native backup contains an unsupported or inconsistent AFFiNE block.");
    }
    if (flavour === "affine:page") roots++;
    const rawChildren = valueAt(block, "sys:children");
    if (!(rawChildren instanceof Y.Array)) invalid("Native backup contains invalid child block references.");
    const children = rawChildren.toArray().flat();
    if (children.some(child => typeof child !== "string" || !blocks.has(child))) {
      invalid("Native backup contains missing child blocks.");
    }
    childrenById.set(id, children as string[]);
  }
  if (roots !== 1) invalid("Native backup must contain one AFFiNE page root.");
  const visited = new Set<string>();
  const visiting = new Set<string>();
  function visit(id: string, depth: number) {
    if (visiting.has(id) || depth > MAX_CLONE_DEPTH) invalid("Native backup contains cyclic or deeply nested child blocks.");
    if (visited.has(id)) return;
    visiting.add(id);
    for (const child of childrenById.get(id) ?? []) visit(child, depth + 1);
    visiting.delete(id);
    visited.add(id);
  }
  for (const id of childrenById.keys()) visit(id, 0);
}

function cloneSnapshot(update: Uint8Array, context: RenameReferences): { update: Uint8Array; title?: string } {
  const source = decodeUpdate(update);
  const target = new Y.Doc();
  let nodes = 0;

  function clone(value: unknown, depth = 0, field?: string | symbol): unknown {
    if (++nodes > MAX_CLONE_NODES || depth > MAX_CLONE_DEPTH) {
      invalid("Native backup contains too many or deeply nested values.");
    }
    if (typeof value === "string") {
      if (field === INLINE_LINK || (typeof field === "string" && URL_FIELDS.has(field))) {
        return remapUrl(value, context, undefined, field === INLINE_LINK);
      }
      return value;
    }
    if (value == null || typeof value === "boolean" || typeof value === "number") return value;
    if (value instanceof Y.Text) {
      const text = new Y.Text();
      const delta = value.toDelta().map((entry: { insert: unknown; attributes?: Record<string, unknown> }) => {
        const attributes = entry.attributes ? clone(entry.attributes, depth + 1, RICH_TEXT_ATTRIBUTES) as Record<string, unknown> : undefined;
        return { insert: typeof entry.insert === "string" ? entry.insert : clone(entry.insert, depth + 1), ...(attributes ? { attributes } : {}) };
      });
      text.applyDelta(delta);
      return text;
    }
    if (value instanceof Y.Array) {
      const array = new Y.Array();
      array.push(value.toArray().map(entry => clone(entry, depth + 1)));
      return array;
    }
    if (Array.isArray(value)) return value.map(entry => clone(entry, depth + 1, field));
    if (value instanceof Uint8Array) return new Uint8Array(value);
    if (value instanceof Y.Map || (typeof value === "object" &&
        (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null))) {
      const flavour = valueAt(value, "sys:flavour");
      const nativePageRef = flavour === "affine:embed-linked-doc" || flavour === "affine:embed-synced-doc";
      const inlinePageRef = valueAt(value, "type") === "LinkedPage";
      const provider = typeof flavour === "string"
        ? PROVIDER_BLOCKS.get(flavour) : undefined;
      const entries = value instanceof Y.Map ? [...value.entries()] : Object.entries(value);
      const cloned: Array<[string, unknown]> = [];
      for (const [key, entry] of entries) {
        if ((field === ROOT_BLOCK && key === "prop:comments") ||
            (field === SURFACE_ELEMENT && key === "comments") ||
            (field === RICH_TEXT_ATTRIBUTES && key.startsWith("comment-"))) {
          context.warnings.add(OMITTED_COMMENTS);
          continue;
        }
        if (key === "__proto__" || key === "constructor" || key === "prototype") {
          invalid("Native backup contains an unsupported object key.");
        }
        if ((nativePageRef && key === "prop:pageId") || (inlinePageRef && key === "pageId")) {
          cloned.push([key, remapDocId(entry, context)]);
          continue;
        }
        if ((flavour === "affine:image" || flavour === "affine:attachment") && key === "prop:sourceId" && entry) {
          cloned.push([key, remapBlobId(entry, context)]);
          continue;
        }
        if (provider && key === "prop:url" && typeof entry === "string") {
          cloned.push([key, remapUrl(entry, context, provider)]);
          continue;
        }
        let nextField: string | symbol = key;
        if (field === RICH_TEXT_ATTRIBUTES && key === "link") nextField = INLINE_LINK;
        else if (field === ROOT_BLOCK && flavour === "affine:surface" && key === "prop:elements") nextField = SURFACE_WRAPPER;
        else if (field === SURFACE_WRAPPER && key === "value") nextField = SURFACE_ELEMENTS;
        else if (field === SURFACE_ELEMENTS) nextField = SURFACE_ELEMENT;
        else if (key === "attributes" && typeof valueAt(value, "insert") === "string") nextField = RICH_TEXT_ATTRIBUTES;
        const result = clone(entry, depth + 1, nextField);
        cloned.push([
          key,
          field === ROOT_BLOCK && flavour === "affine:database" && key === "prop:cells"
            ? remapDatabaseCells(valueAt(value, "prop:columns"), result, context)
            : result,
        ]);
      }
      if ((nativePageRef && !valueAt(value, "prop:pageId")) || (inlinePageRef && !valueAt(value, "pageId"))) {
        invalid("Native backup contains a linked document without a target.");
      }
      return value instanceof Y.Map ? new Y.Map(cloned) : Object.fromEntries(cloned);
    }
    return invalid("Native backup contains an unsupported Yjs value.");
  }

  try {
    // Other root shared types can be workspace settings, embedded subdocuments,
    // or plugin state. None are implicitly transferred by a page restore.
    if (source.share.size !== 1 || !source.share.has("blocks")) {
      invalid("Native backup must contain only the AFFiNE page block store.");
    }
    const blocks = source.getMap("blocks");
    validateBlockGraph(blocks);
    const targetBlocks = target.getMap("blocks");
    target.transact(() => {
      for (const [id, block] of blocks) targetBlocks.set(id, clone(block, 0, ROOT_BLOCK));
    });
    const page = [...blocks.values()].find(block => valueAt(block, "sys:flavour") === "affine:page");
    const rawTitle = valueAt(page, "prop:title");
    const title = rawTitle instanceof Y.Text ? rawTitle.toString() : typeof rawTitle === "string" ? rawTitle : undefined;
    return { update: Y.encodeStateAsUpdate(target), title };
  } finally {
    source.destroy();
    target.destroy();
  }
}

function replaceKey(record: unknown, key: string, value: unknown): void {
  if (record instanceof Y.Map) record.set(key, value);
  else if (record && typeof record === "object") Object.defineProperty(record, key, {
    value, enumerable: true, configurable: true, writable: true,
  });
}

function remapDatabaseCells(columns: unknown, cells: unknown, context: RenameReferences): unknown {
  // Detached Yjs maps cannot be inspected until integrated into a document.
  const relevantColumns = sequence(columns).filter(column => ["attachment", "link"].includes(String(valueAt(column, "type"))));
  if (!relevantColumns.length) return cells;
  const staging = new Y.Doc();
  try {
    const wrapper = staging.getMap("cells");
    wrapper.set("value", cells);
    const entries = cells instanceof Y.Map ? [...cells.values()] : Object.values(cells ?? {});
    for (const row of entries) {
      for (const column of relevantColumns) {
        const columnId = valueAt(column, "id");
        if (typeof columnId !== "string") invalid("Native backup has an invalid link or attachment column.");
        const cell = valueAt(row, columnId);
        const files = valueAt(cell, "value");
        if (files == null) continue;
        if (valueAt(column, "type") === "link") {
          if (typeof files !== "string") invalid("Native backup has an invalid link value.");
          replaceKey(cell, "value", remapUrl(files, context));
          continue;
        }
        if (files instanceof Y.Array || Array.isArray(files)) {
          for (const attachment of sequence(files)) {
            replaceKey(attachment, "sourceId", remapBlobId(valueAt(attachment, "sourceId"), context));
          }
          continue;
        }
        if (typeof files !== "object") invalid("Native backup has an invalid attachment cell.");
        const entries = files instanceof Y.Map ? [...files.entries()] : Object.entries(files);
        const updated = new Map<string, unknown>();
        for (const [key, entry] of entries) {
          if (valueAt(entry, "id") !== key) invalid("Native backup attachment keys do not match their references.");
          const mapped = remapBlobId(key, context);
          if (updated.has(mapped)) invalid("Native restore would merge duplicate attachment entries in a cell.");
          if (entry instanceof Y.Map) {
            const attachment = entry.clone();
            attachment.set("id", mapped);
            updated.set(mapped, attachment);
          } else {
            updated.set(mapped, { ...entry, id: mapped });
          }
        }
        replaceKey(cell, "value", files instanceof Y.Map ? new Y.Map(updated) : Object.fromEntries(updated));
      }
    }
    // Clone the integrated map to give it a new parent when assembling the page.
    return cells instanceof Y.Map ? cells.clone() : cells;
  } finally {
    staging.destroy();
  }
}

export function planNativeBackupRestore(
  docs: ReadonlyArray<NativeBackupSource>,
  options: {
    sourceWorkspaceId?: string; sourceBaseUrl?: string;
    destinationWorkspaceId?: string; destinationBaseUrl?: string;
    blobIdMap?: ReadonlyMap<string, string>;
  } = {},
): NativeBackupRestorePlan {
  if (docs.length < 1 || docs.length > MAX_DOCUMENTS) invalid("Restore between 1 and 200 native documents.");
  const docIds = new Map<string, string>();
  const reserved = new Set(docs.map(doc => doc.sourceDocId));
  for (const { sourceDocId, title } of docs) {
    if (typeof sourceDocId !== "string" || !sourceDocId || docIds.has(sourceDocId) ||
      typeof title !== "string" || title.length > 10_000) invalid("Native backup contains invalid document metadata.");
    let docId: string;
    do { docId = secureAffineId(); } while (reserved.has(docId));
    reserved.add(docId);
    docIds.set(sourceDocId, docId);
  }
  const warnings = new Set<string>();
  const context: RenameReferences = {
    docIds, sourceWorkspaceId: options.sourceWorkspaceId, sourceBaseUrl: restoreBaseUrl(options.sourceBaseUrl),
    destinationWorkspaceId: options.destinationWorkspaceId, destinationBaseUrl: restoreBaseUrl(options.destinationBaseUrl),
    blobIds: options.blobIdMap ?? new Map(), warnings,
  };
  const documents = docs.map(doc => {
    const restored = cloneSnapshot(doc.update, context);
    return { ...doc, docId: docIds.get(doc.sourceDocId)!, update: restored.update, title: restored.title ?? doc.title };
  });
  return {
    documents,
    warnings: [...warnings],
    ...(context.needsDestinationRouting ? { needsDestinationRouting: true } : {}),
  };
}

export function remapNativeBackupBlobs(plan: NativeBackupRestorePlan, blobIdMap: ReadonlyMap<string, string>): NativeBackupRestorePlan {
  if (![...blobIdMap].some(([source, target]) => source !== target)) return plan;
  const docIds = new Map(plan.documents.map(({ docId }) => [docId, docId]));
  return {
    ...plan,
    documents: plan.documents.map(doc => ({
      ...doc, update: cloneSnapshot(doc.update, { docIds, blobIds: blobIdMap, warnings: new Set() }).update,
    })),
  };
}

async function legacyWorkspaceRoot(socket: WorkspaceSocket, workspaceId: string): Promise<Y.Doc> {
  const snapshot = await loadDoc(socket, workspaceId, workspaceId);
  if (typeof snapshot.missing !== "string") invalid("AFFiNE did not return the destination workspace metadata.");
  const root = decodeUpdate(Buffer.from(snapshot.missing, "base64"));
  const pages = root.getMap("meta").get("pages");
  if (pages !== undefined && !(pages instanceof Y.Array)) {
    root.destroy();
    invalid("Destination workspace has invalid page metadata.");
  }
  return root;
}

export async function validateNativeBackupRestoreTargets(
  socket: WorkspaceSocket, workspaceId: string, plan: NativeBackupRestorePlan,
): Promise<void> {
  if (plan.needsDestinationRouting) invalid("Prepare restore with the destination AFFiNE base URL and workspace ID.");
  if (usesWorkspaceLifecycle(socket)) {
    assertLifecycleWritable(socket);
    const existing = new Set((await listWorkspaceLifecycleDocs(socket, workspaceId)).map(doc => doc.docId));
    if (plan.documents.some(({ docId }) => docId === workspaceId || existing.has(docId))) {
      invalid("A generated restore target already exists. Prepare a new restore plan.");
    }
    return;
  }
  assertSyncWritable(socket);
  const root = await legacyWorkspaceRoot(socket, workspaceId);
  try {
    for (const { docId } of plan.documents) {
      if (docId === workspaceId || isDocumentRegistered(root, docId)) {
        invalid("A generated restore target already exists. Prepare a new restore plan.");
      }
      const content = await loadDoc(socket, workspaceId, docId);
      if (content.notFound !== true) invalid("AFFiNE did not confirm that a generated restore target is unused.");
    }
  } finally {
    root.destroy();
  }
}

function contentIncludesUpdate(snapshot: Uint8Array, expected: Uint8Array): boolean {
  const clocks = Y.decodeStateVector(Y.encodeStateVectorFromUpdate(snapshot));
  const expectedClocks = Y.decodeStateVector(Y.encodeStateVectorFromUpdate(expected));
  return expectedClocks.size > 0 && [...expectedClocks].every(([id, clock]) => (clocks.get(id) ?? 0) >= clock);
}

function assertNativeSnapshotContent(restored: Y.Doc, expected: Uint8Array): void {
  const planned = decodeUpdate(expected);
  try {
    // Both snapshots originate from a freshly materialized native page. The
    // canonical revision covers rich-text attributes and live block structure,
    // while ignoring the order native AFFiNE uses for plain object keys.
    if (!isDeepStrictEqual([...restored.share.keys()].sort(), [...planned.share.keys()].sort()) ||
        documentRevision(restored) !== documentRevision(planned)) {
      invalid("AFFiNE returned document content that differs from the prepared restore.");
    }
  } finally {
    planned.destroy();
  }
}

async function createLegacyRestoreDocument(
  socket: WorkspaceSocket, workspaceId: string, doc: NativeBackupRestoreDocument, creatorId: string,
) {
  // A legacy push can upsert an existing doc. Require explicit absence again
  // immediately before creating content. Never replay an uncertain write.
  const before = await legacyWorkspaceRoot(socket, workspaceId);
  try {
    if (isDocumentRegistered(before, doc.docId)) invalid("A generated restore target is already registered.");
  } finally {
    before.destroy();
  }
  const current = await loadDoc(socket, workspaceId, doc.docId);
  if (current.notFound !== true) invalid("AFFiNE did not confirm that a generated restore target is unused.");
  await pushDocUpdate(socket, workspaceId, doc.docId, Buffer.from(doc.update).toString("base64"));
  const root = await legacyWorkspaceRoot(socket, workspaceId);
  try {
    if (isDocumentRegistered(root, doc.docId)) invalid("A generated restore target is already registered.");
    const pending = captureDocUpdate(root);
    const meta = root.getMap("meta");
    let pages = meta.get("pages");
    if (pages === undefined) {
      pages = new Y.Array();
      meta.set("pages", pages);
    }
    if (!(pages instanceof Y.Array)) invalid("Destination workspace has invalid page metadata.");
    const now = Date.now();
    pages.push([new Y.Map([
      ["id", doc.docId], ["title", doc.title], ["tags", new Y.Array()],
      ["createDate", now], ["updatedDate", now],
    ])]);
    await pushDocUpdate(socket, workspaceId, workspaceId, Buffer.from(pending.finish()).toString("base64"));
    await ensureDocumentCreator(socket, workspaceId, doc.docId, creatorId);
  } finally {
    root.destroy();
  }
}

export async function applyNativeBackupRestore(
  socket: WorkspaceSocket, workspaceId: string, plan: NativeBackupRestorePlan, creatorId?: string,
): Promise<NativeBackupRestoreOutcome[]> {
  const native = usesWorkspaceLifecycle(socket);
  if (!native && !creatorId?.trim()) invalid("Restoration requires the authenticated creator ID for legacy AFFiNE.");
  await validateNativeBackupRestoreTargets(socket, workspaceId, plan);
  const results: NativeBackupRestoreOutcome[] = [];
  let failed = false;
  for (const doc of plan.documents) {
    const identity = { sourceDocId: doc.sourceDocId, docId: doc.docId };
    if (failed) { results.push({ ...identity, status: "not_attempted" }); continue; }
    try {
      if (native) await createLifecycleDocument(socket, workspaceId, doc.docId, doc.title, doc.update);
      else await createLegacyRestoreDocument(socket, workspaceId, doc, creatorId!);

      const snapshot = await loadDoc(socket, workspaceId, doc.docId);
      if (typeof snapshot.missing !== "string" || !contentIncludesUpdate(Buffer.from(snapshot.missing, "base64"), doc.update)) {
        invalid("AFFiNE did not confirm the downloaded content of the restored page.");
      }
      const restored = decodeUpdate(Buffer.from(snapshot.missing, "base64"));
      let root: Y.Doc | undefined;
      try {
        assertNativeSnapshotContent(restored, doc.update);
        root = native ? undefined : await legacyWorkspaceRoot(socket, workspaceId);
        if (root && (!isDocumentRegistered(root, doc.docId) ||
          (await readDocumentCreator(socket, workspaceId, doc.docId))?.createdBy !== creatorId)) {
          invalid("AFFiNE did not confirm the registration and creator of the restored page.");
        }
        results.push({ ...identity, status: "restored", revision: documentRevision(restored, !native) });
      } finally {
        root?.destroy();
        restored.destroy();
      }
    } catch (error) {
      failed = true;
      results.push({ ...identity, status: "unconfirmed", error: error instanceof Error ? error.message : String(error) });
    }
  }
  return results;
}
