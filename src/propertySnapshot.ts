import * as Y from "yjs";
import { ToolFailure } from "./util/mcp.js";

export function incompleteSnapshot(guid: string) {
  return new ToolFailure(
    `AFFiNE did not return a complete snapshot for ${guid}.`,
    "doc_property_snapshot_unconfirmed",
    guid.endsWith("$docProperties") && guid !== "db$docProperties"
      ? "Check sync and permissions. For pre-3.8.4 writes, preview with affine-mcp repair-doc-properties --workspace-id <id>. Review changes before applying."
      : "Check workspace sync and permissions. Do not write to an incomplete table.",
  );
}

export function checkSnapshot(doc: Y.Doc, guid: string) {
  if (doc.store.pendingStructs || doc.store.pendingDs) throw incompleteSnapshot(guid);
}

export function applySnapshot(doc: Y.Doc, guid: string, base64: string) {
  try {
    const arr = Buffer.from(base64, "base64");
    if (arr.toString("base64") !== base64) throw incompleteSnapshot(guid);
    // readUpdate exposes the decoder position, so an empty update followed by
    // trailing or truncated data cannot pass as a complete property table.
    const decoder = { arr, pos: 0 };
    Y.readUpdate(decoder, doc);
    if (decoder.pos !== arr.length) throw incompleteSnapshot(guid);
  } catch {
    throw incompleteSnapshot(guid);
  }
}

/**
 * Pre-3.8.4 writers used a fresh Y.Doc for each edit, writing the row id
 * first, then a custom value. AFFiNE can overwrite that id in the scoped
 * table while its predecessor exists only in the unscoped one.
 *
 * Reconstruct only missing, already deleted map entries. Never merge the
 * legacy table or its delete set into the native one. This also handles a
 * chain of earlier id assignments without copying any live property values.
 */
export function recoverPropertyDependencies(doc: Y.Doc, guid: string, legacyBase64: string): Uint8Array {
  if (!doc.store.pendingDs) throw incompleteSnapshot(guid);
  const legacy = new Y.Doc({ gc: false });
  const patch = new Y.Doc();
  try {
    applySnapshot(legacy, "db$docProperties", legacyBase64);
    checkSnapshot(legacy, "db$docProperties");
    const deleted = Y.decodeUpdateV2(doc.store.pendingDs).ds;
    const pending = doc.store.pendingStructs && Y.parseUpdateMetaV2(doc.store.pendingStructs.update).from;
    const prefixes = new Map<number, number>();
    const tombstones = Y.createDeleteSet();
    const required: Y.ID[] = [];
    for (const [client, ranges] of deleted.clients) {
      // Repeated edits delete earlier native writes that are still pending.
      // Restore only the prefix before those writes. The final snapshot
      // check still rejects any gaps when Yjs replays the native history.
      const nativeStart = pending?.get(client) ?? Infinity;
      for (const { clock, len } of ranges) {
        const end = Math.min(clock + len, nativeStart);
        if (clock < end) required.push(Y.createID(client, end - 1));
      }
    }

    while (required.length) {
      const { client, clock } = required.pop()!;
      const from = prefixes.get(client) ?? 0;
      if (clock < from) continue;
      // Never replace native history or generate a deletion for a live key.
      if (clock >= (pending?.get(client) ?? Infinity) || clock >= Y.getState(legacy.store, client)) {
        throw incompleteSnapshot(guid);
      }
      const integrated = Y.getState(doc.store, client);
      for (let index = from; index <= clock; index++) {
        const id = Y.createID(client, index);
        const item = Y.getItem(legacy.store, id);
        // A later native edit can depend on the second clock of a writer
        // whose first (id) clock was restored by an earlier repair.
        const alreadyDeleted = index < integrated && Y.getItem(doc.store, id).deleted;
        if (index < integrated && !alreadyDeleted) throw incompleteSnapshot(guid);
        if (!(item instanceof Y.Item) || item.length !== 1 || !(item.parent instanceof Y.AbstractType)
          || item.parent.parent !== null || !(item.parentSub === "id" || item.parentSub?.startsWith("custom:"))
          || !(alreadyDeleted || item.deleted || Y.isDeleted(deleted, id))) throw incompleteSnapshot(guid);
        if (item.origin) required.push(item.origin);
        if (item.rightOrigin) required.push(item.rightOrigin);
      }
      prefixes.set(client, clock + 1);
      tombstones.clients.set(client, [{ clock: 0, len: clock + 1 }]);
    }
    Y.createDocFromSnapshot(legacy, Y.createSnapshot(tombstones, prefixes), patch);
    checkSnapshot(patch, guid);
    const update = Y.encodeStateAsUpdate(patch);
    Y.applyUpdate(doc, update);
    checkSnapshot(doc, guid);
    return update;
  } catch {
    throw incompleteSnapshot(guid);
  } finally {
    patch.destroy();
    legacy.destroy();
  }
}
