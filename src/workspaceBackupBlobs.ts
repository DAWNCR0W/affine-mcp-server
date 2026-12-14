import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import * as Y from "yjs";
import type { GraphQLClient } from "./graphqlClient.js";
import {
  consumeWorkspaceBlobBody, openWorkspaceBlob, readWorkspaceBlobBytes, uploadWorkspaceBlobBuffer,
} from "./tools/blobStorage.js";
import { cancelResponseBody } from "./util/httpResponse.js";
import { ToolFailure } from "./util/mcp.js";
import { normalizeBlobSourceId, normalizeBlockUrl } from "./urlSafety.js";

export const MAX_BACKUP_BLOBS = 256;
const MAX_BLOB_BYTES = 25 * 1024 * 1024;
const MAX_BACKUP_BLOB_BYTES = 25 * 1024 * 1024;
const MAX_BLOB_PHASE_MS = 90_000;
const MAX_BLOB_REQUEST_MS = 25_000;
// Bound storage lookups separately from the size of the current document.
const MAX_SNAPSHOT_BLOB_READS = 256;
const MIME_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/;
const HEX_SHA256 = /^[a-f0-9]{64}$/;
const BLOB_URI_PREFIX = "affine://blob/";
const NATIVE_URL_FIELDS = new Set(["url", "href", "link", "src", "prop:url", "prop:iframeUrl", "iframeUrl"]);

export type BackupBlob = {
  key: string;
  bytes: string;
  sha256: string;
  sizeBytes: number;
  mimeType: string;
};

export type BackupBlobRestoreEntry = {
  sourceKey: string;
  targetKey: string;
  status: "reused" | "verified" | "pending_verification" | "unconfirmed";
};

export type BackupBlobRestoreResult = {
  keyMap: Map<string, string>;
  uploaded: BackupBlobRestoreEntry[];
  pendingVerification: string[];
};

type BackupBlobSources = ReadonlyMap<string, string | readonly string[]>;

export class BackupBlobRestoreFailure extends ToolFailure {
  constructor(
    message: string,
    readonly partial: BackupBlobRestoreResult,
    readonly failedSourceKey: string,
    readonly writeMayHaveApplied: boolean,
    readonly reasonCode: string = "backup_blob_write_failed",
  ) {
    super(message, "backup_blob_restore_partial");
  }
}

function invalidBlob(message: string): never {
  throw new ToolFailure(message, "invalid_backup_blob");
}

function keyFrom(value: unknown): string {
  // Modern AFFiNE hashes use base64url. Older storage can return the padded
  // base64 digest or an opaque ASCII key. URLs are never accepted as keys.
  if (typeof value !== "string" || !(
    /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,254}$/.test(value)
    || /^[A-Za-z0-9+/_-]{43}=$/.test(value)
    || /^[A-Za-z0-9+/]{43}$/.test(value)
  )) invalidBlob("Backup contains an invalid AFFiNE blob key.");
  return value;
}

function blobKeyFromUri(uri: string): string {
  try {
    const canonical = normalizeBlockUrl(uri.trim(), "bookmark");
    if (canonical.startsWith(BLOB_URI_PREFIX)) {
      return decodeURIComponent(canonical.slice(BLOB_URI_PREFIX.length));
    }
  } catch {
    // Reject invalid internal URL forms without exposing the original value.
  }
  return invalidBlob("Backup contains an invalid AFFiNE blob URI.");
}

export function backupBlobKeyFromUri(uri: string): string {
  return keyFrom(blobKeyFromUri(uri));
}

function snapshotBlobKey(value: unknown): string {
  if (typeof value === "string") {
    try {
      const key = normalizeBlobSourceId(value);
      if (key) return key;
    } catch {
      // Use the snapshot-specific error below.
    }
  }
  throw new ToolFailure("This document has an invalid attachment key.", "document_snapshot_unsupported");
}

function recordValue(record: unknown, key: string): unknown {
  if (record instanceof Y.Map) return record.get(key);
  if (record && typeof record === "object" && Object.hasOwn(record, key)) {
    return (record as Record<string, unknown>)[key];
  }
  return undefined;
}

