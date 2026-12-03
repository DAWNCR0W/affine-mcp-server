import { createHash } from "node:crypto";
import * as Y from "yjs";

function orderPlainObjectKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(orderPlainObjectKeys);
  if (value === null || typeof value !== "object") return value;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return value;
  const record = value as Record<string, unknown>;
  return Object.fromEntries(Object.keys(record).sort().map(key => [key, orderPlainObjectKeys(record[key])]));
}

function createRevisionEncoder(): Y.UpdateEncoderV1 {
  // Yjs checks the exact constructor when merging pending structs or deletes.
  const encoder = new Y.UpdateEncoderV1();
  const writeAny = encoder.writeAny.bind(encoder);
  const writeJSON = encoder.writeJSON.bind(encoder);
  encoder.writeAny = value => writeAny(orderPlainObjectKeys(value));
  encoder.writeJSON = value => writeJSON(orderPlainObjectKeys(value));
  return encoder;
}

function revisionHash(update: Uint8Array, registered: boolean): string {
  return createHash("sha256")
    .update(registered ? "registered\0" : "unregistered\0")
    .update(update).digest("hex");
}

/** Keep causal structs, deletes and registration. Yrs may reorder JSON object keys on each read. */
export function documentRevision(doc: Y.Doc, registered = true): string {
  return revisionHash(Y.encodeStateAsUpdateV2(doc, undefined, createRevisionEncoder()), registered);
}

/** Accept revisions from older clients only when the current full snapshot matches. */
export function matchesLegacyDocumentRevision(doc: Y.Doc, registered: boolean | undefined, expected: string): boolean {
  return revisionHash(Y.encodeStateAsUpdate(doc), registered ?? true) === expected;
}

/** Match a fresh read, which coalesces adjacent Yjs garbage-collection structs. */
export function documentMutationRevision(doc: Y.Doc, registered = true): string {
  const snapshot = new Y.Doc();
  try {
    Y.applyUpdate(snapshot, Y.encodeStateAsUpdate(doc));
    return documentRevision(snapshot, registered);
  } finally {
    snapshot.destroy();
  }
}

export function isDocumentRegistered(workspaceDoc: Y.Doc, docId: string): boolean {
  const pages = workspaceDoc.getMap("meta").get("pages");
  return pages instanceof Y.Array && pages.toArray().some(
    page => page instanceof Y.Map && page.get("id") === docId,
  );
}
