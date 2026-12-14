import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod/v3";
import * as Y from "yjs";
import type { GraphQLClient } from "../graphqlClient.js";
import {
  MAX_PATCH_BLOCKS, MAX_PATCH_CHARS, planMarkdownPatch, verifyMarkdownBlocks, writeMarkdownPatch,
} from "../markdownPatch.js";
import { staleDocumentRevision } from "../toolCoordination.js";
import { captureDocUpdate } from "../util/docUpdate.js";
import { documentRevision, isDocumentRegistered } from "../util/documentRevision.js";
import { text, ToolFailure } from "../util/mcp.js";
import { connectWorkspaceSocket, joinWorkspace, loadDoc, pushPageDocUpdate, wsUrlFromGraphQLEndpoint } from "../ws.js";

const id = z.string().trim().min(1).max(512);
const revision = z.string().regex(/^[a-f0-9]{64}$/);
const markdown = z.string().min(1).max(MAX_PATCH_CHARS);
const edits = z.array(z.object({ blockId: id, markdown }).strict()).min(1).max(MAX_PATCH_BLOCKS);
const section = z.object({ headingBlockId: id, markdown }).strict();
const base = { workspaceId: id.optional(), docId: id };
const expectedRevision = revision.describe("Required document revision from preview_doc_changes.");
type PatchRequest = Parameters<typeof planMarkdownPatch>[1];
type PatchToolArgs = { workspaceId?: string; docId: string; expectedRevision: string };
type SyncSocket = Awaited<ReturnType<typeof connectWorkspaceSocket>>;
const response = (data: Record<string, unknown>) => text(data) as CallToolResult;

async function loadPatchSnapshot(socket: SyncSocket, workspaceId: string, docId: string) {
  if (workspaceId === docId) throw new ToolFailure("Patch tools require a page document ID, not the workspace root.", "invalid_patch");
  const workspace = await loadDoc(socket, workspaceId, workspaceId);
  const page = await loadDoc(socket, workspaceId, docId);
  if (!page.missing) throw new ToolFailure("Document was not found or has no native content.", "document_not_found");
  const workspaceDoc = new Y.Doc();
  const doc = new Y.Doc();
  try {
    if (workspace.missing) Y.applyUpdate(workspaceDoc, Buffer.from(workspace.missing, "base64"));
    Y.applyUpdate(doc, Buffer.from(page.missing, "base64"));
    if (workspaceDoc.store.pendingStructs || workspaceDoc.store.pendingDs || doc.store.pendingStructs || doc.store.pendingDs) {
      throw new ToolFailure("The document or workspace snapshot is incomplete. Read it again before patching or verifying.", "document_snapshot_incomplete");
    }
    return { doc, revision: documentRevision(doc, isDocumentRegistered(workspaceDoc, docId)) };
  } catch (error) {
    doc.destroy();
    throw error;
  } finally {
    workspaceDoc.destroy();
  }
}

