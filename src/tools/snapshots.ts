import { createHash, randomUUID } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod/v3";
import type { ConnectionAuth, GraphQLClient } from "../graphqlClient.js";
import {
  assertNativeSnapshotContent, decodeDocumentSnapshotBase64, DocumentSnapshotStore,
  loadSnapshotDocument, stageNativeSnapshotRevert, type DocumentSnapshotIdentity,
} from "../documentSnapshot.js";
import { staleDocumentRevision } from "../toolCoordination.js";
import { documentRevision } from "../util/documentRevision.js";
import { requireMatchingConfirmation } from "../util/inputSchemas.js";
import { text, ToolFailure } from "../util/mcp.js";
import { assertRevertBlobsAvailable } from "../workspaceBackupBlobs.js";
import {
  assertLifecycleWritable, assertSyncWritable, connectWorkspaceSocket, getWorkspaceLifecycleDoc, joinWorkspace, loadDoc,
  loadDocForLifecycleVerification, pushPageDocUpdate, usesWorkspaceLifecycle, wsUrlFromGraphQLEndpoint,
  type WorkspaceSocket,
} from "../ws.js";
import * as Y from "yjs";

const store = new DocumentSnapshotStore();
function snapshotResult(payload: Record<string, unknown>) {
  const result = text(payload);
  return { ...result, structuredContent: result.structuredContent as Record<string, unknown> };
}

function staleRevision(workspaceId: string, docId: string, expected: string, actual: string) {
  const result = staleDocumentRevision(workspaceId, docId, expected, actual);
  return { ...result, structuredContent: result.structuredContent as Record<string, unknown> };
}

const targetSchema = {
  workspaceId: z.string().min(1).max(128).optional(),
  docId: z.string().min(1).max(128),
};

function activeDocumentRequired() {
  return new ToolFailure("AFFiNE did not confirm an active document for this ID.", "document_not_active");
}

async function assertActiveDocument(socket: WorkspaceSocket, workspaceId: string, docId: string) {
  const lifecycle = usesWorkspaceLifecycle(socket);
  if (lifecycle) {
    const entry = await getWorkspaceLifecycleDoc(socket, workspaceId, docId);
    if (!entry || entry.lifecycle !== null) throw activeDocumentRequired();
  }

  // Use the same registration bit as read_doc and get_doc_revision. On
  // protocol 2 the lifecycle inventory is authoritative for active status.
  const snapshot = await loadDoc(socket, workspaceId, workspaceId);
  if (typeof snapshot.missing !== "string") {
    if (lifecycle && snapshot.notFound === true) return false;
    throw activeDocumentRequired();
  }
  const workspace = new Y.Doc();
  try {
    Y.applyUpdate(workspace, Buffer.from(snapshot.missing, "base64"));
    if (workspace.store.pendingStructs || workspace.store.pendingDs) throw activeDocumentRequired();
    const pages = workspace.getMap("meta").get("pages");
    if (!(pages instanceof Y.Array)) {
      if (lifecycle && pages == null) return false;
      throw activeDocumentRequired();
    }
    const matches = pages.toArray().filter(page => page instanceof Y.Map && page.get("id") === docId);
    if (matches.length > 1) throw activeDocumentRequired();
    if (lifecycle) return matches.length === 1;
    if (matches.length !== 1) throw activeDocumentRequired();
    const page = matches[0];
    const inTrash = page.get("inTrash");
    const trash = page.get("trash");
    const trashDate = page.get("trashDate");
    if (inTrash === true || trash === true || (typeof trashDate === "number" && trashDate > 0)) {
      throw activeDocumentRequired();
    }
    return true;
  } finally {
    workspace.destroy();
  }
}

async function readNativeDocument(socket: WorkspaceSocket, workspaceId: string, docId: string, registered: boolean, verifying = false) {
  const snapshot = verifying
    ? await loadDocForLifecycleVerification(socket, workspaceId, docId)
    : await loadDoc(socket, workspaceId, docId);
  if (typeof snapshot.missing !== "string") {
    throw new ToolFailure("AFFiNE did not return a complete document snapshot.", "document_snapshot_unavailable");
  }
  const update = decodeDocumentSnapshotBase64(snapshot.missing);
  const doc = loadSnapshotDocument(update);
  return { update, doc, revision: documentRevision(doc, registered) };
}

function snapshotIdentity(
  auth: ConnectionAuth, scope: string, workspaceId: string, docId: string,
): DocumentSnapshotIdentity {
  const endpoint = new URL(auth.endpoint).href;
  const scopeDigest = createHash("sha256").update(JSON.stringify([scope, auth.bearer, auth.cookie])).digest("hex");
  return { endpoint, scope: scopeDigest, workspaceId, docId };
}

