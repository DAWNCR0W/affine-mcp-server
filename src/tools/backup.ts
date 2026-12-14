import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod/v3";
import * as Y from "yjs";
import { decodeDocumentSnapshotBase64, loadSnapshotDocument } from "../documentSnapshot.js";
import type { GraphQLClient } from "../graphqlClient.js";
import {
  applyNativeBackupRestore, planNativeBackupRestore, validateNativeBackupRestoreTargets,
} from "../restoreNative.js";
import { fetchCurrentUserId } from "../util/docCreator.js";
import { requireMatchingConfirmation } from "../util/inputSchemas.js";
import { text, toolError } from "../util/mcp.js";
import {
  BACKUP_MAX_BYTES, BACKUP_MAX_DOCUMENTS, BackupId, WorkspaceBackupBundleSchema, backupFailure,
  canonicalBackupBaseUrl, checkWorkspaceBackupCaptureBudget, describeNativeBackupDocument, makeWorkspaceBackupBundle,
  validateWorkspaceBackupBundle, type WorkspaceBackupBundle, type WorkspaceBackupDocument,
} from "../workspaceBackup.js";
import {
  BackupBlobRestoreFailure, captureBackupBlobs, collectNativeBackupBlobKeys, restoreBackupBlobs, validateBackupBlobs,
  verifyRestoredBackupBlobs,
} from "../workspaceBackupBlobs.js";
import {
  connectWorkspaceSocket, joinWorkspace, listWorkspaceLifecycleDocs, loadDoc, usesWorkspaceLifecycle,
  wsUrlFromGraphQLEndpoint, type WorkspaceSocket,
} from "../ws.js";

const ACTIVE_BLOB_TYPES = new Set([
  "text/html", "application/xhtml+xml", "image/svg+xml", "application/xml", "text/xml",
  "text/javascript", "application/javascript", "text/ecmascript", "application/ecmascript", "application/wasm",
]);

const workspaceIdInput = BackupId.optional().describe("AFFiNE workspace ID. Defaults to the configured workspace.");

function result(data: Record<string, unknown>): CallToolResult {
  return { ...text(data), structuredContent: data };
}

async function withWorkspace<T>(
  gql: GraphQLClient, workspaceId: string, run: (socket: WorkspaceSocket) => Promise<T>,
) {
  const auth = await gql.getConnectionAuth();
  const socket = await connectWorkspaceSocket(wsUrlFromGraphQLEndpoint(auth.endpoint), auth.cookie, auth.bearer);
  try {
    await joinWorkspace(socket, workspaceId);
    return await run(socket);
  } finally {
    socket.disconnect();
  }
}

async function readWorkspaceDocuments(socket: WorkspaceSocket, workspaceId: string) {
  const lifecycle = usesWorkspaceLifecycle(socket);
  const active = lifecycle
    ? new Set((await listWorkspaceLifecycleDocs(socket, workspaceId))
      .filter(doc => doc.lifecycle === null).map(doc => doc.docId))
    : new Set<string>();
  const registered = new Set<string>();
  const rootSnapshot = await loadDoc(socket, workspaceId, workspaceId);
  if (typeof rootSnapshot.missing !== "string") {
    if (lifecycle && rootSnapshot.notFound === true) return { active, registered };
    throw backupFailure("workspace_backup_source_unconfirmed", "AFFiNE did not return workspace page metadata.");
  }

  const root = new Y.Doc();
  try {
    Y.applyUpdate(root, Buffer.from(rootSnapshot.missing, "base64"));
    if (root.store.pendingDs || root.store.pendingStructs) {
      throw backupFailure("workspace_backup_source_unconfirmed", "AFFiNE returned incomplete workspace page metadata.");
    }
    const pages = root.getMap("meta").get("pages");
    if (!(pages instanceof Y.Array)) {
      if (lifecycle && pages == null) return { active, registered };
      throw backupFailure("workspace_backup_source_unconfirmed", "AFFiNE workspace page metadata is unavailable.");
    }
    for (const page of pages.toArray()) {
      if (!(page instanceof Y.Map)) continue;
      const id = page.get("id");
      if (typeof id !== "string") continue;
      if (registered.has(id)) {
        throw backupFailure("workspace_backup_source_unconfirmed", "AFFiNE returned duplicate page registration.");
      }
      registered.add(id);
      if (lifecycle) continue;
      const trashDate = page.get("trashDate");
      if (page.get("inTrash") !== true && page.get("trash") !== true &&
          !(typeof trashDate === "number" && trashDate > 0)) active.add(id);
    }
    return { active, registered };
  } finally {
    root.destroy();
  }
}

