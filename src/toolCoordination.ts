import { z, type ZodRawShape } from "zod/v3";
import * as Y from "yjs";
import type { GraphQLClient } from "./graphqlClient.js";
import { toolAnnotationsFor, type ToolName } from "./toolSurface.js";
import { applyReadableDocumentUpdate } from "./util/docUpdate.js";
import { documentRevision, isDocumentRegistered } from "./util/documentRevision.js";
import { DocumentMutation, documentRevisionUnavailable, runDocumentMutation } from "./util/documentMutation.js";
import { text, toolError, ToolFailure } from "./util/mcp.js";
import { writeCoordinator, WriteCoordinatorError } from "./util/writeCoordinator.js";
import { markWriteNotApplied, writeNotApplied } from "./util/writeOutcome.js";
import { assertToolSyncWritable, connectWorkspaceSocket, joinWorkspace, loadDoc, wsUrlFromGraphQLEndpoint } from "./ws.js";

type Handler = (args: Record<string, any>, extra: any) => Promise<any>;

// Workspace metadata, properties, and GraphQL mutations need their own revision
// contract; a page-content token must not imply protection for those resources.
const DOCUMENT_CONTENT_MUTATIONS = new Set<ToolName>([
  "add_database_column", "add_database_row", "add_database_rows", "add_database_view", "add_mindmap_node", "add_surface_element", "add_surface_elements",
  "upsert_database_rows", "import_database_csv",
  "append_block", "append_markdown", "append_semantic_section", "compose_database_from_intent",
  "create_mindmap", "delete_block", "delete_database_row", "delete_doc", "delete_surface_element", "edit_block_text",
  "delete_database_column", "update_database_column", "update_database_view",
  "move_block", "reparent_mindmap_node", "replace_doc_with_markdown", "set_mindmap_layout",
  "set_mindmap_lock", "set_mindmap_style", "update_block", "update_blocks", "update_database_row", "update_database_rows", "update_doc_title",
  "update_edgeless_block", "update_frame_children", "update_mindmap_node", "update_surface_element", "update_surface_elements",
  "add_table_rows", "update_table_cell", "update_table_column_widths",
  "delete_table_column", "delete_table_row", "insert_table_column",
]);
const ROW_SYNC_TOOLS = new Set(["upsert_database_rows", "import_database_csv"]);
const CANVAS_PLAN_TOOLS = new Set(["auto_layout_canvas", "mermaid_to_canvas"]);

/** Check revision inputs before reserving a durable operation or dispatching a write. */
export function requiredApplyRevision(name: string, args: Record<string, unknown>): ToolFailure | undefined {
  if (args.expectedRevision) return;
  if (ROW_SYNC_TOOLS.has(name) && args.dryRun === false) {
    return new ToolFailure("Run a dry run first and supply its expectedRevision before synchronizing rows.", "invalid_arguments");
  }
  if (CANVAS_PLAN_TOOLS.has(name) && args.mode === "apply") {
    return new ToolFailure(
      "A matching expectedRevision is required to apply a diagram plan.",
      "invalid_arguments",
      "Preview the operation first and reuse its revision when applying with the same inputs.",
    );
  }
}

export async function currentDocumentRevision(gql: GraphQLClient, workspaceId: string, docId: string) {
  const { endpoint, cookie, bearer } = await gql.getConnectionAuth();
  const socket = await connectWorkspaceSocket(wsUrlFromGraphQLEndpoint(endpoint), cookie, bearer);
  const doc = new Y.Doc();
  const workspaceDoc = new Y.Doc();
  try {
    await joinWorkspace(socket, workspaceId);
    const workspaceSnapshot = await loadDoc(socket, workspaceId, workspaceId);
    if (workspaceSnapshot.missing) applyReadableDocumentUpdate(workspaceDoc, workspaceSnapshot.missing);
    const snapshot = await loadDoc(socket, workspaceId, docId);
    if (!snapshot.missing) return null;
    applyReadableDocumentUpdate(doc, snapshot.missing);
    return documentRevision(doc, isDocumentRegistered(workspaceDoc, docId));
  } finally {
    doc.destroy();
    workspaceDoc.destroy();
    socket.disconnect();
  }
}