function recordEntries(value: unknown): Iterable<[string, unknown]> {
  if (value instanceof Y.Map) return value.entries();
  if (value && typeof value === "object" && [Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    return Object.entries(value);
  }
  return [];
}

function arrayValues(value: unknown): unknown[] {
  if (value instanceof Y.Array) return value.toArray();
  return Array.isArray(value) ? value : [];
}

function collectDatabaseBlobs(
  block: Y.Map<unknown>,
  add: (value: unknown) => void,
  inspectLink: (value: unknown) => void,
): void {
  const columns = new Map<string, "attachment" | "link">();
  for (const column of arrayValues(block.get("prop:columns"))) {
    const id = recordValue(column, "id");
    const type = recordValue(column, "type");
    if (typeof id === "string" && (type === "attachment" || type === "link")) columns.set(id, type);
  }
  if (!columns.size) return;
  for (const [, row] of recordEntries(block.get("prop:cells"))) {
    for (const [column, cell] of recordEntries(row)) {
      const type = columns.get(column);
      if (type === "link") {
        inspectLink(recordValue(cell, "value"));
        continue;
      }
      if (type !== "attachment") continue;
      const attachments = recordValue(cell, "value");
      if (attachments == null) continue;
      if (attachments instanceof Y.Array || Array.isArray(attachments)) {
        for (const entry of arrayValues(attachments)) add(recordValue(entry, "sourceId"));
        continue;
      }
      for (const [key, entry] of recordEntries(attachments)) {
        if (recordValue(entry, "id") !== key) invalidBlob("A native database attachment has an inconsistent blob key.");
        add(key);
      }
    }
  }
}

function collectNativeBlobKeys(doc: Y.Doc, mode: "backup" | "snapshot"): string[] {
  const keys = new Set<string>();
  let valuesRemaining = 100_000;
  function add(value: unknown) {
    keys.add(mode === "backup" ? keyFrom(value) : snapshotBlobKey(value));
    if (mode === "backup" && keys.size > MAX_BACKUP_BLOBS) invalidBlob("Backup exceeds the supported blob count.");
  }
  function inspectLink(value: unknown) {
    if (typeof value === "string" && /^affine:\/\/blob(?:[/.]|$)/i.test(value.trim())) {
      add(blobKeyFromUri(value));
    }
  }
  function inspect(value: unknown, depth: number, field?: string): void {
    if (--valuesRemaining < 0 || depth > 64) invalidBlob("Document exceeds the supported blob reference scan limits.");
    if (typeof value === "string") {
      if (field !== undefined && NATIVE_URL_FIELDS.has(field)) inspectLink(value);
      return;
    }
    if (value instanceof Y.Text) {
      for (const item of value.toDelta()) {
        for (const [key, attribute] of recordEntries(item.attributes)) {
          if (!key.startsWith("comment-")) inspect(attribute, depth + 1, key);
        }
      }
      return;
    }
    if (value instanceof Y.Array || Array.isArray(value)) {
      const elementField = Array.isArray(value) ? field : undefined;
      for (const child of arrayValues(value)) inspect(child, depth + 1, elementField);
      return;
    }
    for (const [key, child] of recordEntries(value)) inspect(child, depth + 1, key);
  }
  for (const block of doc.getMap("blocks").values()) {
    if (!(block instanceof Y.Map)) invalidBlob("Backup contains unsupported native block data.");
    const flavour = block.get("sys:flavour");
    if (flavour === "affine:image" || flavour === "affine:attachment") {
      const source = block.get("prop:sourceId");
      if (source != null && source !== "") add(source);
    } else if (flavour === "affine:database") {
      collectDatabaseBlobs(block, add, inspectLink);
    }
    inspect(block, 0);
  }
  return [...keys].sort();
}

/** Collect portable archive references from an already validated AFFiNE document. */
export function collectNativeBackupBlobKeys(doc: Y.Doc): string[] {
  return collectNativeBlobKeys(doc, "backup");
}

function blobBudget(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_BACKUP_BLOB_BYTES) {
    invalidBlob("Backup blob byte budget is outside the supported range.");
  }
  return value;
}

