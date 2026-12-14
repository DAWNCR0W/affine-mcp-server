import * as Y from "yjs";
import {
  applyWorkspaceDocLifecycle,
  assertLifecycleWritable,
  getWorkspaceLifecycleDoc,
  isDeniedDocumentRead,
  isExplicitDocumentTombstone,
  loadDoc,
  loadDocForLifecycleVerification,
  pushProtocol2NewDocument,
  type WorkspaceSocket,
} from "./ws.js";
import { receipt, toolError, ToolFailure } from "./util/mcp.js";
import { DocumentCreationError } from "./util/mutationSafety.js";

export function snapshotContainsInitialDocumentUpdate(snapshot: string, initialUpdate: Uint8Array): boolean {
  const observedUpdate = Buffer.from(snapshot, "base64");
  const expected = Y.decodeStateVector(Y.encodeStateVectorFromUpdate(initialUpdate));
  const actual = Y.decodeStateVector(Y.encodeStateVectorFromUpdate(observedUpdate));
  if (!expected.size || ![...expected].every(([clientId, clock]) => (actual.get(clientId) ?? 0) >= clock)) return false;

  // Yjs retains clocks for deleted structs. They establish that the create
  // reached the server, but only a complete snapshot with its live page root
  // can confirm that the caller has a usable new document.
  const initial = new Y.Doc();
  const observed = new Y.Doc();
  try {
    Y.applyUpdate(initial, initialUpdate);
    Y.applyUpdate(observed, observedUpdate);
    if (observed.store.pendingStructs || observed.store.pendingDs) return false;
    const pageRoots = (doc: Y.Doc) => [...doc.getMap("blocks")].filter(([, block]) =>
      block instanceof Y.Map && block.get("sys:flavour") === "affine:page",
    ).map(([id]) => id);
    const expectedRoots = pageRoots(initial);
    const observedRoots = pageRoots(observed);
    return expectedRoots.length === 1 && observedRoots.length === 1 && expectedRoots[0] === observedRoots[0];
  } finally {
    initial.destroy();
    observed.destroy();
  }
}

export async function createLifecycleDocument(
  socket: WorkspaceSocket,
  workspaceId: string,
  docId: string,
  title: string,
  update: Uint8Array,
): Promise<void> {
  assertLifecycleWritable(socket);
  let cause: unknown;
  try {
    await pushProtocol2NewDocument(socket, workspaceId, docId, Buffer.from(update).toString("base64"));
  } catch (error) {
    if (error instanceof ToolFailure && error.code !== "write_ack_uncertain") throw error;
    cause = error;
  }

  // An uncertain response may follow a successful create. Match the initial
  // Yjs clocks so an unrelated document with the same ID cannot prove success.
  let contentPersisted: boolean | null = null;
  let metadataPersisted: boolean | null = null;
  try {
    const document = await getWorkspaceLifecycleDoc(socket, workspaceId, docId);
    metadataPersisted = document?.lifecycle === null;
    if (metadataPersisted) {
      const snapshot = await loadDoc(socket, workspaceId, docId);
      if (snapshot.notFound) contentPersisted = false;
      if (typeof snapshot.missing === "string") {
        contentPersisted = snapshotContainsInitialDocumentUpdate(snapshot.missing, update) || null;
      }
    }
  } catch (error) {
    cause ??= error;
  }
  if (metadataPersisted === true && contentPersisted === true) return;
  throw new DocumentCreationError({
    workspaceId, docId, title, contentPersisted, metadataPersisted,
    stage: contentPersisted === true ? "metadata" : "content",
    cause: cause ?? "AFFiNE did not confirm the initial content and active lifecycle registration",
  });
}