function assertOrdinarySourceIds(workspaceId: string, docIds: readonly string[]) {
  if (docIds.includes(workspaceId) || new Set(docIds).size !== docIds.length) {
    throw backupFailure("workspace_backup_invalid_sources", "Select distinct ordinary page IDs in the source workspace.");
  }
}

export function collectSourceBlobKeys(loaded: Y.Doc, blobSources: Map<string, string[]>, docId: string) {
  const anchors = new Set<string>();
  for (const block of loaded.getMap("blocks").values()) {
    if (!(block instanceof Y.Map)) continue;
    const flavour = block.get("sys:flavour");
    const sourceId = block.get("prop:sourceId");
    if ((flavour === "affine:image" || flavour === "affine:attachment") && typeof sourceId === "string") {
      anchors.add(sourceId);
    }
  }
  for (const key of collectNativeBackupBlobKeys(loaded)) {
    const sources = blobSources.get(key);
    if (!sources) blobSources.set(key, [docId]);
    else if (anchors.has(key)) sources.unshift(docId);
    else sources.push(docId);
  }
  if (blobSources.size > 64) {
    throw backupFailure("workspace_backup_size", "A backup can cover at most 64 referenced blobs.");
  }
}

async function captureWorkspaceBackup(gql: GraphQLClient, workspaceId: string, docIds: string[]) {
  assertOrdinarySourceIds(workspaceId, docIds);
  const capture = await withWorkspace(gql, workspaceId, async socket => {
    const { active, registered } = await readWorkspaceDocuments(socket, workspaceId);
    if (docIds.some(id => !active.has(id))) {
      throw backupFailure("workspace_backup_source_unavailable", "The selected pages must be active and readable in the source workspace.");
    }
    const documents: WorkspaceBackupDocument[] = [];
    const blobSources = new Map<string, string[]>();
    let nativeBytes = 0;
    for (const docId of docIds) {
      const snapshot = await loadDoc(socket, workspaceId, docId);
      if (typeof snapshot.missing !== "string") {
        throw backupFailure("workspace_backup_source_unavailable", "AFFiNE did not return a complete snapshot of a selected page.");
      }
      const doc = loadSnapshotDocument(decodeDocumentSnapshotBase64(snapshot.missing));
      try {
        const page = describeNativeBackupDocument(docId, doc, registered.has(docId));
        documents.push(page);
        nativeBytes += Buffer.byteLength(page.nativeBase64, "base64");
        checkWorkspaceBackupCaptureBudget(documents, nativeBytes);
        collectSourceBlobKeys(doc, blobSources, docId);
      } finally {
        doc.destroy();
      }
    }
    return { documents, blobSources, nativeBytes };
  });
  const blobs = await captureBackupBlobs(
    gql, workspaceId, capture.blobSources.keys(), BACKUP_MAX_BYTES - capture.nativeBytes, capture.blobSources,
  );
  return makeWorkspaceBackupBundle(workspaceId, capture.documents, blobs, { sourceBaseUrl: gql.baseUrl });
}

