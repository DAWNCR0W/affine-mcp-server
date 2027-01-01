import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod/v3";
import { GraphQLClient } from "../graphqlClient.js";
import { createHash, randomBytes, type Hash } from "node:crypto";
import { receipt, text, toolError, ToolFailure } from "../util/mcp.js";
import FormData from "form-data";
import fetch, { Headers, type Response } from "node-fetch";
import { constants as fsConstants, realpathSync, statSync } from "node:fs";
import { lstat, mkdir, open, realpath, rename, stat, unlink, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { requireMatchingConfirmation } from "../util/inputSchemas.js";
import { readLimitedResponseBody, cancelResponseBody, consumeLimitedResponseBody } from "../util/httpResponse.js";
import { buildMultipartHeaders } from "../util/multipart.js";
import { normalizeBlobSourceId } from "../urlSafety.js";
import { isLoopbackHostname } from "../networkSecurity.js";
import type { ToolProfile } from "../toolSurface.js";

export type BlobContentEncoding = "utf8" | "base64";

export type BlobUploadConfig = {
  maxDecodedBytes: number;
  timeoutMs: number;
  maxResponseBytes: number;
  fileRoots: string[];
};

export type BlobDownloadConfig = {
  /** Directories get_blob may write outputPath files into; empty disables outputPath. */
  fileRoots: string[];
  /** Why outputPath is disabled although download roots are configured. */
  disabledReason?: string;
  /** Largest maxBytes get_blob accepts, when configured. */
  maxBytes?: number;
  /** Deadline of authentication and download, when configured. */
  timeoutMs?: number;
};

const DEFAULT_MAX_DECODED_BYTES = 25 * 1024 * 1024;
const DEFAULT_UPLOAD_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_RESPONSE_BYTES = 1024 * 1024;
const MAX_TIMER_DELAY_MS = 2_147_483_647;
const CONTENT_TYPES_BY_EXTENSION: Record<string, string> = {
  ".avif": "image/avif",
  ".bmp": "image/bmp",
  ".csv": "text/csv",
  ".gif": "image/gif",
  ".heic": "image/heic",
  ".html": "text/html",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".json": "application/json",
  ".md": "text/markdown",
  ".mov": "video/quicktime",
  ".mp3": "audio/mpeg",
  ".mp4": "video/mp4",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".txt": "text/plain",
  ".wav": "audio/wav",
  ".webm": "video/webm",
  ".webp": "image/webp",
  ".zip": "application/zip",
};
const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const NON_BASE64_CHARACTER = /[^A-Za-z0-9+/]/;

type BlobUploadGraphQLResponse = {
  data?: {
    setBlob?: unknown;
  };
  errors?: Array<{
    message?: unknown;
  }>;
};

type BlobHandlerContext = { signal?: AbortSignal };
type BlobOperation = "read" | "upload" | "delete" | "cleanup";

function blobCancelled(operation: BlobOperation, mayHaveApplied = false) {
  return new ToolFailure(
    `Blob ${operation} was cancelled.`,
    `blob_${operation}_cancelled`,
    mayHaveApplied
      ? "AFFiNE may have received the request. Inspect the workspace before retrying."
      : undefined,
  );
}

const DEFAULT_GET_BLOB_MAX_BYTES = 10 * 1024 * 1024;
const MAX_GET_BLOB_MAX_BYTES = 25 * 1024 * 1024;
const DEFAULT_GET_BLOB_TIMEOUT_MS = 30_000;
const BLOB_PROTOCOL_PROBE_TIMEOUT_MS = 2_000;
const MAX_BLOB_PROTOCOL_ERROR_BYTES = 4096;
const AFFINE_BLOB_PREFIX = "affine://blob/";
// Image types MCP clients render inline; anything else is returned as an embedded resource.
const INLINE_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

/** Accept a raw blob key or an affine://blob/<key> reference and return the exact key. */
export function normalizeBlobKey(value: string): string {
  let key = value;
  if (key.startsWith(AFFINE_BLOB_PREFIX)) {
    try {
      key = decodeURIComponent(key.slice(AFFINE_BLOB_PREFIX.length));
    } catch {
      throw new Error("Blob reference contains invalid percent encoding.");
    }
  }
  key = normalizeBlobSourceId(key, "image");
  // encodeURIComponent keeps "." and "..", which URL resolution would treat as path traversal.
  if (!key || key === "." || key === "..") {
    throw new Error("Blob key must be a non-empty AFFiNE blob key.");
  }
  return key;
}

/** Storage URLs come only from the configured AFFiNE server, never from callers. */
export function validateBlobRedirect(target: URL, source: URL): void {
  if (target.username || target.password) {
    throw new Error("Blob download redirect must not contain embedded credentials.");
  }
  // Preserve local development and explicitly configured same-origin HTTP, but
  // never downgrade HTTPS or silently extend insecure HTTP to another host.
  const localHttp = source.protocol === "http:" && target.protocol === "http:"
    && isLoopbackHostname(source.hostname) && isLoopbackHostname(target.hostname);
  if (target.protocol !== "https:" && !(target.origin === source.origin && target.protocol === "http:") && !localHttp) {
    throw new Error("Blob download redirected to an unsupported or insecure URL scheme.");
  }
}

class BlobUploadTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Blob upload timed out after ${timeoutMs}ms.`);
    this.name = "BlobUploadTimeoutError";
  }
}

function parsePositiveInteger(
  name: string,
  raw: string | undefined,
  fallback: number,
  max?: number,
): number {
  if (raw === undefined || raw.trim() === "") {
    return fallback;
  }
  const normalized = raw.trim();
  if (!/^[1-9][0-9]*$/.test(normalized)) {
    throw new Error(`${name} must be a positive integer. Received: ${raw}`);
  }
  const parsed = Number(normalized);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer. Received: ${raw}`);
  }
  if (max !== undefined && parsed > max) {
    throw new Error(`${name} must not exceed ${max}. Received: ${raw}`);
  }
  return parsed;
}

function parseFileRoots(name: string, raw: string | undefined): string[] {
  if (raw === undefined || raw.trim() === "") {
    return [];
  }
  return raw
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      if (!path.isAbsolute(entry)) {
        throw new Error(`${name} entries must be absolute paths. Received: ${entry}`);
      }
      let resolved: string;
      try {
        resolved = realpathSync(entry);
      } catch {
        throw new Error(`${name} entry does not exist: ${entry}`);
      }
      if (!statSync(resolved).isDirectory()) {
        throw new Error(`${name} entry must be a directory: ${entry}`);
      }
      return resolved;
    });
}