export function registerSnapshotTools(
  server: McpServer,
  gql: GraphQLClient,
  defaults: { workspaceId?: string; scope?: string },
) {
  const fallbackScope = randomUUID();
  async function withActiveDocument<T>(
    input: { workspaceId?: string; docId: string },
    sessionId: string | undefined,
    run: (socket: WorkspaceSocket, identity: DocumentSnapshotIdentity, registered: boolean) => Promise<T>,
  ): Promise<T> {
    const workspaceId = input.workspaceId || defaults.workspaceId;
    if (!workspaceId) throw new Error("workspaceId required (or set AFFINE_WORKSPACE_ID)");
    if (input.docId === workspaceId) {
      throw new ToolFailure("Snapshots require a page document, not a workspace root.", "document_snapshot_unsupported");
    }
    const auth = await gql.getConnectionAuth();
    const identity = snapshotIdentity(auth, defaults.scope ?? sessionId ?? fallbackScope, workspaceId, input.docId);
    const socket = await connectWorkspaceSocket(wsUrlFromGraphQLEndpoint(auth.endpoint), auth.cookie, auth.bearer);
    try {
      await joinWorkspace(socket, workspaceId);
      const registered = await assertActiveDocument(socket, workspaceId, input.docId);
      return await run(socket, identity, registered);
    } finally {
      socket.disconnect();
    }
  }

  server.registerTool(
    "create_doc_snapshot",
    {
      title: "Create Document Snapshot",
      description: "Keep a temporary native snapshot of one active AFFiNE page. Returns a local opaque snapshot ID and the captured document revision.",
      inputSchema: targetSchema,
      annotations: { readOnlyHint: true, idempotentHint: false },
    },
    async (input, extra) => withActiveDocument(input, extra.sessionId, async (socket, identity, registered) => {
      const { workspaceId, docId } = identity;
      const current = await readNativeDocument(socket, workspaceId, docId, registered);
      try {
        return snapshotResult({ ok: true, workspaceId, docId, ...store.create(identity, current.update, current.revision) });
      } finally {
        current.doc.destroy();
      }
    }),
  );

  server.registerTool(
    "revert_doc_snapshot",
    {
      title: "Revert Document to Snapshot",
      description: "Preview or revert one active AFFiNE page using a snapshot from this actor's MCP server. Requires the current document revision and any previously removed attachments to remain readable. Writes require dryRun=false and confirmDocId matching docId.",
      inputSchema: {
        ...targetSchema,
        snapshotId: z.string().uuid(),
        expectedRevision: z.string().regex(/^[a-f0-9]{64}$/),
        dryRun: z.boolean().default(true).optional(),
        confirmDocId: z.string().min(1).max(128).optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    },
    async (input, extra) => {
      const dryRun = input.dryRun !== false;
      if (!dryRun) requireMatchingConfirmation("revert_doc_snapshot", input.docId, input.confirmDocId);
      return withActiveDocument(input, extra.sessionId, async (socket, identity, registered) => {
        const { workspaceId, docId } = identity;
        const stored = store.load(identity, input.snapshotId);
        const source = loadSnapshotDocument(stored.update);
        try {
          if (documentRevision(source, true) !== stored.revision && documentRevision(source, false) !== stored.revision) {
            throw new ToolFailure("The recorded revision did not match the stored snapshot.", "document_snapshot_integrity_failed");
          }
          const current = await readNativeDocument(socket, workspaceId, docId, registered);
          try {
            if (current.revision !== input.expectedRevision) {
              return staleRevision(workspaceId, docId, input.expectedRevision, current.revision);
            }
            await assertRevertBlobsAvailable(gql, workspaceId, docId, source, current.doc);
            const delta = stageNativeSnapshotRevert(current.doc, source);
            const result = {
              ok: true, workspaceId, docId, snapshotId: input.snapshotId,
              revision: current.revision, snapshotRevision: stored.revision, changed: delta !== undefined,
            };
            if (dryRun) return snapshotResult({ ...result, status: "preview" });
            if (!delta) return snapshotResult({ ...result, status: "unchanged" });

            if (usesWorkspaceLifecycle(socket)) assertLifecycleWritable(socket);
            else assertSyncWritable(socket);
            // Recheck the authoritative revision immediately before dispatch. AFFiNE
            // does not expose an atomic revision precondition on socket updates.
            const latestRegistered = await assertActiveDocument(socket, workspaceId, docId);
            const latest = await readNativeDocument(socket, workspaceId, docId, latestRegistered);
            latest.doc.destroy();
            if (latest.revision !== input.expectedRevision) {
              return staleRevision(workspaceId, docId, input.expectedRevision, latest.revision);
            }

            await pushPageDocUpdate(socket, workspaceId, docId, Buffer.from(delta).toString("base64"), {
              requireAcknowledgement: true, requireTimestampAcknowledgement: true,
            });
            try {
              const observedRegistered = await assertActiveDocument(socket, workspaceId, docId);
              const observed = await readNativeDocument(socket, workspaceId, docId, observedRegistered, true);
              try {
                assertNativeSnapshotContent(observed.doc, source);
                return snapshotResult({ ...result, status: "reverted", revision: observed.revision });
              } finally {
                observed.doc.destroy();
              }
            } catch {
              throw new ToolFailure(
                "The write was acknowledged but the resulting content could not be verified.",
                "document_snapshot_revert_unconfirmed",
                "Read the document and inspect the resulting content before retrying.",
              );
            }
          } finally {
            current.doc.destroy();
          }
        } finally {
          source.destroy();
        }
      });
    },
  );
}
