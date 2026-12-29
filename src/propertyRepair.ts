import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import * as Y from "yjs";
import { applySnapshot, checkSnapshot, incompleteSnapshot, recoverPropertyDependencies } from "./propertySnapshot.js";
import { docPropertiesDocId } from "./util/docCreator.js";
import { ToolFailure } from "./util/mcp.js";
import {
  assertSyncWritable, connectWorkspaceSocket, joinWorkspace, loadDoc, pushDocUpdate, wsUrlFromGraphQLEndpoint,
} from "./ws.js";

interface RepairOptions {
  endpoint: string;
  cookie?: string;
  bearer?: string;
  workspaceId: string;
  expectedRevision?: string;
}

// Include built-ins as well as custom fields. Unblocking pending native edits
// can change both, even when the repair itself contains only tombstones.
function rows(doc: Y.Doc) {
  return new Map(Array.from(doc.share.keys(), id => [id, doc.getMap(id).toJSON() as Record<string, unknown>]));
}

function changedValues(before: ReturnType<typeof rows>, after: ReturnType<typeof rows>) {
  const changes = [];
  for (const docId of new Set([...before.keys(), ...after.keys()])) {
    const previous = before.get(docId) ?? {};
    const current = after.get(docId) ?? {};
    for (const key of new Set([...Object.keys(previous), ...Object.keys(current)])) {
      const wasSet = Object.hasOwn(previous, key);
      const isSet = Object.hasOwn(current, key);
      if (wasSet !== isSet || !isDeepStrictEqual(previous[key], current[key])) {
        changes.push({ docId, key, wasSet, before: previous[key], isSet, after: current[key] });
      }
    }
  }
  return changes;
}

/** Operator-only CLI. Normal MCP reads and writes never persist a repair. */
export async function repairDocProperties(options: RepairOptions) {
  const { endpoint, cookie, bearer, workspaceId, expectedRevision } = options;
  const dryRun = expectedRevision === undefined;
  const guid = docPropertiesDocId(workspaceId);
  const socket = await connectWorkspaceSocket(wsUrlFromGraphQLEndpoint(endpoint), cookie, bearer);
  const doc = new Y.Doc();
  try {
    await joinWorkspace(socket, workspaceId);
    if (!dryRun) assertSyncWritable(socket);
    const scoped = await loadDoc(socket, workspaceId, guid);
    if (!scoped.missing || scoped.notFound) throw incompleteSnapshot(guid);
    applySnapshot(doc, guid, scoped.missing);
    if (!(doc.store.pendingStructs || doc.store.pendingDs)) {
      return { workspaceId, dryRun, needsRepair: false, applied: false, changes: [] };
    }
    const legacy = await loadDoc(socket, workspaceId, "db$docProperties");
    if (!legacy.missing || legacy.notFound) throw incompleteSnapshot("db$docProperties");
    const revision = createHash("sha256").update(JSON.stringify([
      endpoint, workspaceId, scoped.missing, legacy.missing,
    ])).digest("hex");
    if (!dryRun && expectedRevision !== revision) {
      throw new ToolFailure("The property repair preview is stale.", "property_repair_stale", "Run a fresh preview.");
    }
    const before = rows(doc);
    const update = recoverPropertyDependencies(doc, guid, legacy.missing);
    const after = rows(doc);
    const changes = changedValues(before, after);
    if (dryRun) return { workspaceId, dryRun, needsRepair: true, revision, changes, applied: false };

    // Check both inputs again immediately before the single push.
    // The server has no compare-and-swap operation, so verify after the push too.
    const currentLegacy = await loadDoc(socket, workspaceId, "db$docProperties");
    const current = await loadDoc(socket, workspaceId, guid);
    if (current.notFound || current.missing !== scoped.missing
      || currentLegacy.notFound || currentLegacy.missing !== legacy.missing) {
      throw new ToolFailure("The property repair preview is stale.", "property_repair_stale", "Run a fresh preview.");
    }
    try {
      await pushDocUpdate(socket, workspaceId, guid, Buffer.from(update).toString("base64"));
    } catch {
      // Uncertain acknowledgement. Reconcile without replaying the update.
    }
    const observed = new Y.Doc();
    try {
      const saved = await loadDoc(socket, workspaceId, guid);
      if (saved.missing && !saved.notFound) {
        applySnapshot(observed, guid, saved.missing);
        checkSnapshot(observed, guid);
        if (Y.snapshotContainsUpdate(Y.snapshot(observed), Y.encodeStateAsUpdate(doc))
          && isDeepStrictEqual(rows(observed), after)) {
          return { workspaceId, dryRun, needsRepair: false, changes, applied: true };
        }
      }
    } catch {
      // A denied or incomplete read cannot confirm the repair.
    } finally {
      observed.destroy();
    }
    throw new ToolFailure("Could not verify the property repair.", "property_repair_unconfirmed",
      "The update may have been saved. Inspect the workspace and run a fresh preview before retrying.");
  } finally {
    doc.destroy();
    socket.disconnect();
  }
}