export function loadBlobUploadConfig(env: NodeJS.ProcessEnv = process.env): BlobUploadConfig {
  return {
    maxDecodedBytes: parsePositiveInteger(
      "AFFINE_BLOB_UPLOAD_MAX_BYTES",
      env.AFFINE_BLOB_UPLOAD_MAX_BYTES,
      DEFAULT_MAX_DECODED_BYTES,
    ),
    timeoutMs: parsePositiveInteger(
      "AFFINE_BLOB_UPLOAD_TIMEOUT_MS",
      env.AFFINE_BLOB_UPLOAD_TIMEOUT_MS,
      DEFAULT_UPLOAD_TIMEOUT_MS,
      MAX_TIMER_DELAY_MS,
    ),
    maxResponseBytes: parsePositiveInteger(
      "AFFINE_BLOB_UPLOAD_RESPONSE_MAX_BYTES",
      env.AFFINE_BLOB_UPLOAD_RESPONSE_MAX_BYTES,
      DEFAULT_MAX_RESPONSE_BYTES,
    ),
    fileRoots: parseFileRoots("AFFINE_BLOB_UPLOAD_FILE_ROOTS", env.AFFINE_BLOB_UPLOAD_FILE_ROOTS),
  };
}

/** Applies the server's write restrictions without disabling inline reads. */
export function loadBlobDownloadConfig(
  env: NodeJS.ProcessEnv = process.env,
  {
    profile = "full",
    disabledGroups,
    oauthServiceWritesAllowed = true,
  }: { profile?: ToolProfile; disabledGroups?: ReadonlySet<string>; oauthServiceWritesAllowed?: boolean } = {},
): BlobDownloadConfig {
  const limits: Pick<BlobDownloadConfig, "maxBytes" | "timeoutMs"> = {};
  if (env.AFFINE_BLOB_DOWNLOAD_MAX_BYTES?.trim()) {
    limits.maxBytes = parsePositiveInteger(
      "AFFINE_BLOB_DOWNLOAD_MAX_BYTES",
      env.AFFINE_BLOB_DOWNLOAD_MAX_BYTES,
      MAX_GET_BLOB_MAX_BYTES,
    );
  }
  if (env.AFFINE_BLOB_DOWNLOAD_TIMEOUT_MS?.trim()) {
    limits.timeoutMs = parsePositiveInteger(
      "AFFINE_BLOB_DOWNLOAD_TIMEOUT_MS",
      env.AFFINE_BLOB_DOWNLOAD_TIMEOUT_MS,
      DEFAULT_GET_BLOB_TIMEOUT_MS,
      MAX_TIMER_DELAY_MS,
    );
  }
  const roots = env.AFFINE_BLOB_DOWNLOAD_FILE_ROOTS;
  if (!roots?.trim()) return { ...limits, fileRoots: [] };
  if (profile !== "full" && profile !== "compact") {
    return { ...limits, fileRoots: [], disabledReason: `AFFINE_BLOB_DOWNLOAD_FILE_ROOTS is ignored by the ${profile} tool profile.` };
  }
  const disabledWriteGroup = ["write", "destructive", "blobs.write"].find((group) => disabledGroups?.has(group));
  if (disabledWriteGroup) {
    return { ...limits, fileRoots: [], disabledReason: `The ${disabledWriteGroup} tool group is disabled.` };
  }
  if (!oauthServiceWritesAllowed) {
    return { ...limits, fileRoots: [], disabledReason: "File output in OAuth mode requires AFFINE_OAUTH_ALLOW_SERVICE_WRITES=true." };
  }
  return { ...limits, fileRoots: parseFileRoots("AFFINE_BLOB_DOWNLOAD_FILE_ROOTS", roots) };
}

function assertWithinDecodedLimit(size: number, maxDecodedBytes: number): void {
  if (size > maxDecodedBytes) {
    throw new Error(`Blob content is ${size} bytes after decoding; the configured limit is ${maxDecodedBytes} bytes.`);
  }
}

export function decodeBlobContent(
  content: string,
  encoding: BlobContentEncoding = "utf8",
  maxDecodedBytes: number = DEFAULT_MAX_DECODED_BYTES,
): Buffer {
  if (encoding === "utf8") {
    const size = Buffer.byteLength(content, "utf8");
    assertWithinDecodedLimit(size, maxDecodedBytes);
    return Buffer.from(content, "utf8");
  }

  const normalized = content.replace(/[ \t\r\n\f]/g, "");
  const paddingBytes = normalized.endsWith("==") ? 2 : normalized.endsWith("=") ? 1 : 0;
  const dataEnd = normalized.length - paddingBytes;
  if (normalized.length % 4 !== 0 || NON_BASE64_CHARACTER.test(normalized.slice(0, dataEnd))) {
    throw new Error("Blob content is not valid canonical Base64.");
  }

  if (paddingBytes > 0) {
    // Each padding byte represents two unused low bits in the final Base64 digit.
    const lastDigit = BASE64_ALPHABET.indexOf(normalized.charAt(dataEnd - 1));
    if (lastDigit % (1 << (paddingBytes * 2)) !== 0) {
      throw new Error("Blob content is not valid canonical Base64.");
    }
  }
  const decodedSize = (normalized.length / 4) * 3 - paddingBytes;
  assertWithinDecodedLimit(decodedSize, maxDecodedBytes);

  return Buffer.from(normalized, "base64");
}

export function guessContentType(filePath: string): string {
  return CONTENT_TYPES_BY_EXTENSION[path.extname(filePath).toLowerCase()] ?? "application/octet-stream";
}

function isWithinRoot(candidate: string, root: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== ""
    && relative !== ".."
    && !relative.startsWith(`..${path.sep}`)
    && !path.isAbsolute(relative);
}

const FILE_OUTSIDE_ROOTS_ERROR = "filePath is not an accessible file inside AFFINE_BLOB_UPLOAD_FILE_ROOTS.";

/**
 * Confirms that an opened descriptor still refers to a file inside the roots,
 * closing the window between realpath and open in which a path component could
 * be swapped. Linux exposes the descriptor's canonical path through procfs, so
 * the check is bound to the opened file. Elsewhere the descriptor must be the
 * same inode the resolved path names now; that is best effort, because a
 * writer inside a root can still swap a parent directory back and forth around
 * the stat. Roots must therefore not be writable by untrusted local users.
 */
async function assertOpenedWithinRoots(
  handle: FileHandle,
  resolvedPath: string,
  fileRoots: string[],
  outsideError: string = FILE_OUTSIDE_ROOTS_ERROR,
): Promise<void> {
  if (process.platform === "linux") {
    try {
      const openedPath = await realpath(`/proc/self/fd/${handle.fd}`);
      if (!fileRoots.some((root) => isWithinRoot(openedPath, root))) {
        throw new Error(outsideError);
      }
      return;
    } catch (error) {
      if (error instanceof Error && error.message === outsideError) {
        throw error;
      }
      // procfs unavailable: fall through to the inode comparison.
    }
  }
  // Resolve again before comparing identity, to reject a parent that was
  // replaced with a symlink. This is still best effort on hosts without procfs:
  // repeated local directory swaps cannot be excluded by pathname checks.
  const currentPath = await realpath(resolvedPath).catch(() => null);
  if (!currentPath || !fileRoots.some((root) => isWithinRoot(currentPath, root))) {
    throw new Error(outsideError);
  }
  const [opened, current] = await Promise.all([handle.stat(), stat(currentPath).catch(() => null)]);
  if (!current || opened.dev !== current.dev || opened.ino !== current.ino) {
    throw new Error(outsideError);
  }
}

