import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import * as Y from "yjs";
import { captureDocUpdate } from "./util/docUpdate.js";
import { ToolFailure } from "./util/mcp.js";

export const MAX_DOCUMENT_SNAPSHOT_BYTES = 4 * 1024 * 1024;
export const SNAPSHOT_RETENTION_MS = 60 * 60 * 1000;
const MAX_STORED_BYTES = 32 * 1024 * 1024;
const MAX_STORED_SNAPSHOTS = 32;
const MAX_STRUCTURE_DEPTH = 64;
const MAX_STRUCTURE_VALUES = 100_000;

export type DocumentSnapshotIdentity = {
  scope: string;
  endpoint: string;
  workspaceId: string;
  docId: string;
};

type Snapshot = {
  snapshotId: string;
  sha256: string;
  revision: string;
  expiresAt: number;
  update: Buffer;
  identity: DocumentSnapshotIdentity;
};

function sha256(bytes: Uint8Array) {
  return createHash("sha256").update(bytes).digest("hex");
}

function snapshotUnavailable() {
  return new ToolFailure(
    "The snapshot is absent, expired, or belongs to a different connection or document.",
    "document_snapshot_unavailable",
    "Create a snapshot of the same document in this MCP connection before editing.",
  );
}

/** Bounded opaque handles keep untrusted update bytes off the tool-input surface. */
export class DocumentSnapshotStore {
  #snapshots = new Map<string, Snapshot>();
  #storedBytes = 0;

  #delete(id: string) {
    const snapshot = this.#snapshots.get(id);
    if (!snapshot) return;
    this.#snapshots.delete(id);
    this.#storedBytes -= snapshot.update.length;
  }

  #prune(now: number) {
    for (const [id, snapshot] of this.#snapshots) {
      if (snapshot.expiresAt <= now) this.#delete(id);
    }
  }

  create(identity: DocumentSnapshotIdentity, update: Uint8Array, revision: string, now = Date.now()) {
    assertSize(update.length);
    this.#prune(now);
    if (this.#snapshots.size >= MAX_STORED_SNAPSHOTS || this.#storedBytes + update.length > MAX_STORED_BYTES) {
      throw new ToolFailure("The temporary snapshot store is full.", "document_snapshot_capacity");
    }
    const snapshotId = randomUUID();
    const bytes = Buffer.from(update);
    const sha = sha256(bytes);
    const expiresAt = now + SNAPSHOT_RETENTION_MS;
    this.#snapshots.set(snapshotId, {
      snapshotId,
      sha256: sha,
      revision,
      expiresAt,
      identity: { ...identity },
      update: bytes,
    });
    this.#storedBytes += bytes.length;
    return { snapshotId, revision, sha256: sha, sizeBytes: bytes.length, expiresAt: new Date(expiresAt).toISOString() };
  }

  load(identity: DocumentSnapshotIdentity, snapshotId: string, now = Date.now()) {
    this.#prune(now);
    const snapshot = this.#snapshots.get(snapshotId);
    if (!snapshot || !isDeepStrictEqual(identity, snapshot.identity)) throw snapshotUnavailable();
    assertSize(snapshot.update.length);
    if (sha256(snapshot.update) !== snapshot.sha256) {
      throw new ToolFailure("The stored snapshot failed integrity verification.", "document_snapshot_integrity_failed");
    }
    return { revision: snapshot.revision, update: Buffer.from(snapshot.update) };
  }
}

function assertSize(size: number) {
  if (size <= 0 || size > MAX_DOCUMENT_SNAPSHOT_BYTES) {
    throw new ToolFailure("The document snapshot exceeds the supported size or is empty.", "document_snapshot_size");
  }
}

function unsupported() {
  return new ToolFailure(
    "The document contains native state this snapshot tool cannot faithfully restore.",
    "document_snapshot_unsupported",
  );
}

