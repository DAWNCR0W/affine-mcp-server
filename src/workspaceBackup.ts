import { createHash } from "node:crypto";
import { z } from "zod/v3";
import * as Y from "yjs";
import { assertNativeSnapshotContent, decodeDocumentSnapshotBase64, loadSnapshotDocument } from "./documentSnapshot.js";
import { renderBlocksToMarkdown } from "./markdown/render.js";
import { richTextValueToDeltas, richTextValueToString } from "./markdown/richText.js";
import type { MarkdownRenderableBlock } from "./markdown/types.js";
import { documentRevision } from "./util/documentRevision.js";
import { ToolFailure } from "./util/mcp.js";

export const BACKUP_MAX_DOCUMENTS = 10;
export const BACKUP_MAX_BYTES = 2 * 1024 * 1024;
const MAX_MARKDOWN_BYTES = 512 * 1024;
const MAX_BLOBS = 64;
const encodedLimit = 4 * Math.ceil(BACKUP_MAX_BYTES / 3);
const format = "affine-mcp-workspace-backup-v1";

export const BackupId = z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/);
const Hash = z.string().regex(/^[a-f0-9]{64}$/);
const backupDocumentSchema = z.object({
  sourceDocId: BackupId,
  title: z.string().max(512),
  nativeBase64: z.string().min(1).max(encodedLimit),
  nativeSha256: Hash,
  revision: Hash,
  markdown: z.string().max(MAX_MARKDOWN_BYTES),
  markdownSha256: Hash,
  markdownLossy: z.boolean(),
}).strict();
const backupBlobSchema = z.object({
  key: z.string().min(1).max(256),
  bytes: z.string().max(encodedLimit),
  sha256: Hash,
  sizeBytes: z.number().int().min(0).max(BACKUP_MAX_BYTES),
  mimeType: z.string().min(1).max(128),
}).strict();

export function canonicalBackupBaseUrl(raw: string): string {
  const url = new URL(raw);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw backupFailure("workspace_backup_endpoint", "A backup endpoint must be an HTTP URL without credentials, query, or fragment.");
  }
  return url.href.replace(/\/+$/, "");
}

const backupBaseUrlSchema = z.string().max(2_048).refine(value => {
  try {
    return value === canonicalBackupBaseUrl(value);
  } catch {
    return false;
  }
});

const unsignedBundleSchema = z.object({
  format: z.literal(format),
  sourceWorkspaceId: BackupId,
  sourceBaseUrl: backupBaseUrlSchema.optional(),
  createdAt: z.string().datetime(),
  documents: z.array(backupDocumentSchema).min(1).max(BACKUP_MAX_DOCUMENTS),
  blobs: z.array(backupBlobSchema).max(MAX_BLOBS),
}).strict();
export const WorkspaceBackupBundleSchema = unsignedBundleSchema.extend({ manifestSha256: Hash }).strict();

export type WorkspaceBackupBundle = z.infer<typeof WorkspaceBackupBundleSchema>;
export type WorkspaceBackupDocument = WorkspaceBackupBundle["documents"][number];

export function backupFailure(code: string, message: string, guidance?: string): ToolFailure {
  return new ToolFailure(message, code, guidance);
}

function sizeFailure() {
  return backupFailure(
    "workspace_backup_size",
    "The backup exceeds its native, blob, or Markdown size allowance.",
    "Select fewer documents or omit pages containing large attachments from this backup.",
  );
}

function integrityFailure() {
  return backupFailure(
    "workspace_backup_integrity",
    "The backup manifest and its document or blob contents do not agree.",
    "Validate the complete original backup before attempting a restore.",
  );
}