/**
 * Resolves filePath against the configured roots and opens it for reading.
 * Symlinks are resolved before the containment check, the opened descriptor is
 * checked again, and size/type are taken from that descriptor so they describe
 * the file that will be streamed.
 */
export async function openUploadFile(
  filePath: string,
  fileRoots: string[],
  maxDecodedBytes: number = DEFAULT_MAX_DECODED_BYTES,
): Promise<{ handle: FileHandle; resolvedPath: string; size: number }> {
  if (fileRoots.length === 0) {
    throw new Error("filePath uploads are disabled. Set AFFINE_BLOB_UPLOAD_FILE_ROOTS on the MCP server to the allowed directories, then restart it.");
  }
  if (!path.isAbsolute(filePath)) {
    throw new Error("filePath must be an absolute path.");
  }
  let resolvedPath: string;
  try {
    resolvedPath = await realpath(filePath);
  } catch {
    // Same error as a rejected path, so callers cannot probe for files outside the roots.
    throw new Error(FILE_OUTSIDE_ROOTS_ERROR);
  }
  if (!fileRoots.some((root) => isWithinRoot(resolvedPath, root))) {
    throw new Error(FILE_OUTSIDE_ROOTS_ERROR);
  }

  // O_NONBLOCK keeps a FIFO from blocking the open before the regular-file check;
  // O_NOFOLLOW rejects a symlink planted at the resolved path after realpath.
  let handle: FileHandle;
  try {
    handle = await open(
      resolvedPath,
      fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0) | (fsConstants.O_NOFOLLOW ?? 0),
    );
  } catch {
    throw new Error(FILE_OUTSIDE_ROOTS_ERROR);
  }
  try {
    await assertOpenedWithinRoots(handle, resolvedPath, fileRoots);
    const stats = await handle.stat();
    if (!stats.isFile()) {
      throw new Error("filePath must point to a regular file.");
    }
    assertWithinDecodedLimit(stats.size, maxDecodedBytes);
    return { handle, resolvedPath, size: stats.size };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

/** Read exactly the checked length, rejecting truncation instead of hanging a
 * length-delimited multipart request. Growth is intentionally excluded. */
export function createUploadFileStream(file: { handle: FileHandle; size: number }, hash?: Hash): Readable {
  return Readable.from((async function* () {
    let position = 0;
    while (position < file.size) {
      const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, file.size - position));
      const { bytesRead } = await file.handle.read(buffer, 0, buffer.length, position);
      if (bytesRead === 0) {
        throw new Error("Upload file was truncated while being read. Keep upload files unchanged until the request finishes.");
      }
      position += bytesRead;
      const chunk = buffer.subarray(0, bytesRead);
      hash?.update(chunk);
      yield chunk;
    }
  })(), { objectMode: false });
}

const OUTPUT_OUTSIDE_ROOTS_ERROR = "outputPath is not a writable location inside AFFINE_BLOB_DOWNLOAD_FILE_ROOTS.";

function isAtOrWithinRoot(candidate: string, root: string): boolean {
  return candidate === root || isWithinRoot(candidate, root);
}

function errorCode(error: unknown): string | undefined {
  return error && typeof error === "object" && "code" in error ? String(error.code) : undefined;
}

export type BlobOutputTarget = {
  /** Real path of the deepest existing directory, the root itself or inside it. */
  baseDirectory: string;
  /** Directory names to create below baseDirectory, outermost first. */
  missingDirectories: string[];
  filename: string;
  /** Final file path: baseDirectory, missingDirectories and filename joined. */
  path: string;
  /** Whether something already exists at path (a regular file or a symlink). */
  exists: boolean;
};

function validateOutputFilename(filename: string, fromKey: boolean): string {
  if (!filename || filename === "." || filename === ".." || /[\/\\\0]/.test(filename)) {
    throw new Error(fromKey
      ? "The blob key cannot be used as a filename. Pass a file path, not a directory, as outputPath."
      : "outputPath must end in a valid file name.");
  }
  return filename;
}

async function statBlobOutputSymlink(location: string, fileRoots: string[]) {
  const resolved = await realpath(location).catch(() => null);
  if (!resolved || !fileRoots.some((root) => isAtOrWithinRoot(resolved, root))) {
    throw new Error(OUTPUT_OUTSIDE_ROOTS_ERROR);
  }
  const target = await stat(resolved).catch(() => null);
  if (!target) throw new Error(OUTPUT_OUTSIDE_ROOTS_ERROR);
  return target;
}

/**
 * Resolves where get_blob may write outputPath without touching the disk.
 * Only existing ancestors are resolved with realpath, so a symlinked
 * directory cannot lead outside the roots; missing levels are created later,
 * one at a time, by createBlobOutputDirectories. Errors for locations outside
 * the roots are identical, so callers cannot probe the rest of the disk.
 */
export async function resolveBlobOutputTarget(
  outputPath: string,
  key: string,
  fileRoots: string[],
  disabledReason?: string,
): Promise<BlobOutputTarget> {
  if (fileRoots.length === 0) {
    throw new Error(`outputPath downloads are disabled. ${disabledReason
      ?? "Set AFFINE_BLOB_DOWNLOAD_FILE_ROOTS to the directories the server may write to."}`);
  }
  if (!path.isAbsolute(outputPath)) {
    throw new Error("outputPath must be an absolute path.");
  }
  if (outputPath.split(/[\\/]+/).includes("..") || outputPath.includes("\0")) {
    throw new Error("outputPath must not contain '..' segments or null bytes.");
  }
  const normalized = path.resolve(outputPath);
  const directoryHint = /[\\/]$/.test(outputPath);
  const leaf = await lstat(normalized).catch(() => null);
  const existing = leaf?.isSymbolicLink() ? await statBlobOutputSymlink(normalized, fileRoots) : leaf;

  let directory: string;
  let filename: string;
  const directoryTarget = existing?.isDirectory() || (directoryHint && !existing);
  if (directoryTarget) {
    directory = normalized;
    filename = key;
  } else if (directoryHint) {
    throw new Error(OUTPUT_OUTSIDE_ROOTS_ERROR);
  } else {
    directory = path.dirname(normalized);
    filename = path.basename(normalized);
  }

  const missingDirectories: string[] = [];
  let baseDirectory = directory;
  let resolvedBase: string | null = null;
  for (;;) {
    try {
      resolvedBase = await realpath(baseDirectory);
      break;
    } catch (error) {
      const parent = path.dirname(baseDirectory);
      if (errorCode(error) !== "ENOENT" || parent === baseDirectory) break;
      missingDirectories.unshift(path.basename(baseDirectory));
      baseDirectory = parent;
    }
  }
  if (
    !resolvedBase
    || !fileRoots.some((root) => isAtOrWithinRoot(resolvedBase!, root))
    || !(await stat(resolvedBase).catch(() => null))?.isDirectory()
  ) {
    throw new Error(OUTPUT_OUTSIDE_ROOTS_ERROR);
  }
  // Validate the name only after containment, so the error cannot reveal directories outside the roots.
  validateOutputFilename(filename, Boolean(directoryTarget));

  const finalPath = path.join(resolvedBase, ...missingDirectories, filename);
  let exists = false;
  if (missingDirectories.length === 0) {
    const current = await lstat(finalPath).catch(() => null);
    if (current) {
      if (!current.isFile() && !current.isSymbolicLink()) {
        throw new Error("outputPath exists and is not a regular file.");
      }
      if (current.isSymbolicLink() && directoryTarget) await statBlobOutputSymlink(finalPath, fileRoots);
      exists = true;
    }
  }
  return { baseDirectory: resolvedBase, missingDirectories, filename, path: finalPath, exists };
}

