import * as Y from "yjs";

/** A one-shot capture of local transactions made after loading a document. */
export type DocUpdateCapture = {
  readonly hasChanges: boolean;
  finish(): Uint8Array;
  dispose(): void;
};

// A state-vector delta applied without its base may still expose part of the
// document. Using that partial view for a write can overwrite unseen content.
function requireCompleteSnapshot(doc: Y.Doc): void {
  if (doc.store.pendingStructs || doc.store.pendingDs) {
    throw new Error("Cannot edit an incomplete Yjs snapshot. Reload the full document before editing.");
  }
}

/**
 * Capture mutation events, not a state-vector diff. Yjs state vectors describe
 * inserted structs only: encodeStateAsUpdate(doc, vector) also includes every
 * historical deletion in doc. Re-sending that history on each short-lived
 * document load makes a tiny metadata edit grow with the workspace's lifetime.
 *
 * Start after applying the server snapshot and before any local mutation. Keep
 * deletion-only transactions, merge multiple transactions, and never echo an
 * applied remote update. The captured update still requires the loaded base
 * document, exactly as a state-vector delta does; this is not a full snapshot.
 */
export function captureDocUpdate(doc: Y.Doc): DocUpdateCapture {
  requireCompleteSnapshot(doc);
  const updates: Uint8Array[] = [];
  let result: Uint8Array | undefined;
  let disposed = false;
  let hasChanges = false;
  const onUpdate = (update: Uint8Array, _origin: unknown, _doc: Y.Doc, transaction: Y.Transaction) => {
    if (!transaction.local) return;
    hasChanges = true;
    updates.push(update);
  };
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    doc.off("update", onUpdate);
    doc.off("destroy", dispose);
    updates.length = 0;
  };
  doc.on("update", onUpdate);
  doc.on("destroy", dispose);
  return {
    get hasChanges() { return hasChanges; },
    finish() {
      if (result) return result;
      if (disposed) throw new Error("Document update capture was disposed before completion.");
      requireCompleteSnapshot(doc);
      result = updates.length === 1 ? updates[0]! : Y.mergeUpdates(updates);
      dispose();
      return result;
    },
    dispose,
  };
}