export function decodeDocumentSnapshotBase64(snapshot: string): Buffer {
  if (snapshot.length > 4 * Math.ceil(MAX_DOCUMENT_SNAPSHOT_BYTES / 3)) assertSize(MAX_DOCUMENT_SNAPSHOT_BYTES + 1);
  const bytes = Buffer.from(snapshot, "base64");
  assertSize(bytes.length);
  if (bytes.toString("base64") !== snapshot) throw unsupported();
  return bytes;
}

function assertNativeBlockGraph(blocks: Y.Map<unknown>): void {
  const childrenById = new Map<string, string[]>();
  const owned = new Set<string>();
  let pageId: string | undefined;
  for (const [id, block] of blocks) {
    if (!(block instanceof Y.Map) || block.get("sys:id") !== id || typeof block.get("sys:flavour") !== "string") {
      throw unsupported();
    }
    if (block.get("sys:flavour") === "affine:page") {
      if (pageId !== undefined) throw unsupported();
      pageId = id;
    }
    const value = block.get("sys:children");
    const children = value instanceof Y.Array ? value.toArray() : value ?? [];
    if (!Array.isArray(children)) throw unsupported();
    const ids = children.flat();
    for (const child of ids) {
      if (typeof child !== "string" || !blocks.has(child) || owned.has(child)) throw unsupported();
      owned.add(child);
    }
    childrenById.set(id, ids);
  }
  if (pageId === undefined || owned.has(pageId)) throw unsupported();

  // Disconnected blocks are possible in existing pages. Every component must
  // still have a root; otherwise a snapshot could restore a child cycle.
  const pending = [...childrenById.keys()].filter(id => !owned.has(id)).map(id => ({ id, depth: 0 }));
  let visited = 0;
  while (pending.length) {
    const { id, depth } = pending.pop()!;
    if (depth > MAX_STRUCTURE_DEPTH) throw unsupported();
    visited++;
    for (const child of childrenById.get(id)!) pending.push({ id: child, depth: depth + 1 });
  }
  if (visited !== childrenById.size) throw unsupported();
}

export function loadSnapshotDocument(update: Uint8Array): Y.Doc {
  assertSize(update.length);
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, update);
    if (doc.store.pendingStructs || doc.store.pendingDs || doc.share.size !== 1 || !doc.share.has("blocks")) {
      throw unsupported();
    }
    const blocks = doc.getMap("blocks");
    if (blocks._start !== null) throw unsupported();
    assertNativeBlockGraph(blocks);
    documentContent(doc);
    return doc;
  } catch {
    doc.destroy();
    throw unsupported();
  }
}

function supportedKey(key: string) {
  return key !== "__proto__" && key !== "prototype" && key !== "constructor";
}

type TreeBudget = { remaining: number };