function digest(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function decodeBackupBlobs(input: unknown, budgetBytes: number): Array<{ blob: BackupBlob; bytes: Buffer }> {
  let remaining = blobBudget(budgetBytes);
  if (!Array.isArray(input) || input.length > MAX_BACKUP_BLOBS) invalidBlob("Backup exceeds the supported blob count.");
  const seen = new Set<string>();
  const mediaTypeByDigest = new Map<string, string>();
  return input.map(entry => {
    if (!entry || typeof entry !== "object") invalidBlob("Backup has invalid blob metadata.");
    const blob = entry as BackupBlob;
    const key = keyFrom(blob.key);
    if (seen.has(key)) invalidBlob("Backup repeats a blob key.");
    seen.add(key);
    if (!Number.isSafeInteger(blob.sizeBytes) || blob.sizeBytes < 0 || blob.sizeBytes > Math.min(remaining, MAX_BLOB_BYTES)) {
      invalidBlob("Backup exceeds the supported blob byte budget.");
    }
    if (typeof blob.mimeType !== "string" || blob.mimeType.length > 255 || !MIME_TYPE.test(blob.mimeType)
      || typeof blob.sha256 !== "string" || !HEX_SHA256.test(blob.sha256)
      || typeof blob.bytes !== "string" || blob.bytes.length !== 4 * Math.ceil(blob.sizeBytes / 3)) {
      invalidBlob("Backup has invalid blob metadata.");
    }
    const bytes = Buffer.from(blob.bytes, "base64");
    if (bytes.length !== blob.sizeBytes || bytes.toString("base64") !== blob.bytes || digest(bytes) !== blob.sha256) {
      invalidBlob("Backup blob failed byte integrity verification.");
    }
    const knownMediaType = mediaTypeByDigest.get(blob.sha256);
    if (knownMediaType !== undefined && knownMediaType !== blob.mimeType) {
      invalidBlob("Backup blobs with identical bytes must use the same media type because they share one restored key.");
    }
    mediaTypeByDigest.set(blob.sha256, blob.mimeType);
    remaining -= bytes.length;
    return { blob, bytes };
  });
}

export function validateBackupBlobs(blobs: unknown, budgetBytes: number): asserts blobs is BackupBlob[] {
  decodeBackupBlobs(blobs, budgetBytes);
}

function requestSignal(phaseSignal: AbortSignal): AbortSignal {
  return AbortSignal.any([phaseSignal, AbortSignal.timeout(MAX_BLOB_REQUEST_MS)]);
}

async function readBackupBlob(
  gql: GraphQLClient,
  workspaceId: string,
  key: string,
  docId: string | undefined,
  maxBytes: number,
  signal: AbortSignal,
): Promise<{ bytes: Buffer; mimeType: string } | null> {
  try {
    const response = await openWorkspaceBlob(gql, workspaceId, key, docId, signal, true);
    try {
      if (response.status === 404) return null;
      if (response.status !== 200 || response.headers.has("content-range")) {
        throw new ToolFailure(`Backup requires a complete blob response. Received HTTP ${response.status}.`, "backup_blob_read_failed");
      }
      const mediaType = response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
      const mimeType = mediaType && mediaType.length <= 255 && MIME_TYPE.test(mediaType)
        ? mediaType
        : "application/octet-stream";
      const bytes = await readWorkspaceBlobBytes(response, maxBytes);
      signal.throwIfAborted();
      return { bytes, mimeType };
    } finally {
      cancelResponseBody(response);
    }
  } catch (error) {
    if (error instanceof ToolFailure) throw error;
    // Transport errors may contain a presigned storage URL.
    throw new ToolFailure(
      signal.aborted ? "Backup blob download timed out." : "Backup blob download failed or exceeded its byte limit.",
      "backup_blob_read_failed",
    );
  }
}

async function readFromBackupSources(
  gql: GraphQLClient,
  workspaceId: string,
  key: string,
  sources: string | readonly string[] | undefined,
  maxBytes: number,
  phaseSignal: AbortSignal,
) {
  const docIds = typeof sources === "string" || sources === undefined ? [sources] : sources;
  for (const docId of new Set(docIds)) {
    const read = await readBackupBlob(gql, workspaceId, key, docId, maxBytes, requestSignal(phaseSignal));
    if (read) return { ...read, docId };
  }
  return null;
}

function validateWorkspaceId(workspaceId: string): void {
  if (typeof workspaceId !== "string" || !/^[a-zA-Z0-9_-]{1,255}$/.test(workspaceId)) {
    invalidBlob("Backup requires a valid AFFiNE workspace ID.");
  }
}

export async function captureBackupBlobs(
  gql: GraphQLClient,
  workspaceId: string,
  blobKeys: Iterable<string>,
  budgetBytes: number,
  sourceDocs?: BackupBlobSources,
): Promise<BackupBlob[]> {
  validateWorkspaceId(workspaceId);
  let remaining = blobBudget(budgetBytes);
  const keys = new Set<string>();
  for (const key of blobKeys) {
    keys.add(keyFrom(key));
    if (keys.size > MAX_BACKUP_BLOBS) invalidBlob("Backup exceeds the supported blob count.");
  }
  const phaseSignal = AbortSignal.timeout(MAX_BLOB_PHASE_MS);
  const blobs: BackupBlob[] = [];
  for (const key of [...keys].sort()) {
    const read = await readFromBackupSources(
      gql, workspaceId, key, sourceDocs?.get(key), Math.min(remaining, MAX_BLOB_BYTES), phaseSignal,
    );
    if (!read) throw new ToolFailure(`Referenced AFFiNE blob '${key}' is unavailable.`, "backup_blob_missing");
    remaining -= read.bytes.length;
    blobs.push({
      key,
      bytes: read.bytes.toString("base64"),
      sha256: digest(read.bytes),
      sizeBytes: read.bytes.length,
      mimeType: read.mimeType,
    });
  }
  return blobs;
}

function assertMatchingBlob(result: Awaited<ReturnType<typeof readBackupBlob>>, blob: BackupBlob): void {
  if (!result || result.bytes.length !== blob.sizeBytes || digest(result.bytes) !== blob.sha256) {
    throw new ToolFailure("Destination blob failed byte integrity verification.", "backup_blob_integrity_failed");
  }
  if (result.mimeType !== blob.mimeType) {
    throw new ToolFailure("Destination blob media type differs from the backup.", "backup_blob_media_type_mismatch");
  }
}

function requiresDocument(error: unknown): boolean {
  return error instanceof ToolFailure && error.code === "blob_source_required";
}

/** Verify blobs that a document revert would reference again without uploading anything. */
export async function assertRevertBlobsAvailable(
  gql: GraphQLClient, workspaceId: string, docId: string, source: Y.Doc, current: Y.Doc,
): Promise<void> {
  const wanted = collectNativeBlobKeys(source, "snapshot");
  if (!wanted.length) return;
  const currentKeys = new Set(collectNativeBlobKeys(current, "snapshot"));
  const introduced = wanted.filter(key => !currentKeys.has(key));
  if (introduced.length > MAX_SNAPSHOT_BLOB_READS) {
    throw new ToolFailure(
      `This snapshot would reintroduce more than ${MAX_SNAPSHOT_BLOB_READS} attachments that require verification.`,
      "document_snapshot_blob_verification_limit",
    );
  }
  const signal = AbortSignal.timeout(MAX_BLOB_REQUEST_MS);
  for (const key of introduced) {
    try {
      if (key === "." || key === "..") throw new Error("Invalid blob storage path.");
      const response = await openWorkspaceBlob(gql, workspaceId, key, docId, signal, true);
      try {
        if (response.status === 200 && !response.headers.has("content-range")) {
          await consumeWorkspaceBlobBody(response, Number.MAX_SAFE_INTEGER, () => {});
          signal.throwIfAborted();
          continue;
        }
      } finally {
        cancelResponseBody(response);
      }
    } catch {
      // Source-scoped AFFiNE may be unable to verify a blob once every current
      // document reference is removed. Do not recreate a broken attachment.
    }
    throw new ToolFailure(
      "AFFiNE could not verify an attachment referenced by this snapshot. The revert was not applied.",
      "document_snapshot_blob_unavailable",
      "Restore the file in AFFiNE or use a workspace backup that includes the attachment bytes.",
    );
  }
}

export async function restoreBackupBlobs(
  gql: GraphQLClient,
  workspaceId: string,
  blobs: readonly BackupBlob[],
): Promise<BackupBlobRestoreResult> {
  validateWorkspaceId(workspaceId);
  const decoded = decodeBackupBlobs(blobs, MAX_BACKUP_BLOB_BYTES);
  const phaseSignal = AbortSignal.timeout(MAX_BLOB_PHASE_MS);
  const result: BackupBlobRestoreResult = { keyMap: new Map(), uploaded: [], pendingVerification: [] };
  const resolvedTargets = new Map<string, BackupBlobRestoreEntry>();
  for (const { blob, bytes } of decoded) {
    const contentKey = Buffer.from(blob.sha256, "hex").toString("base64url");
    const resolved = resolvedTargets.get(contentKey);
    if (resolved) {
      result.keyMap.set(blob.key, contentKey);
      result.uploaded.push({ ...resolved, sourceKey: blob.key });
      if (resolved.status === "pending_verification") result.pendingVerification.push(blob.key);
      continue;
    }
    let writeMayHaveApplied = false;
    try {
      let existing;
      try {
        existing = await readBackupBlob(gql, workspaceId, contentKey, undefined, blob.sizeBytes, requestSignal(phaseSignal));
      } catch (error) {
        if (!requiresDocument(error)) throw error;
      }
      if (existing) {
        assertMatchingBlob(existing, blob);
        result.keyMap.set(blob.key, contentKey);
        const entry: BackupBlobRestoreEntry = { sourceKey: blob.key, targetKey: contentKey, status: "reused" };
        result.uploaded.push(entry);
        resolvedTargets.set(contentKey, entry);
        continue;
      }
      const signal = requestSignal(phaseSignal);
      if (signal.aborted) throw new ToolFailure("Backup blob upload timed out.", "backup_blob_write_failed");
      writeMayHaveApplied = true;
      const entry: BackupBlobRestoreEntry = { sourceKey: blob.key, targetKey: contentKey, status: "unconfirmed" };
      result.uploaded.push(entry);
      entry.targetKey = keyFrom(await uploadWorkspaceBlobBuffer(gql, workspaceId, bytes, contentKey, blob.mimeType, signal));
      if (entry.targetKey !== contentKey) {
        throw new ToolFailure("AFFiNE returned an unexpected key for the uploaded blob.", "backup_blob_key_mismatch");
      }
      result.keyMap.set(blob.key, entry.targetKey);
      entry.status = "pending_verification";
      result.pendingVerification.push(blob.key);
      try {
        const loaded = await readBackupBlob(gql, workspaceId, entry.targetKey, undefined, blob.sizeBytes, requestSignal(phaseSignal));
        assertMatchingBlob(loaded, blob);
        entry.status = "verified";
        result.pendingVerification.pop();
      } catch (error) {
        if (!requiresDocument(error)) throw error;
      }
      resolvedTargets.set(contentKey, entry);
    } catch (error) {
      // Do not copy URLs or arbitrary GraphQL error messages into a restore receipt.
      const message = error instanceof ToolFailure ? error.message : "Backup blob upload or verification failed.";
      throw new BackupBlobRestoreFailure(message, result, blob.key, writeMayHaveApplied,
        error instanceof ToolFailure ? error.code : undefined);
    }
  }
  return result;
}

/** Source-scoped AFFiNE requires restored documents to exist before reading their blobs. */
export async function verifyRestoredBackupBlobs(
  gql: GraphQLClient,
  workspaceId: string,
  blobs: readonly BackupBlob[],
  result: BackupBlobRestoreResult,
  targetSourceDocs: BackupBlobSources,
): Promise<void> {
  validateWorkspaceId(workspaceId);
  const blobsByKey = new Map(blobs.map(blob => [blob.key, blob]));
  const phaseSignal = AbortSignal.timeout(MAX_BLOB_PHASE_MS);
  const verifiedSources = new Map<string, Set<string>>();
  for (const entry of result.uploaded) {
    if (entry.status !== "pending_verification") continue;
    try {
      const blob = blobsByKey.get(entry.sourceKey);
      const sources = targetSourceDocs.get(entry.sourceKey);
      if (!blob || !sources) invalidBlob("A restored blob has no destination document source for verification.");
      const docIds = typeof sources === "string" ? [sources] : sources;
      const verified = verifiedSources.get(entry.targetKey) ?? new Set<string>();
      if (!docIds.some(docId => verified.has(docId))) {
        // A just-created page may not yet be visible to the source-scoped
        // attachment reader. Only retry an absent result.
        const readSource = () => readFromBackupSources(gql, workspaceId, entry.targetKey, docIds, blob.sizeBytes, phaseSignal);
        let read = await readSource();
        for (const ms of [150, 450, 1200]) {
          if (read) break;
          await delay(ms, undefined, { signal: phaseSignal });
          read = await readSource();
        }
        if (!read) throw new ToolFailure("The restored attachment is not visible yet.", "backup_blob_not_visible");
        assertMatchingBlob(read, blob);
        if (read.docId !== undefined) verified.add(read.docId);
        verifiedSources.set(entry.targetKey, verified);
      }
      entry.status = "verified";
      result.pendingVerification = result.pendingVerification.filter(key => key !== entry.sourceKey);
    } catch (error) {
      const message = error instanceof ToolFailure ? error.message : "Restored blob verification failed.";
      throw new BackupBlobRestoreFailure(message, result, entry.sourceKey, true,
        error instanceof ToolFailure ? error.code : "backup_blob_verification_failed");
    }
  }
}