export async function setLifecycleDocumentTrashState(
  socket: WorkspaceSocket,
  workspaceId: string,
  docId: string,
  inTrash: boolean,
) {
  assertLifecycleWritable(socket);
  const before = await getWorkspaceLifecycleDoc(socket, workspaceId, docId);
  if (!before) {
    throw new ToolFailure("AFFiNE did not confirm a physical document ID for this operation.", "document_not_found");
  }
  const previouslyInTrash = before.lifecycle === "trashed";
  const changed = previouslyInTrash !== inTrash;
  let after = before;
  if (changed) {
    let uncertain: ToolFailure | undefined;
    try {
      await applyWorkspaceDocLifecycle(socket, workspaceId, docId, inTrash ? "trash" : "restore");
    } catch (error) {
      if (!(error instanceof ToolFailure) || error.code !== "write_ack_uncertain") throw error;
      uncertain = error;
    }
    const observed = await getWorkspaceLifecycleDoc(socket, workspaceId, docId).catch(error => {
      throw uncertain ?? error;
    });
    if (!observed || observed.lifecycle !== (inTrash ? "trashed" : null)) {
      throw uncertain ?? new ToolFailure("AFFiNE did not confirm the requested trash state.", "doc_lifecycle_unconfirmed");
    }
    after = observed;
  }
  if (inTrash && after.lifecycleChangedAt === null) {
    throw new ToolFailure("AFFiNE did not confirm the document trash timestamp.", "doc_lifecycle_unconfirmed");
  }
  return receipt(inTrash ? "doc.trash" : "doc.restore", {
    status: inTrash ? changed ? "trashed" : "already_trashed" : changed ? "restored" : "already_active",
    workspaceId, docId, title: null, changed, previouslyInTrash, inTrash,
    trashDate: inTrash ? after.lifecycleChangedAt : null,
    readBackVerified: true,
  });
}

export async function deleteLifecycleDocument(socket: WorkspaceSocket, workspaceId: string, docId: string) {
  assertLifecycleWritable(socket);
  const before = await getWorkspaceLifecycleDoc(socket, workspaceId, docId);
  const beforeContent = before
    ? await loadDoc(socket, workspaceId, docId)
    : await loadDoc(socket, workspaceId, docId).catch(error =>
      isExplicitDocumentTombstone(error) ? { notFound: true as const } : undefined);
  if (!before && (beforeContent?.notFound !== true || "missing" in beforeContent || "state" in beforeContent)) {
    throw new ToolFailure("AFFiNE did not confirm a physical document ID for deletion.", "document_not_found");
  }
  if (!before) {
    return receipt("doc.delete", {
      status: "already_absent", workspaceId, docId, deleted: false, alreadyAbsent: true,
      metadataExisted: false, metadataRemoved: false, contentExisted: false,
      contentDeleted: false, contentDeleteAcknowledged: false, contentAbsenceVerified: true, revision: null,
    });
  }
  if (!beforeContent || !("missing" in beforeContent) || typeof beforeContent.missing !== "string") {
    throw new ToolFailure("AFFiNE did not confirm the document content before deletion.", "doc_content_state_unconfirmed");
  }

  let acknowledged = false;
  let metadataRemoved = false;
  try {
    const acknowledgement = await applyWorkspaceDocLifecycle(socket, workspaceId, docId, "delete");
    acknowledged = acknowledgement.deletedDocIds?.length === 1 && acknowledgement.deletedDocIds[0] === docId;
    const remaining = await getWorkspaceLifecycleDoc(socket, workspaceId, docId);
    metadataRemoved = acknowledged && !remaining;
    // On the two pinned builds the lifecycle transaction removes the physical
    // rows and stores the tombstone before returning deletedDocIds. A fresh
    // subscription may be refused for that exact tombstone (see protocol2.md).
    let absenceEvidence: "doc_not_found" | "lifecycle_commit_and_inventory" | undefined;
    try {
      const snapshot = await loadDocForLifecycleVerification(socket, workspaceId, docId);
      if (snapshot.notFound === true && !("missing" in snapshot) && !("state" in snapshot)) {
        absenceEvidence = "doc_not_found";
      }
    } catch (error) {
      if (isExplicitDocumentTombstone(error)) {
        absenceEvidence = "doc_not_found";
      } else if (metadataRemoved && isDeniedDocumentRead(error, workspaceId, docId)) {
        absenceEvidence = "lifecycle_commit_and_inventory";
      } else {
        throw error;
      }
    }
    if (metadataRemoved && absenceEvidence) {
      return receipt("doc.delete", {
        status: "deleted", workspaceId, docId, deleted: true, alreadyAbsent: false,
        metadataExisted: true, metadataRemoved, contentExisted: true,
        contentDeleted: true, contentDeleteAcknowledged: true, contentAbsenceVerified: true,
        absenceEvidence, revision: null,
      });
    }
    throw new ToolFailure("AFFiNE did not confirm physical content deletion in its lifecycle state.", "doc_lifecycle_unconfirmed");
  } catch (error) {
    return toolError(error, {
      code: "doc_content_delete_failed",
      retryable: false,
      data: {
        kind: "doc.delete", status: acknowledged ? "partial" : "failed", workspaceId, docId,
        deleted: false, alreadyAbsent: false, metadataExisted: true, metadataRemoved,
        contentExisted: true, contentDeleted: false, contentDeleteAcknowledged: acknowledged,
        contentAbsenceVerified: false,
      },
    });
  }
}