/** Creates the missing directories inside the root and returns the real target directory. */
async function createBlobOutputDirectories(target: BlobOutputTarget, fileRoots: string[]): Promise<string> {
  let directory = target.baseDirectory;
  for (const name of target.missingDirectories) {
    const next = path.join(directory, name);
    try {
      await mkdir(next, { mode: 0o700 });
    } catch (error) {
      if (errorCode(error) !== "EEXIST") throw error;
    }
    // Re-resolve each level: a directory swapped for a symlink must not lead outside.
    const resolved = await realpath(next).catch(() => null);
    if (!resolved || !fileRoots.some((root) => isAtOrWithinRoot(resolved, root))
      || !(await stat(resolved).catch(() => null))?.isDirectory()) {
      throw new Error(OUTPUT_OUTSIDE_ROOTS_ERROR);
    }
    directory = resolved;
  }
  return directory;
}

function blobOutputQueueKey(destination: string): string {
  // Keep equivalent names in one queue on case-insensitive and Unicode-normalizing volumes.
  return destination.normalize("NFC").toLowerCase();
}

function blobOutputExists(destination: string): ToolFailure {
  return new ToolFailure(
    `outputPath already exists: ${destination}`,
    "blob_output_exists",
    "Pass overwrite: true to replace the file, or choose another outputPath.",
  );
}

// Tail of the pending writes for each destination file in this process.
const outputWrites = new Map<string, Promise<unknown>>();

/** Runs writes to the same destination one after another, so publication and cleanup never overlap. */
async function serializeOutputWrite<T>(
  destination: string,
  write: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const previous = outputWrites.get(destination) ?? Promise.resolve();
  let abortWait: (() => void) | undefined;
  const current = previous.then(() => {
    if (abortWait) signal?.removeEventListener("abort", abortWait);
    signal?.throwIfAborted();
    return write();
  });
  // A timed-out caller leaves the queue in place until its predecessor and
  // any in-flight file I/O have settled.
  const tail: Promise<unknown> = current.catch(() => undefined).finally(() => {
    if (outputWrites.get(destination) === tail) outputWrites.delete(destination);
  });
  outputWrites.set(destination, tail);
  if (!signal) return current;
  return Promise.race([
    current,
    new Promise<never>((_resolve, reject) => {
      abortWait = () => reject(new Error("Blob download timed out."));
      if (signal.aborted) abortWait();
      else signal.addEventListener("abort", abortWait, { once: true });
    }),
  ]);
}

type BlobOutputOptions = { maxBytes: number; overwrite: boolean; fileRoots: string[]; signal?: AbortSignal };

type BlobResponseHeaders = { get(name: string): string | null };

function declaredBlobSize(headers: BlobResponseHeaders): number | undefined {
  const length = headers.get("content-length");
  if (length === null) return;
  const size = Number(length);
  if (!/^\d+$/.test(length) || !Number.isSafeInteger(size)) {
    throw new Error("Blob response has an invalid Content-Length.");
  }
  return size;
}

function assertBlobSize(declaredSize: number | undefined, actualSize: number): void {
  if (declaredSize !== undefined && declaredSize !== actualSize) {
    throw new Error("Blob response body did not match its declared Content-Length.");
  }
}

/** Read an identity-encoded blob response and verify its declared wire size. */
export async function consumeWorkspaceBlobBody(
  response: { body: unknown; headers: BlobResponseHeaders },
  maxBytes: number,
  onChunk: (chunk: Buffer) => void,
): Promise<number> {
  const declaredSize = declaredBlobSize(response.headers);
  const size = await consumeLimitedResponseBody(response, maxBytes, "Blob", onChunk);
  assertBlobSize(declaredSize, size);
  return size;
}

export async function readWorkspaceBlobBytes(
  response: { body: unknown; headers: BlobResponseHeaders },
  maxBytes: number,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  const size = await consumeWorkspaceBlobBody(response, maxBytes, chunk => chunks.push(chunk));
  return Buffer.concat(chunks, size);
}

/**
 * Streams a blob response into outputPath, enforcing maxBytes while reading
 * and hashing the bytes that were written. Without overwrite the target is
 * created exclusively; with overwrite the body goes to a sibling temporary file
 * that replaces the target only once the download is complete. Any failure
 * removes the file this call created and leaves an existing target untouched.
 * Writes to one destination are serialized within the process, and cleanup
 * removes a path only while it still names the file this call created.
 */
export async function writeBlobOutput(
  response: { body: unknown; headers: BlobResponseHeaders },
  target: BlobOutputTarget,
  options: BlobOutputOptions,
): Promise<{ path: string; size: number; sha256: string }> {
  options.signal?.throwIfAborted();
  const declaredSize = declaredBlobSize(response.headers);
  if (declaredSize !== undefined && declaredSize > options.maxBytes) {
    throw new Error(`Blob declared ${declaredSize} bytes; the configured limit is ${options.maxBytes} bytes.`);
  }

  const directory = await createBlobOutputDirectories(target, options.fileRoots);
  const finalPath = path.join(directory, target.filename);
  return serializeOutputWrite(
    blobOutputQueueKey(finalPath),
    () => streamBlobOutput(response, directory, finalPath, options, declaredSize),
    options.signal,
  );
}