function verifyPortableBundle(
  bundle: WorkspaceBackupBundle, destination?: { workspaceId: string; baseUrl: string },
) {
  const parsed = validateWorkspaceBackupBundle(bundle);
  validateBackupBlobs(bundle.blobs, BACKUP_MAX_BYTES - parsed.nativeBytes);
  if (bundle.blobs.some(blob => ACTIVE_BLOB_TYPES.has(blob.mimeType) || blob.mimeType.endsWith("+xml"))) {
    throw backupFailure(
      "workspace_backup_blob_type",
      "This backup contains a blob media type that can be served as executable or active page content.",
    );
  }
  const sourceBlobDocs = new Map<string, string[]>();
  for (const { update, sourceDocId } of parsed.nativeDocuments) {
    const doc = loadSnapshotDocument(update);
    try {
      collectSourceBlobKeys(doc, sourceBlobDocs, sourceDocId);
    } finally {
      doc.destroy();
    }
  }
  const supplied = new Set(bundle.blobs.map(blob => blob.key));
  if (supplied.size !== sourceBlobDocs.size || [...sourceBlobDocs.keys()].some(key => !supplied.has(key))) {
    throw backupFailure("workspace_backup_blob_manifest", "The included blobs must exactly match the native pages' blob references.");
  }
  // AFFiNE's upload filename is its SHA-256 digest in unpadded base64url.
  // Plan both document and blob references before starting any destination write.
  const expectedBlobKeys = new Map(bundle.blobs.map(blob => [blob.key, Buffer.from(blob.sha256, "hex").toString("base64url")]));
  const plan = planNativeBackupRestore(parsed.nativeDocuments, {
    sourceWorkspaceId: bundle.sourceWorkspaceId,
    sourceBaseUrl: bundle.sourceBaseUrl,
    destinationWorkspaceId: destination?.workspaceId,
    destinationBaseUrl: destination ? canonicalBackupBaseUrl(destination.baseUrl) : undefined,
    blobIdMap: expectedBlobKeys,
  });
  return { ...parsed, plan, sourceBlobDocs, expectedBlobKeys };
}

function summary(bundle: WorkspaceBackupBundle, sizeBytes: number) {
  return {
    sourceWorkspaceId: bundle.sourceWorkspaceId,
    manifestSha256: bundle.manifestSha256,
    documentCount: bundle.documents.length,
    blobCount: bundle.blobs.length,
    sizeBytes,
  };
}

function partialResult(payload: Record<string, unknown>): CallToolResult {
  const failure = toolError("The workspace restore could not be fully verified.", {
    code: "workspace_backup_restore_partial",
    data: { ...payload, status: "partial" },
    retryable: false,
    recoveryGuidance: "Inspect the listed destination pages and blobs before starting another restore.",
  });
  return { ...failure, structuredContent: failure.structuredContent as Record<string, unknown> };
}