export function staleDocumentRevision(
  workspaceId: string,
  docId: string,
  expectedRevision: string,
  currentRevision: string | null,
) {
  return writeNotApplied("Document content changed. Read it again and reconcile your edit before retrying.", {
    code: "STALE_DOCUMENT_REVISION",
    retryable: false,
    details: { workspaceId, docId, expectedRevision, currentRevision },
  });
}

/** Coordinate whole tool calls across every session served by this process. */
export function coordinateTool(
  name: string,
  inputSchema: ZodRawShape,
  handler: Handler,
  context: { gql: GraphQLClient; endpoint: string; workspaceId?: string },
) {
  const write = !toolAnnotationsFor(name).readOnlyHint;
  if (!write && name !== "read_doc" && name !== "get_doc_revision" && name !== "find_blocks") return { inputSchema, handler };
  const supportsRevision = DOCUMENT_CONTENT_MUTATIONS.has(name as ToolName) && Object.hasOwn(inputSchema, "docId");
  const schema = supportsRevision ? {
    ...inputSchema,
    expectedRevision: z.string().regex(/^[a-f0-9]{64}$/).optional().describe(
      "Optional revision from read_doc, find_blocks, get_doc_revision, or a prior document content mutation. Reject stale content before writing. " +
      "Covers document content, not workspace metadata; requires all writers to share one MCP server.",
    ),
  } : inputSchema;

  return {
    inputSchema: schema,
    handler: async (args: Record<string, any>, extra: any) => {
      const preflightFailure = requiredApplyRevision(name, args);
      if (preflightFailure) return toolError(preflightFailure);
      const preview = (ROW_SYNC_TOOLS.has(name) || name === "revert_doc_snapshot" || name === "restore_workspace_backup") ? args.dryRun !== false
        : CANVAS_PLAN_TOOLS.has(name) && args.mode !== "apply";
      if (write && !preview) {
        try {
          assertToolSyncWritable(name);
        } catch (error) {
          if (error instanceof ToolFailure) throw markWriteNotApplied(error);
          throw error;
        }
      }
      // Workspace administrative tools use id, not workspaceId.
      const workspaceId = name === "update_workspace" || name === "delete_workspace"
        ? args.id
        : args.workspaceId || context.workspaceId;
      // ponytail: workspace-wide serialization also covers metadata and composite
      // operations. Ordered multi-document locks can improve throughput later.
      const scope = JSON.stringify([new URL(context.endpoint).origin, workspaceId ?? null]);
      try {
        return await writeCoordinator.run(scope, async () => {
          if (!workspaceId && supportsRevision && args.expectedRevision !== undefined) {
            return writeNotApplied("workspaceId is required", { code: "invalid_arguments" });
          }
          if (!supportsRevision || !workspaceId || name === "update_block" || name === "update_blocks") {
            return handler(args, extra);
          }
          const mutation = new DocumentMutation(workspaceId, args.docId, args.expectedRevision);
          try {
            const result = await runDocumentMutation(mutation, () => handler(args, extra));
            if (mutation.conflict) {
              return staleDocumentRevision(workspaceId, args.docId, args.expectedRevision, mutation.conflict.currentRevision);
            }
            const payload = result?.structuredContent;
            if (!payload || result.isError || payload.ok === false || payload.success === false ||
              ["partial", "failed", "not_applied"].includes(payload.status)) {
              return result;
            }
            const revision = name === "delete_doc"
              ? (payload.contentAbsenceVerified === true ? null : undefined)
              : mutation.revision;
            if (revision === undefined) throw documentRevisionUnavailable(args.docId);
            return { ...result, ...text({ ...payload, revision }) };
          } catch (error) {
            if (mutation.conflict) {
              return staleDocumentRevision(workspaceId, args.docId, args.expectedRevision, mutation.conflict.currentRevision);
            }
            throw error;
          } finally {
            mutation.destroy();
          }
        }, extra?.signal);
      } catch (error) {
        if (error instanceof WriteCoordinatorError) {
          return writeNotApplied(error, { code: error.code, retryable: error.retryable });
        }
        throw error;
      }
    },
  };
}