async function streamBlobOutput(
  response: { body: unknown },
  directory: string,
  finalPath: string,
  options: BlobOutputOptions,
  declaredSize: number | undefined,
): Promise<{ path: string; size: number; sha256: string }> {
  options.signal?.throwIfAborted();
  const writePath = options.overwrite
    ? path.join(directory, `.affine-blob-${randomBytes(8).toString("hex")}.partial`)
    : finalPath;
  let handle: FileHandle;
  try {
    handle = await open(
      writePath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0),
      0o600,
    );
  } catch (error) {
    if (errorCode(error) === "EEXIST" && !options.overwrite) {
      throw blobOutputExists(finalPath);
    }
    throw new Error(OUTPUT_OUTSIDE_ROOTS_ERROR);
  }

  let created = true;
  // bigint keeps large device and inode numbers exact for the ownership check.
  let owned: { dev: bigint; ino: bigint } | null = null;
  try {
    owned = await handle.stat({ bigint: true });
    await assertOpenedWithinRoots(handle, writePath, options.fileRoots, OUTPUT_OUTSIDE_ROOTS_ERROR);
    const hash = createHash("sha256");
    let size = 0;
    if (response.body) {
      for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
        options.signal?.throwIfAborted();
        const buffer = Buffer.from(chunk);
        size += buffer.length;
        if (size > options.maxBytes) {
          throw new Error(`Blob exceeded the configured limit of ${options.maxBytes} bytes.`);
        }
        hash.update(buffer);
        let offset = 0;
        while (offset < buffer.length) {
          const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset);
          if (bytesWritten === 0) throw new Error("Local blob output write made no progress.");
          offset += bytesWritten;
        }
      }
    }
    assertBlobSize(declaredSize, size);
    await handle.close();
    // The deadline may expire while the last write or close is pending; never publish after it.
    if (options.signal?.aborted) {
      throw new Error("Blob download timed out.");
    }
    if (writePath !== finalPath) {
      await rename(writePath, finalPath);
    }
    created = false;
    return { path: finalPath, size, sha256: hash.digest("hex") };
  } finally {
    await handle.close().catch(() => undefined);
    if (created) {
      // Remove the path only while it is still the file this call created.
      const current = await lstat(writePath, { bigint: true }).catch(() => null);
      if (current && owned && current.dev === owned.dev && current.ino === owned.ino) {
        await unlink(writePath).catch(() => undefined);
      }
    }
  }
}

function parseUploadResponse(body: string): BlobUploadGraphQLResponse {
  if (!body) {
    throw new Error("Blob upload returned an empty response.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new Error("Blob upload returned a response that was not valid JSON.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Blob upload returned a JSON value that was not an object.");
  }
  const { errors } = parsed as { errors?: unknown };
  if (errors != null && (
    !Array.isArray(errors) ||
    !errors.every(error => typeof error?.message === "string" && error.message.trim())
  )) {
    throw new Error("Blob upload returned invalid GraphQL errors.");
  }
  return parsed as BlobUploadGraphQLResponse;
}

function firstGraphQLError(result: BlobUploadGraphQLResponse): string | null {
  const message = result?.errors?.[0]?.message;
  return typeof message === "string" && message.trim() ? message.trim() : null;
}

function validateMultipartMetadata(value: string, label: string): string {
  if (/[\0\r\n]/.test(value)) {
    throw new Error(`${label} must not contain null bytes or line breaks.`);
  }
  if (Buffer.byteLength(value, "utf8") > 255) {
    throw new Error(`${label} must not exceed 255 UTF-8 bytes.`);
  }
  return value;
}

async function requiresBlobSource(response: Response): Promise<boolean> {
  if (response.status !== 403) return false;
  const mediaType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (mediaType !== "application/json") {
    return false;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const body = await Promise.race([
      readLimitedResponseBody(response, MAX_BLOB_PROTOCOL_ERROR_BYTES, "Blob error"),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), BLOB_PROTOCOL_PROBE_TIMEOUT_MS);
      }),
    ]);
    if (body === null) {
      cancelResponseBody(response);
      return false;
    }
    const error = JSON.parse(body);
    return error?.name === "UNSUPPORTED_CLIENT_VERSION"
      && error.data?.requiredVersion === ">=0.27.0 (source-scoped blob protocol)";
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** Read from AFFiNE's blob endpoint with the caller's connection credentials. */
export async function openWorkspaceBlob(
  gql: GraphQLClient,
  workspaceId: string,
  key: string,
  docId: string | undefined,
  signal: AbortSignal,
  requireAuth = false,
): Promise<Response> {
  const { headers, bearer, cookie } = await getBlobConnectionAuth(gql, signal);
  if (requireAuth && !bearer && !cookie) {
    throw new ToolFailure("Workspace backup requires authentication.", "auth_required");
  }
  const workspacePath = `${gql.baseUrl}/api/workspaces/${encodeURIComponent(workspaceId)}/blobs`;
  let url = new URL(`${workspacePath}/${encodeURIComponent(key)}`);
  // Request the original bytes on every hop. Automatic decompression may
  // accept a truncated gzip stream and cannot verify its decoded byte count.
  const fetchBlob = async (target: URL, redirect: "manual" | "error") => {
    const requestHeaders = new Headers(target.origin === url.origin ? headers : {});
    requestHeaders.set("accept-encoding", "identity");
    const result = await fetch(target, { headers: requestHeaders, compress: false, redirect, signal });
    const encoding = result.headers.get("content-encoding");
    if (result.ok && encoding !== null && encoding.trim().toLowerCase() !== "identity") {
      cancelResponseBody(result);
      throw new Error("Storage returned an encoded response despite Accept-Encoding: identity. Cannot verify blob bytes.");
    }
    return result;
  };
  let response = await fetchBlob(url, "manual");
  if (await requiresBlobSource(response)) {
    cancelResponseBody(response);
    if (!docId) {
      throw new ToolFailure(
        "This AFFiNE server requires the document that references the blob.",
        "blob_source_required",
        "Pass docId for a document you can read that contains the image or attachment.",
      );
    }
    url = new URL(`${workspacePath}/v1/${encodeURIComponent(key)}`);
    url.searchParams.set("sourceType", "currentDoc");
    url.searchParams.set("docId", docId);
    response = await fetchBlob(url, "manual");
  }
  const location = response.status >= 300 && response.status < 400
    ? response.headers.get("location")
    : null;
  if (!location) return response;
  cancelResponseBody(response);
  let target: URL;
  try {
    target = new URL(location, url);
  } catch {
    throw new Error("Blob download returned an invalid storage redirect.");
  }
  validateBlobRedirect(target, url);
  return fetchBlob(target, "error");
}

async function getBlobConnectionAuth(gql: GraphQLClient, signal: AbortSignal) {
  signal.throwIfAborted();
  let abort: (() => void) | undefined;
  try {
    const connection = await Promise.race([
      gql.getConnectionAuth(),
      new Promise<never>((_resolve, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) abort();
      }),
    ]);
    signal.throwIfAborted();
    return connection;
  } finally {
    if (abort) signal.removeEventListener("abort", abort);
  }
}