export function registerBackupTools(
  server: McpServer,
  gql: GraphQLClient,
  defaults: { workspaceId?: string; scope?: string },
) {
  function resolveWorkspace(input?: string) {
    const id = input || defaults.workspaceId;
    if (!id) throw new Error("workspaceId required (or set AFFINE_WORKSPACE_ID)");
    return BackupId.parse(id);
  }

  server.registerTool(
    "backup_workspace",
    {
      title: "Back Up Selected Workspace Pages",
      description: "Export selected active pages, their native content, referenced blobs and readable Markdown into a bounded portable JSON bundle.",
      inputSchema: { workspaceId: workspaceIdInput, docIds: z.array(BackupId).min(1).max(BACKUP_MAX_DOCUMENTS) },
      annotations: { readOnlyHint: true },
    },
    async input => {
      const workspaceId = resolveWorkspace(input.workspaceId);
      const bundle = await captureWorkspaceBackup(gql, workspaceId, input.docIds);
      const checked = verifyPortableBundle(bundle);
      return result({ ok: true, workspaceId, ...summary(bundle, checked.sizeBytes), bundle });
    },
  );

  server.registerTool(
    "validate_workspace_backup",
    {
      title: "Validate a Workspace Backup",
      description: "Check the bundle's manifest, native pages, references, size limits and blob hashes without reading or writing AFFiNE.",
      inputSchema: { bundle: WorkspaceBackupBundleSchema },
      annotations: { readOnlyHint: true },
    },
    async ({ bundle }) => {
      const checked = verifyPortableBundle(bundle);
      return result({ ok: true, ...summary(bundle, checked.sizeBytes) });
    },
  );

  server.registerTool(
    "restore_workspace_backup",
    {
      title: "Restore Workspace Backup as New Pages",
      description: "Preview or restore a verified backup as new pages with remapped internal document references. Writes require dryRun=false and confirmation of the exact target workspace ID.",
      inputSchema: {
        workspaceId: workspaceIdInput,
        bundle: WorkspaceBackupBundleSchema,
        dryRun: z.boolean().optional(),
        confirmWorkspaceId: BackupId.optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ workspaceId: inputWorkspaceId, bundle, dryRun, confirmWorkspaceId }) => {
      const workspaceId = resolveWorkspace(inputWorkspaceId);
      if (dryRun === false) requireMatchingConfirmation("restore_workspace_backup", workspaceId, confirmWorkspaceId);
      const checked = verifyPortableBundle(bundle, { workspaceId, baseUrl: gql.baseUrl });
      const { plan, sourceBlobDocs, expectedBlobKeys } = checked;
      const response = { workspaceId, ...summary(bundle, checked.sizeBytes), warnings: plan.warnings };

      return withWorkspace(gql, workspaceId, async socket => {
        const plannedDocs = plan.documents.map(({ sourceDocId, docId }) =>
          ({ sourceDocId, docId, status: "planned" as const }));
        if (dryRun !== false) return result({ ok: true, status: "preview", ...response, documents: plannedDocs });

        await validateNativeBackupRestoreTargets(socket, workspaceId, plan);
        const creatorId = usesWorkspaceLifecycle(socket) ? undefined : await fetchCurrentUserId(gql);
        const unattemptedDocs = plannedDocs.map(doc => ({ ...doc, status: "not_attempted" as const }));
        let restoredBlobs: Awaited<ReturnType<typeof restoreBackupBlobs>>;
        try {
          restoredBlobs = await restoreBackupBlobs(gql, workspaceId, bundle.blobs);
        } catch (error) {
          if (error instanceof BackupBlobRestoreFailure) {
            if (!error.writeMayHaveApplied && error.partial.uploaded.length === 0) throw error;
            return partialResult({
              ...response, stage: "blob_upload", documents: unattemptedDocs,
              blobs: error.partial.uploaded, failedSourceBlobKey: error.failedSourceKey, reasonCode: error.reasonCode,
            });
          }
          return partialResult({ ...response, stage: "blob_upload", documents: unattemptedDocs });
        }

        if ([...expectedBlobKeys].some(([source, target]) => restoredBlobs.keyMap.get(source) !== target)) {
          return partialResult({
            ...response, stage: "blob_identity", documents: unattemptedDocs, blobs: restoredBlobs.uploaded,
          });
        }
        let documents: Awaited<ReturnType<typeof applyNativeBackupRestore>>;
        try {
          documents = await applyNativeBackupRestore(socket, workspaceId, plan, creatorId);
        } catch {
          return partialResult({
            // applyNativeBackupRestore surfaces target preflight errors as throws
            // and returns a per-document status once it begins to create pages.
            ...response, stage: "document_preflight", blobs: restoredBlobs.uploaded, documents: unattemptedDocs,
          });
        }
        if (documents.length !== plannedDocs.length || documents.some(doc => doc.status !== "restored")) {
          return partialResult({ ...response, stage: "document_write", documents, blobs: restoredBlobs.uploaded });
        }
        const targetDocs = new Map(documents.map(doc => [doc.sourceDocId, doc.docId]));
        const targetBlobDocs = new Map([...sourceBlobDocs].map(([key, sourceDocIds]) =>
          [key, sourceDocIds.map(sourceDocId => targetDocs.get(sourceDocId)!)]));
        try {
          await verifyRestoredBackupBlobs(gql, workspaceId, bundle.blobs, restoredBlobs, targetBlobDocs);
          return result({ ok: true, status: "restored", ...response, documents, blobs: restoredBlobs.uploaded });
        } catch (error) {
          return partialResult({
            ...response, stage: "blob_verification", documents, blobs: restoredBlobs.uploaded,
            ...(error instanceof BackupBlobRestoreFailure
              ? { reasonCode: error.reasonCode, failedSourceBlobKey: error.failedSourceKey } : {}),
          });
        }
      });
    },
  );
}