function digest(bytes: string | Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function blockChildren(value: unknown): string[] {
  const items: unknown[] = value instanceof Y.Array ? value.toArray() : Array.isArray(value) ? value : [];
  return items.flat().filter((item): item is string => typeof item === "string");
}

function nativePageTitle(doc: Y.Doc) {
  for (const block of doc.getMap("blocks").values()) {
    if (!(block instanceof Y.Map) || block.get("sys:flavour") !== "affine:page") continue;
    const title = richTextValueToString(block.get("prop:title"));
    if (title.length <= 512) return title;
    break;
  }
  throw backupFailure("workspace_backup_unsupported", "The backup needs a native page with a title of up to 512 characters.");
}

function exportPortableMarkdown(doc: Y.Doc) {
  const blocksById = new Map<string, MarkdownRenderableBlock>();
  let pageId = "";
  let omittedCodeCaption = false;
  const title = nativePageTitle(doc);
  for (const [id, block] of doc.getMap("blocks")) {
    if (!(block instanceof Y.Map)) continue;
    const flavour = stringOrNull(block.get("sys:flavour"));
    if (flavour === "affine:page") pageId = id;
    // Fenced Markdown exports the program, but has no field for a native caption.
    if (flavour === "affine:code" && richTextValueToString(block.get("prop:caption"))) omittedCodeCaption = true;
    const rawText = block.get("prop:text");
    const checked = block.get("prop:checked");
    blocksById.set(id, {
      id,
      parentId: stringOrNull(block.get("sys:parent")),
      flavour,
      type: stringOrNull(block.get("prop:type")),
      text: richTextValueToString(rawText) || null,
      textDeltas: richTextValueToDeltas(rawText),
      checked: typeof checked === "boolean" ? checked : null,
      language: stringOrNull(block.get("prop:language")),
      childIds: blockChildren(block.get("sys:children")),
      url: stringOrNull(block.get("prop:url")),
      sourceId: stringOrNull(block.get("prop:sourceId")),
      caption: stringOrNull(block.get("prop:caption")),
      name: stringOrNull(block.get("prop:name")),
      latex: stringOrNull(block.get("prop:latex")),
      tableData: null,
    });
  }
  if (!pageId) throw integrityFailure();
  const visited = new Set<string>();
  const pending = [{ id: pageId, depth: 0 }];
  while (pending.length > 0) {
    const { id, depth } = pending.pop()!;
    const block = blocksById.get(id);
    if (!block || depth > 64 || visited.has(id)) {
      throw backupFailure("workspace_backup_unsupported", "The page has invalid, cyclic, or deeply nested native blocks.");
    }
    visited.add(id);
    for (const childId of block.childIds) pending.push({ id: childId, depth: depth + 1 });
  }
  // The native backup remains authoritative for unsupported Markdown structures.
  const result = renderBlocksToMarkdown({ rootBlockIds: [pageId], blocksById });
  return {
    title,
    markdown: result.markdown,
    markdownLossy: omittedCodeCaption || result.lossy || result.stats.unsupportedInlineAttributeCount > 0
      || result.stats.blockCount !== blocksById.size,
  };
}

export function describeNativeBackupDocument(sourceDocId: string, doc: Y.Doc, registered: boolean) {
  const supplement = exportPortableMarkdown(doc);
  // Export just current native values. Source update frames can retain deleted
  // text and values; that historical content is outside this backup scope.
  const checkpoint = new Y.Doc();
  try {
    const blocks = checkpoint.getMap("blocks");
    for (const [id, block] of doc.getMap("blocks")) {
      if (!(block instanceof Y.Map)) throw integrityFailure();
      blocks.set(id, block.clone());
    }
    assertNativeSnapshotContent(checkpoint, doc);
    const update = Y.encodeStateAsUpdate(checkpoint);
    return {
      sourceDocId,
      ...supplement,
      nativeBase64: Buffer.from(update).toString("base64"),
      nativeSha256: digest(update),
      revision: documentRevision(doc, registered),
      markdownSha256: digest(supplement.markdown),
    } satisfies WorkspaceBackupDocument;
  } finally {
    checkpoint.destroy();
  }
}

function unsignedBundleDigest(bundle: z.infer<typeof unsignedBundleSchema>): string {
  // Bind the normative scalar values and manifest order. The binary and
  // Markdown payloads have separate content hashes validated on import.
  return digest(JSON.stringify([
    bundle.format, bundle.sourceWorkspaceId, bundle.sourceBaseUrl ?? null, bundle.createdAt,
    bundle.documents.map(doc => [
      doc.sourceDocId, doc.title, doc.revision, doc.nativeSha256, doc.markdownSha256, doc.markdownLossy,
      doc.nativeBase64.length, Buffer.byteLength(doc.markdown),
    ]),
    bundle.blobs.map(blob => [blob.key, blob.sha256, blob.sizeBytes, blob.mimeType]),
  ]));
}

export function makeWorkspaceBackupBundle(
  sourceWorkspaceId: string,
  documents: WorkspaceBackupDocument[],
  blobs: WorkspaceBackupBundle["blobs"],
  options: { sourceBaseUrl?: string; createdAt?: string } = {},
): WorkspaceBackupBundle {
  const { createdAt = new Date().toISOString(), sourceBaseUrl } = options;
  const unsigned = unsignedBundleSchema.parse({
    format, sourceWorkspaceId, createdAt, documents, blobs,
    ...(sourceBaseUrl === undefined ? {} : { sourceBaseUrl: canonicalBackupBaseUrl(sourceBaseUrl) }),
  });
  return { ...unsigned, manifestSha256: unsignedBundleDigest(unsigned) };
}

export type ParsedWorkspaceBackup = {
  bundle: WorkspaceBackupBundle;
  nativeDocuments: Array<{ sourceDocId: string; title: string; update: Buffer }>;
  nativeBytes: number;
  sizeBytes: number;
  markdownBytes: number;
};

export function validateWorkspaceBackupBundle(bundle: WorkspaceBackupBundle): ParsedWorkspaceBackup {
  if (bundle.manifestSha256 !== unsignedBundleDigest(bundle)) throw integrityFailure();
  if (new Set(bundle.documents.map(doc => doc.sourceDocId)).size !== bundle.documents.length ||
      bundle.documents.some(doc => doc.sourceDocId === bundle.sourceWorkspaceId)) {
    throw integrityFailure();
  }
  const declaredBlobBytes = bundle.blobs.reduce((total, blob) => total + blob.sizeBytes, 0);
  const nativeBytes = bundle.documents.reduce((total, doc) =>
    total + (doc.nativeBase64.length / 4) * 3 - (doc.nativeBase64.match(/=+$/)?.[0].length ?? 0), 0);
  const markdownBytes = bundle.documents.reduce((total, doc) => total + Buffer.byteLength(doc.markdown), 0);
  if (declaredBlobBytes + nativeBytes > BACKUP_MAX_BYTES || markdownBytes > MAX_MARKDOWN_BYTES) throw sizeFailure();
  const nativeDocuments = bundle.documents.map(item => {
    const update = decodeDocumentSnapshotBase64(item.nativeBase64);
    if (digest(update) !== item.nativeSha256 || digest(item.markdown) !== item.markdownSha256) throw integrityFailure();
    const doc = loadSnapshotDocument(update);
    try {
      if (nativePageTitle(doc) !== item.title) throw integrityFailure();
    } finally {
      doc.destroy();
    }
    return { sourceDocId: item.sourceDocId, title: item.title, update };
  });
  return { bundle, nativeDocuments, nativeBytes, sizeBytes: declaredBlobBytes + nativeBytes, markdownBytes };
}

export function checkWorkspaceBackupCaptureBudget(documents: WorkspaceBackupDocument[], nativeBytes: number) {
  if (nativeBytes > BACKUP_MAX_BYTES ||
      documents.reduce((total, doc) => total + Buffer.byteLength(doc.markdown), 0) > MAX_MARKDOWN_BYTES) {
    throw sizeFailure();
  }
}