function describeValue(value: unknown, budget: TreeBudget, depth = 0): unknown {
  if (--budget.remaining < 0 || depth > MAX_STRUCTURE_DEPTH) throw unsupported();
  const describe = (item: unknown) => describeValue(item, budget, depth + 1);
  if (value instanceof Y.Map) {
    const entries = [...value].map(([key, item]) => {
      if (!supportedKey(key)) throw unsupported();
      return [key, describe(item)] as const;
    });
    return ["map", Object.fromEntries(entries)];
  }
  if (value instanceof Y.Array) return ["array", value.toArray().map(describe)];
  // Subclasses (XML text) carry their own structure.
  if (value instanceof Y.Text && value.constructor === Y.Text) {
    if (Object.keys(value.getAttributes()).length > 0) throw unsupported();
    const delta = value.toDelta();
    if (delta.some((item: { insert?: unknown }) => typeof item.insert !== "string")) throw unsupported();
    return ["text", describe(delta)];
  }
  if (Array.isArray(value)) return ["json-array", value.map(describe)];
  if (typeof value === "object" && value !== null && [Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    const entries = Object.entries(value).map(([key, item]) => {
      if (!supportedKey(key)) throw unsupported();
      return [key, describe(item)];
    });
    // Relative Yjs positions are references to causal structs. Recreating a value
    // with its native BlockSuite ID cannot recreate a deleted Yjs struct ID.
    if (Object.hasOwn(value, "assoc") && ["item", "type", "tname"].some(key => Object.hasOwn(value, key))) {
      throw unsupported();
    }
    return ["object", Object.fromEntries(entries)];
  }
  if (value === null || ["boolean", "string", "undefined"].includes(typeof value)) return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  throw unsupported();
}

function documentContent(doc: Y.Doc) {
  return describeValue(doc.getMap("blocks"), { remaining: MAX_STRUCTURE_VALUES });
}

function sameValue(a: unknown, b: unknown) {
  if (a === b) return true;
  const budget = { remaining: MAX_STRUCTURE_VALUES * 2 };
  return isDeepStrictEqual(describeValue(a, budget), describeValue(b, budget));
}

/** Copy an already validated BlockSuite value without reusing integrated Yjs types. */
function copyValue(value: unknown): unknown {
  if (value instanceof Y.Map) {
    const result = new Y.Map();
    for (const [key, child] of value) result.set(key, copyValue(child));
    return result;
  }
  if (value instanceof Y.Array) {
    const result = new Y.Array();
    result.insert(0, value.toArray().map(copyValue));
    return result;
  }
  if (value instanceof Y.Text) {
    const result = new Y.Text();
    result.applyDelta(value.toDelta());
    return result;
  }
  return structuredClone(value);
}

function reconcileMap(target: Y.Map<unknown>, source: Y.Map<unknown>) {
  for (const key of target.keys()) {
    if (!source.has(key)) target.delete(key);
  }
  for (const [key, next] of source) {
    const current = target.get(key);
    if (current instanceof Y.Map && next instanceof Y.Map) {
      reconcileMap(current, next);
    } else if (current instanceof Y.Array && next instanceof Y.Array) {
      reconcileArray(current, next);
    } else if (current instanceof Y.Text && next instanceof Y.Text) {
      if (!sameValue(current, next)) {
        current.delete(0, current.length);
        current.applyDelta(next.toDelta());
      }
    } else if (!target.has(key) || !sameValue(current, next)) {
      target.set(key, copyValue(next));
    }
  }
}

function reconcileArray(target: Y.Array<unknown>, source: Y.Array<unknown>) {
  const current = target.toArray();
  const next = source.toArray();
  const commonLength = Math.min(current.length, next.length);
  let left = 0;
  while (left < commonLength && sameValue(current[left], next[left])) left++;
  let right = 0;
  while (left + right < commonLength &&
      sameValue(current[current.length - right - 1], next[next.length - right - 1])) right++;
  const remove = current.length - left - right;
  const insert = next.slice(left, next.length - right);
  if (remove > 0) target.delete(left, remove);
  if (insert.length > 0) target.insert(left, insert.map(copyValue));
}

export function assertNativeSnapshotContent(actual: Y.Doc, expected: Y.Doc): void {
  if (!isDeepStrictEqual(documentContent(actual), documentContent(expected))) {
    throw new ToolFailure("The native document did not match its expected snapshot.", "document_snapshot_content_mismatch");
  }
}

export function stageNativeSnapshotRevert(current: Y.Doc, source: Y.Doc): Uint8Array | undefined {
  const clocks = Y.decodeStateVector(Y.encodeStateVector(current));
  for (const [client, clock] of Y.decodeStateVector(Y.encodeStateVector(source))) {
    if ((clocks.get(client) ?? 0) < clock) {
      throw new ToolFailure(
        "The current document lineage does not contain the captured snapshot history.",
        "document_snapshot_lineage_mismatch",
      );
    }
  }
  const capture = captureDocUpdate(current);
  try {
    current.transact(() => reconcileMap(current.getMap("blocks"), source.getMap("blocks")));
    assertNativeSnapshotContent(current, source);
    if (!capture.hasChanges) return;
    const result = capture.finish();
    assertSize(result.length);
    return result;
  } finally {
    capture.dispose();
  }
}