async function postBlobUpload(
  connection: Awaited<ReturnType<GraphQLClient["getConnectionAuth"]>>,
  workspaceId: string,
  file: { body: Buffer | Readable; filename: string; contentType: string; size?: number },
  maxResponseBytes: number,
  signal: AbortSignal,
): Promise<string | null> {
  signal.throwIfAborted();
  const form = new FormData();
  form.append("operations", JSON.stringify({
    query: `mutation SetBlob($workspaceId: String!, $blob: Upload!) {
      setBlob(workspaceId: $workspaceId, blob: $blob)
    }`,
    variables: { workspaceId, blob: null },
  }));
  form.append("map", JSON.stringify({ "0": ["variables.blob"] }));
  form.append("0", file.body, {
    filename: file.filename,
    contentType: file.contentType,
    knownLength: file.size,
  });

  const response = await fetch(connection.endpoint, {
    method: "POST",
    headers: buildMultipartHeaders(connection.headers, form.getHeaders()),
    body: form as any,
    redirect: "manual",
    signal,
  });
  try {
    if (response.status >= 300 && response.status < 400) {
      throw new Error(`Blob upload returned an HTTP ${response.status} redirect. Check AFFINE_BASE_URL and AFFINE_GRAPHQL_PATH.`);
    }
    const responseBody = await readLimitedResponseBody(response, maxResponseBytes, "Blob upload response");
    let result: BlobUploadGraphQLResponse;
    try {
      result = parseUploadResponse(responseBody);
    } catch (error) {
      if (!response.ok) throw new Error(`Blob upload failed with HTTP ${response.status}.`);
      throw error;
    }

    const graphQLError = firstGraphQLError(result);
    if (!response.ok) {
      const detail = graphQLError ? `: ${graphQLError}` : "";
      throw new Error(`Blob upload failed with HTTP ${response.status}${detail}`);
    }
    const blobKey = result.data?.setBlob;
    if (graphQLError) {
      if (graphQLError === "Blob key mismatch" && result.errors?.length === 1
        && blobKey == null && (!(file.body instanceof Readable) || file.body.readableEnded)) {
        return null;
      }
      throw new Error(graphQLError);
    }
    if (typeof blobKey !== "string" || !blobKey.trim()) {
      throw new Error("Upload succeeded but no blob key was returned.");
    }
    return blobKey;
  } finally {
    cancelResponseBody(response);
  }
}

/** Upload only a bounded, in-memory file. The caller supplies its content-addressed name. */
export async function uploadWorkspaceBlobBuffer(
  gql: GraphQLClient,
  workspaceId: string,
  bytes: Buffer,
  key: string,
  contentType: string,
  signal: AbortSignal,
): Promise<string> {
  assertWithinDecodedLimit(bytes.length, DEFAULT_MAX_DECODED_BYTES);
  const connection = await getBlobConnectionAuth(gql, signal);
  if (!connection.bearer && !connection.cookie) {
    throw new ToolFailure("Workspace backup requires authentication.", "auth_required");
  }
  const returned = await postBlobUpload(connection, workspaceId, {
    body: bytes,
    filename: validateMultipartMetadata(key, "filename"),
    contentType: validateMultipartMetadata(contentType, "contentType"),
    size: bytes.length,
  }, DEFAULT_MAX_RESPONSE_BYTES, signal);
  if (returned === null) throw new Error("Blob key mismatch");
  return returned;
}