export function registerPatchTools(server: McpServer, gql: GraphQLClient, defaults: { workspaceId?: string }) {
  async function withDocument<T>(
    args: { workspaceId?: string; docId: string },
    handle: (context: Awaited<ReturnType<typeof loadPatchSnapshot>> & { socket: SyncSocket; workspaceId: string }) => Promise<T>,
  ): Promise<T> {
    const workspaceId = args.workspaceId || defaults.workspaceId;
    if (!workspaceId) throw new ToolFailure("workspaceId is required.", "workspace_required");
    const { endpoint, cookie, bearer } = await gql.getConnectionAuth();
    const socket = await connectWorkspaceSocket(wsUrlFromGraphQLEndpoint(endpoint), cookie, bearer);
    try {
      await joinWorkspace(socket, workspaceId);
      const snapshot = await loadPatchSnapshot(socket, workspaceId, args.docId);
      try {
        return await handle({ ...snapshot, socket, workspaceId });
      } finally {
        snapshot.doc.destroy();
      }
    } finally {
      socket.disconnect();
    }
  }

  const applyPatch = (args: PatchToolArgs, request: PatchRequest) =>
    withDocument(args, async ({ doc, revision, socket, workspaceId }) => {
      const docId = args.docId;
      if (revision !== args.expectedRevision) {
        return staleDocumentRevision(workspaceId, docId, args.expectedRevision, revision) as CallToolResult;
      }
      const plan = planMarkdownPatch(doc, request);
      const changedCount = plan.writes.length;
      if (changedCount === 0) {
        return response({ workspaceId, docId, revision, changes: plan.changes, changedCount, verified: true, warnings: plan.warnings });
      }
      const pending = captureDocUpdate(doc);
      try {
        writeMarkdownPatch(doc, plan);
        await pushPageDocUpdate(socket, workspaceId, docId, Buffer.from(pending.finish()).toString("base64"), {
          requireAcknowledgement: true,
        });
      } finally {
        pending.dispose();
      }
      let observedRevision: string | null = null;
      let verified = false;
      const warnings = [...plan.warnings];
      try {
        const observed = await loadPatchSnapshot(socket, workspaceId, docId);
        try {
          observedRevision = observed.revision;
          verified = verifyMarkdownBlocks(observed.doc, plan.changes).every(check => check.matches);
          if (!verified) warnings.push("The server acknowledged the patch, but the current content differs from the intended changes. Review the document before retrying.");
        } finally {
          observed.doc.destroy();
        }
      } catch {
        warnings.push("The server acknowledged the patch, but read-back verification is unavailable. Read the document before retrying.");
      }
      return response({ workspaceId, docId, revision: observedRevision, changes: plan.changes, changedCount, verified, warnings });
    });

  server.registerTool("preview_doc_changes", {
    title: "Preview Document Changes",
    description: "Preview Markdown changes to existing native text blocks or the editable text in one heading section. Returns block-level before and after Markdown, verification hashes and the required document revision. Does not write.",
    inputSchema: { ...base, edits: edits.optional(), section: section.optional() },
  }, async args => {
    if (Boolean(args.edits) === Boolean(args.section)) throw new ToolFailure("Supply exactly one of edits or section.", "invalid_patch");
    const request = args.section ? { section: args.section } : { edits: args.edits! };
    return withDocument(args, async ({ doc, revision, workspaceId }) => {
      const { changes, writes, warnings } = planMarkdownPatch(doc, request);
      return response({ workspaceId, docId: args.docId, revision, changes, changedCount: writes.length, warnings });
    });
  });

  server.registerTool("patch_doc_markdown", {
    title: "Patch Document Markdown",
    description: "Apply bounded Markdown edits to existing native text block IDs of matching kinds. A document revision is required. Other blocks, media, tables and layout stay in place. Reads back the changed blocks after a write.",
    inputSchema: { ...base, expectedRevision, edits },
  }, async args => applyPatch(args, { edits: args.edits }));

  server.registerTool("replace_section", {
    title: "Replace Heading Section Text",
    description: "Replace the editable text blocks after a heading through the next heading of equal or higher level in the same note. Supply one matching Markdown block per editable block. Headings that delimit the section, native media and tables stay in place.",
    inputSchema: { ...base, expectedRevision, ...section.shape },
  }, async args => applyPatch(args, { section: { headingBlockId: args.headingBlockId, markdown: args.markdown } }));

  server.registerTool("verify_doc_changes", {
    title: "Verify Document Changes",
    description: "Read the current document and compare complete native text block hashes with a preview or patch receipt. Optionally require the whole document revision to match as well. Does not write.",
    inputSchema: {
      ...base,
      revision: revision.optional(),
      checks: z.array(z.object({ blockId: id, hash: revision }).strict()).min(1).max(MAX_PATCH_BLOCKS),
    },
  }, async args => withDocument(args, async ({ doc, revision, workspaceId }) => {
    const checks = verifyMarkdownBlocks(doc, args.checks);
    const revisionMatches = args.revision === undefined ? null : args.revision === revision;
    return response({
      workspaceId, docId: args.docId, revision, revisionMatches,
      verified: revisionMatches !== false && checks.every(check => check.matches),
      checks, warnings: [],
    });
  }));
}