export function registerBlobTools(
  server: McpServer,
  gql: GraphQLClient,
  uploadConfig: BlobUploadConfig = loadBlobUploadConfig(),
  defaults: { workspaceId?: string } = {},
  downloadConfig: BlobDownloadConfig = loadBlobDownloadConfig(),
) {
  // GET BLOB
  const maxDownloadBytes = downloadConfig.maxBytes ?? MAX_GET_BLOB_MAX_BYTES;
  const defaultInlineBytes = Math.min(DEFAULT_GET_BLOB_MAX_BYTES, maxDownloadBytes);
  const downloadTimeoutMs = downloadConfig.timeoutMs ?? DEFAULT_GET_BLOB_TIMEOUT_MS;
  // A configured limit is also the default where the blob does not go into the result.
  const defaultStreamedBytes = downloadConfig.maxBytes ?? DEFAULT_GET_BLOB_MAX_BYTES;
  const getBlobHandler = async ({
    workspaceId: requestedWorkspaceId,
    key: rawKey,
    docId,
    metadataOnly = false,
    outputPath,
    maxBytes = metadataOnly || outputPath !== undefined ? defaultStreamedBytes : defaultInlineBytes,
    overwrite = false,
  }: {
    workspaceId?: string;
    key: string;
    docId?: string;
    maxBytes?: number;
    metadataOnly?: boolean;
    outputPath?: string;
    overwrite?: boolean;
  }, { signal: callerSignal }: BlobHandlerContext = {}) => {
    const workspaceId = requestedWorkspaceId || defaults.workspaceId;
    try {
      callerSignal?.throwIfAborted();
      if (!workspaceId) throw new Error("workspaceId required (or set AFFINE_WORKSPACE_ID)");
      // Like the key, a dot segment would be collapsed by URL resolution into another API route.
      if (workspaceId === "." || workspaceId === "..") {
        throw new Error("workspaceId must be a valid AFFiNE workspace id.");
      }
      const key = normalizeBlobKey(rawKey);
      if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || maxBytes > maxDownloadBytes) {
        throw new Error(`maxBytes must be a positive integer no greater than ${maxDownloadBytes}.`);
      }
      if (overwrite && outputPath === undefined) {
        throw new Error("overwrite requires outputPath.");
      }
      if (metadataOnly && outputPath !== undefined) {
        throw new Error("metadataOnly cannot be used with outputPath.");
      }
      // Check the destination before downloading; it is created only after a successful response.
      const target = outputPath === undefined
        ? undefined
        : await resolveBlobOutputTarget(outputPath, key, downloadConfig.fileRoots, downloadConfig.disabledReason);
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), downloadTimeoutMs);
      const signal = callerSignal ? AbortSignal.any([callerSignal, controller.signal]) : controller.signal;
      let response: Response | undefined;
      try {
        if (target?.exists && !overwrite) {
          // Recheck under the write queue: an unfinished exclusive write may still be removed.
          await serializeOutputWrite(blobOutputQueueKey(target.path), async () => {
            if (await lstat(target.path).catch(() => null)) throw blobOutputExists(target.path);
          }, signal);
        }
        response = await openWorkspaceBlob(gql, workspaceId, key, docId, signal);
        signal.throwIfAborted();
        if (response.status === 404) {
          cancelResponseBody(response);
          throw new ToolFailure(
            `Blob ${key} was not found in workspace ${workspaceId}.`,
            "blob_not_found",
            "Check the key from the image or attachment block (affine://blob/<key>) and the workspaceId.",
          );
        }
        if (response.status !== 200 || response.headers.has("content-range")) {
          cancelResponseBody(response);
          const unexpectedSuccess = response.ok
            ? " instead of a complete HTTP 200 blob"
            : "";
          throw new Error(`Blob download failed with HTTP ${response.status}${unexpectedSuccess}.`);
        }

        const contentType = (response.headers.get("content-type") || "application/octet-stream")
          .split(";")[0].trim().toLowerCase();
        const metadata = { workspaceId, key, contentType };
        if (target) {
          const written = await writeBlobOutput(response, target, {
            maxBytes,
            overwrite,
            fileRoots: downloadConfig.fileRoots,
            signal,
          });
          return text({ ...metadata, ...written });
        }
        if (metadataOnly) {
          const hash = createHash("sha256");
          const size = await consumeWorkspaceBlobBody(response, maxBytes, (chunk) => hash.update(chunk));
          signal.throwIfAborted();
          return text({ ...metadata, size, sha256: hash.digest("hex") });
        }
        const payload = await readWorkspaceBlobBytes(response, maxBytes);
        signal.throwIfAborted();
        const result = text({
          ...metadata,
          size: payload.length,
          sha256: createHash("sha256").update(payload).digest("hex"),
        });
        const data = payload.toString("base64");
        const blobContent = INLINE_IMAGE_TYPES.has(contentType)
          ? { type: "image" as const, data, mimeType: contentType }
          : {
              type: "resource" as const,
              resource: { uri: `${AFFINE_BLOB_PREFIX}${encodeURIComponent(key)}`, mimeType: contentType, blob: data },
            };
        return { ...result, content: [...result.content, blobContent] };
      } catch (error) {
        if (controller.signal.aborted) {
          throw new Error(`Blob download timed out after ${downloadTimeoutMs}ms.`);
        }
        // node-fetch errors can include a signed storage URL. Never expose it.
        if (error instanceof Error && error.name === "FetchError") {
          const networkFailure = "type" in error && error.type === "system";
          throw new Error(networkFailure ? "Blob download fetch failed." : "Blob download request failed.");
        }
        throw error;
      } finally {
        clearTimeout(timeout);
        if (response) cancelResponseBody(response);
      }
    } catch (error: any) {
      if (callerSignal?.aborted) error = blobCancelled("read");
      return toolError(error, {
        code: error instanceof ToolFailure ? error.code : "blob_read_failed",
        data: {
          kind: "blob.read",
          status: "failed",
          workspaceId,
          key: rawKey,
          ...(outputPath === undefined ? {} : { outputPath }),
        },
      });
    }
  };
  server.registerTool(
    "get_blob",
    {
      title: "Get Blob",
      description: "Download a blob from AFFiNE workspace storage. Returns an MCP image or embedded base64 resource by default. Use metadataOnly to skip binary output, or outputPath to save it to a local file. Never changes AFFiNE.",
      // Saving files changes the server host, and overwrite can replace a file, so
      // the tool is advertised as read-only only while outputPath is disabled.
      ...(downloadConfig.fileRoots.length > 0
        ? { annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false } }
        : {}),
      inputSchema: {
        workspaceId: z.string().optional().describe("AFFiNE workspace id that owns the blob. Omit only when AFFINE_WORKSPACE_ID is configured."),
        key: z.string().min(1).describe("Blob key, or an affine://blob/<key> reference from an image or attachment block."),
        docId: z.string().min(1).optional().describe("Document containing the actual blob reference. Required by source-scoped AFFiNE downloads."),
        maxBytes: z.number().int().positive().max(maxDownloadBytes).optional()
          .describe(`Refuse blobs larger than this many bytes. Defaults to ${defaultInlineBytes}${
            defaultStreamedBytes === defaultInlineBytes ? "" : `, or ${defaultStreamedBytes} with outputPath or metadataOnly`}.`),
        metadataOnly: z.boolean().optional().describe("Return only type, size, and checksum. Streams the blob without returning binary content. Cannot be combined with outputPath."),
        outputPath: z.string().min(1).optional().describe("Absolute path on the MCP server host to save the blob to instead of returning it inline. An existing directory (or a path ending in a separator) receives a file named after the blob key. Requires file output to be allowed by the server and a location inside AFFINE_BLOB_DOWNLOAD_FILE_ROOTS; missing parent directories are created there."),
        overwrite: z.boolean().optional().describe("Replace an existing file at outputPath. Defaults to false, which refuses to overwrite."),
      },
    },
    getBlobHandler as any
  );

  // UPLOAD BLOB/FILE
  const uploadBlobHandler = async ({
    workspaceId,
    content,
    filePath,
    encoding = "utf8",
    filename,
    contentType,
  }: {
    workspaceId: string;
    content?: string;
    filePath?: string;
    encoding?: BlobContentEncoding;
    filename?: string;
    contentType?: string;
  }, { signal: callerSignal }: BlobHandlerContext = {}) => {
    let file: Awaited<ReturnType<typeof openUploadFile>> | undefined;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), uploadConfig.timeoutMs);
    const signal = callerSignal ? AbortSignal.any([callerSignal, controller.signal]) : controller.signal;
    let requestStarted = false;
    try {
      signal.throwIfAborted();
      if ((content === undefined) === (filePath === undefined)) {
        throw new Error("Provide exactly one of content or filePath.");
      }
      let payload: Buffer | undefined;
      if (filePath !== undefined) {
        file = await openUploadFile(filePath, uploadConfig.fileRoots, uploadConfig.maxDecodedBytes);
      } else {
        payload = decodeBlobContent(content!, encoding, uploadConfig.maxDecodedBytes);
      }
      const safeFilename = validateMultipartMetadata(
        filename ?? (file ? path.basename(file.resolvedPath) : `blob-${Date.now()}.bin`),
        "filename",
      );
      const mime = validateMultipartMetadata(
        contentType ?? (file ? guessContentType(file.resolvedPath) : "application/octet-stream"),
        "contentType",
      );
      signal.throwIfAborted();
      const connection = await getBlobConnectionAuth(gql, signal);

      const upload = async (filename: string, firstFileHash?: Hash): Promise<string | null> => {
        signal.throwIfAborted();
        // Bound file reads to the length checked on the open descriptor.
        const fileBody = file?.size ? createUploadFileStream(file, firstFileHash) : undefined;
        try {
          requestStarted = true;
          return await postBlobUpload(connection, workspaceId, {
            body: fileBody ?? payload ?? Buffer.alloc(0),
            filename,
            contentType: mime,
            size: file?.size,
          }, uploadConfig.maxResponseBytes, signal);
        } finally {
          fileBody?.destroy();
        }
      };

      const hash = file ? createHash("sha256") : undefined;
      let blobKey = await upload(safeFilename, hash);
      if (blobKey === null) {
        // Newer AFFiNE uses the multipart filename as a content-addressed key.
        // Retry only its explicit rejection, keeping legacy server keys intact.
        const key = (hash ?? createHash("sha256").update(payload!)).digest("base64url");
        if (key === safeFilename) throw new Error("Blob key mismatch");
        blobKey = await upload(key);
        if (blobKey !== key) {
          throw new Error("Blob key mismatch");
        }
      }
      return text({
        id: blobKey,
        key: blobKey,
        workspaceId,
        filename: safeFilename,
        contentType: mime,
        source: file ? "file" : "content",
        ...(file ? {} : { encoding }),
        size: file ? file.size : payload!.length,
        uploadedAt: new Date().toISOString(),
      });
    } catch (error: any) {
      if (callerSignal?.aborted) error = blobCancelled("upload", requestStarted);
      else if (controller.signal.aborted) error = new BlobUploadTimeoutError(uploadConfig.timeoutMs);
      return toolError(error, {
        code: error instanceof BlobUploadTimeoutError
          ? "blob_upload_timeout"
          : error instanceof ToolFailure && error.code === "blob_upload_cancelled"
            ? error.code
            : "blob_upload_failed",
        retryable: false,
        data: {
          kind: "blob.upload",
          status: callerSignal?.aborted && requestStarted ? "unconfirmed" : "failed",
          workspaceId,
          ...(filePath === undefined ? { encoding } : { filePath }),
        },
      });
    } finally {
      clearTimeout(timeout);
      await file?.handle.close();
    }
  };
  server.registerTool(
    "upload_blob",
    {
      title: "Upload Blob",
      description: "Upload a file or blob into AFFiNE workspace storage and return its blob key. Pass either inline content or, when the server allows it, a local filePath. This creates stored content but does not attach it to a document by itself.",
      inputSchema: {
        workspaceId: z.string().describe("AFFiNE workspace id that owns the blob."),
        content: z.string().optional().describe("Blob content encoded according to the encoding field. Mutually exclusive with filePath."),
        filePath: z.string().min(1).optional().describe("Absolute path of a file on the MCP server host to upload instead of content. Only works inside directories listed in AFFINE_BLOB_UPLOAD_FILE_ROOTS; prefer it for images and other binary files."),
        encoding: z.enum(["utf8", "base64"]).default("utf8").describe("Content encoding. Defaults to utf8; use base64 explicitly for binary data. Ignored for filePath."),
        filename: z.string().min(1).max(255).optional().describe("Optional filename stored with the upload. Defaults to the file's basename for filePath, otherwise a generated .bin name."),
        contentType: z.string().min(1).max(255).optional().describe("Optional MIME type. Defaults to a guess from the filePath extension, otherwise application/octet-stream.")
      }
    },
    uploadBlobHandler as any
  );

  // DELETE BLOB
  const deleteBlobHandler = async (
    { workspaceId, key, permanently = false, confirmKey }: { workspaceId: string; key: string; permanently?: boolean; confirmKey?: string },
    { signal }: BlobHandlerContext = {},
  ) => {
    let requestStarted = false;
    try {
      signal?.throwIfAborted();
      if (permanently) {
        requireMatchingConfirmation("permanent delete_blob", key, confirmKey);
      }
      const mutation = `
        mutation DeleteBlob($workspaceId: String!, $key: String!, $permanently: Boolean) {
          deleteBlob(workspaceId: $workspaceId, key: $key, permanently: $permanently)
        }
      `;
      
      requestStarted = true;
      const data = await gql.request<{ deleteBlob: boolean }>(mutation, {
        workspaceId,
        key,
        permanently
      }, signal);

      if (typeof data?.deleteBlob !== "boolean") {
        throw new Error("AFFiNE returned an invalid deleteBlob acknowledgment.");
      }
      if (!data.deleteBlob) {
        return toolError("AFFiNE did not confirm blob deletion.", {
          code: "blob_delete_failed",
          retryable: false,
          data: {
            kind: "blob.delete",
            status: "not_applied",
            workspaceId,
            key,
            permanently,
            deleted: false,
          },
        });
      }

      return receipt("blob.delete", {
        status: "deleted",
        key,
        workspaceId,
        permanently,
        deleted: true,
        success: true,
      });
    } catch (error: any) {
      return toolError(signal?.aborted ? blobCancelled("delete", requestStarted) : error, {
        code: signal?.aborted ? "blob_delete_cancelled" : "blob_delete_failed",
        retryable: false,
        recoveryGuidance: requestStarted
          ? "The storage change may have applied. Inspect the workspace and storage state before retrying."
          : undefined,
        data: {
          kind: "blob.delete",
          status: requestStarted ? "unconfirmed" : "failed",
          key,
          workspaceId,
          permanently,
          ...(!requestStarted ? { deleted: false } : {}),
        },
      });
    }
  };
  server.registerTool(
    "delete_blob",
    {
      title: "Delete Blob",
      description: "Delete a blob from AFFiNE workspace storage. Set permanently only when the blob should bypass recoverable deletion.",
      inputSchema: {
        workspaceId: z.string().describe("AFFiNE workspace id that owns the blob."),
        key: z.string().describe("Blob key returned by upload_blob or AFFiNE document metadata."),
        permanently: z.boolean().optional().describe("If true, permanently delete the blob instead of marking it deleted."),
        confirmKey: z.string().optional().describe("Required when permanently=true and must exactly match key.")
      }
    },
    deleteBlobHandler as any
  );

  // RELEASE DELETED BLOBS
  const cleanupBlobsHandler = async (
    { workspaceId, confirmWorkspaceId }: { workspaceId: string; confirmWorkspaceId?: string },
    { signal }: BlobHandlerContext = {},
  ) => {
    let requestStarted = false;
    try {
      signal?.throwIfAborted();
      requireMatchingConfirmation("cleanup_blobs", workspaceId, confirmWorkspaceId);
      const mutation = `
        mutation ReleaseDeletedBlobs($workspaceId: String!) {
          releaseDeletedBlobs(workspaceId: $workspaceId)
        }
      `;
      
      requestStarted = true;
      const data = await gql.request<{ releaseDeletedBlobs: boolean }>(mutation, { workspaceId }, signal);

      if (typeof data?.releaseDeletedBlobs !== "boolean") {
        throw new Error("AFFiNE returned an invalid releaseDeletedBlobs acknowledgment.");
      }
      if (!data.releaseDeletedBlobs) {
        return toolError("AFFiNE did not confirm deleted blob cleanup.", {
          code: "blob_cleanup_failed",
          retryable: false,
          data: {
            kind: "blob.cleanup",
            status: "not_applied",
            workspaceId,
            blobsReleased: false,
          },
        });
      }

      return receipt("blob.cleanup", {
        status: "completed",
        workspaceId,
        blobsReleased: true,
        success: true,
      });
    } catch (error: any) {
      return toolError(signal?.aborted ? blobCancelled("cleanup", requestStarted) : error, {
        code: signal?.aborted ? "blob_cleanup_cancelled" : "blob_cleanup_failed",
        retryable: false,
        recoveryGuidance: requestStarted
          ? "The storage change may have applied. Inspect the workspace and storage state before retrying."
          : undefined,
        data: {
          kind: "blob.cleanup",
          status: requestStarted ? "unconfirmed" : "failed",
          workspaceId,
          ...(!requestStarted ? { blobsReleased: false } : {}),
        },
      });
    }
  };
  server.registerTool(
    "cleanup_blobs",
    {
      title: "Cleanup Deleted Blobs",
      description: "Permanently release blobs that were already marked deleted in a workspace. This is destructive cleanup and should be used only after confirming deleted blobs are no longer needed.",
      inputSchema: {
        workspaceId: z.string().describe("AFFiNE workspace id whose deleted blobs should be released."),
        confirmWorkspaceId: z.string().describe("Must exactly match workspaceId to confirm permanent blob cleanup.")
      }
    },
    cleanupBlobsHandler as any
  );
}
