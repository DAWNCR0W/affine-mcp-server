import { z } from "zod/v3";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { isDeepStrictEqual } from "node:util";
import * as Y from "yjs";

import { GraphQLClient } from "../graphqlClient.js";
import { receipt, ToolFailure } from "../util/mcp.js";
import { isDocumentRegistered } from "../util/documentRevision.js";
import { requireOrganizeFolder } from "./organize.js";
import {
  connectWorkspaceSocket,
  joinWorkspace,
  loadDoc,
  wsUrlFromGraphQLEndpoint,
  type WorkspaceSocket,
} from "../ws.js";
import {
  docIconKey,
  folderIconKey,
  getExplorerIcon,
  normalizeIconInput,
  setExplorerIcon,
  type ExplorerIconInput,
  type ExplorerIconKey,
  type ExplorerIconValue,
} from "../util/explorerIcon.js";

/**
 * Zod shape for the `icon` parameter shared by both setters. Accepts an emoji
 * shorthand string, a full `{type:"emoji",unicode}` / `{type:"affine-icon",name,color?}`
 * object, or `null` to clear the icon. `"icon"` is accepted as an alias for `"affine-icon"`.
 */
const iconSchema = z
  .union([
    z.string(),
    z.object({ type: z.literal("emoji"), unicode: z.string() }),
    z.object({
      type: z.enum(["affine-icon", "icon"]),
      name: z.string(),
      color: z
        .string()
        .optional()
        .describe(
          'Any CSS color, e.g. "#EB4C42". AFFiNE\'s picker palette uses theme-aware ' +
            '"var(--affine-v2-block-callout-icon-<red|orange|yellow|green|teal|blue|purple|magenta|grey>)".',
        ),
    }),
    z.null(),
  ])
  .describe(
    'Emoji shorthand ("🧪"), a full object ({type:"emoji",unicode:"🧪"} or ' +
      '{type:"affine-icon",name:"FlagPanel",color:"var(--affine-v2-block-callout-icon-red)"}), ' +
      "or null to remove the icon. `name` must be an @blocksuite/icons export without the " +
      '`Icon` suffix (e.g. "FlagPanel", "DirectionSignPanel"); unknown names render as no icon.',
  );

/**
 * Registers the explorer-icon tools: set/clear and read the Notion-style
 * sidebar icon on a document or an organize folder. All four share the
 * `explorerIcon` sub-doc helper so the storage model lives in one place.
 */
export function registerIconTools(
  server: McpServer,
  gql: GraphQLClient,
  defaults: { workspaceId?: string },
) {
  function resolveWorkspaceId(workspaceId?: string): string {
    const resolved = workspaceId || defaults.workspaceId;
    if (!resolved) {
      throw new Error(
        "workspaceId is required. Provide it as a parameter or set AFFINE_WORKSPACE_ID.",
      );
    }
    return resolved;
  }

  async function withSocket<T>(
    workspaceId: string,
    fn: (socket: WorkspaceSocket) => Promise<T>,
  ): Promise<T> {
    const { endpoint, cookie, bearer } = await gql.getConnectionAuth();
    const wsUrl = wsUrlFromGraphQLEndpoint(endpoint);
    const socket = await connectWorkspaceSocket(wsUrl, cookie, bearer);
    try {
      await joinWorkspace(socket, workspaceId);
      return await fn(socket);
    } finally {
      socket.disconnect();
    }
  }

  async function requireIconDocument(socket: WorkspaceSocket, workspaceId: string, docId: string): Promise<void> {
    const snapshot = await loadDoc(socket, workspaceId, workspaceId);
    if (typeof snapshot.missing !== "string") {
      throw new ToolFailure(`Workspace root document is unavailable for workspace ${workspaceId}.`, "workspace_root_unavailable");
    }
    const doc = new Y.Doc();
    try {
      try {
        Y.applyUpdate(doc, Buffer.from(snapshot.missing, "base64"));
      } catch {
        throw new ToolFailure("AFFiNE did not return a complete workspace root snapshot.", "workspace_root_unavailable");
      }
      if (doc.store.pendingStructs || doc.store.pendingDs) {
        throw new ToolFailure("AFFiNE did not return a complete workspace root snapshot.", "workspace_root_unavailable");
      }
      if (!isDocumentRegistered(doc, docId)) {
        throw new ToolFailure(`Document '${docId}' was not found in the workspace.`, "explorer_icon_target_not_found");
      }
    } finally {
      doc.destroy();
    }
  }

  async function setVerifiedIcon(
    socket: WorkspaceSocket, workspaceId: string, key: ExplorerIconKey, icon: ExplorerIconValue | null,
  ): Promise<ExplorerIconValue | null> {
    try {
      await setExplorerIcon(socket, workspaceId, key, icon);
    } catch (error) {
      if (error instanceof ToolFailure && error.code === "explorer_icon_snapshot_unconfirmed") throw error;
      // An ACK failure does not tell us whether the update was persisted.
    }
    try {
      const observed = await getExplorerIcon(socket, workspaceId, key);
      if (isDeepStrictEqual(observed.icon, icon)) return observed.icon;
    } catch {
      // An unavailable read cannot confirm the requested value.
    }
    throw new ToolFailure(
      "The explorer icon could not be verified after the write.",
      "explorer_icon_write_unconfirmed",
      "Check the document or folder icon in AFFiNE before retrying.",
    );
  }

  // ─── update_doc_icon ────────────────────────────────────────────────────────
  const updateDocIconHandler = async (parsed: {
    workspaceId?: string;
    docId: string;
    icon: ExplorerIconInput;
  }) => {
    const workspaceId = resolveWorkspaceId(parsed.workspaceId);
    const icon = normalizeIconInput(parsed.icon);
    const observed = await withSocket(workspaceId, async (socket) => {
      await requireIconDocument(socket, workspaceId, parsed.docId);
      return setVerifiedIcon(socket, workspaceId, docIconKey(parsed.docId), icon);
    });
    return receipt("doc.update_icon", {
      workspaceId,
      docId: parsed.docId,
      icon: observed,
      cleared: observed === null,
    });
  };
  server.registerTool(
    "update_doc_icon",
    {
      title: "Update Document Icon",
      description:
        "Set or clear the sidebar icon (the Notion-style emoji slot) on a document. " +
        "Pass an emoji string, a full icon object, or null to remove it.",
      inputSchema: {
        workspaceId: z.string().optional(),
        docId: z.string().min(1).describe("The document whose icon to update."),
        icon: iconSchema,
      },
    },
    updateDocIconHandler as any,
  );

  // ─── update_folder_icon ─────────────────────────────────────────────────────
  const updateFolderIconHandler = async (parsed: {
    workspaceId?: string;
    folderId: string;
    icon: ExplorerIconInput;
  }) => {
    const workspaceId = resolveWorkspaceId(parsed.workspaceId);
    const icon = normalizeIconInput(parsed.icon);
    const observed = await withSocket(workspaceId, async (socket) => {
      await requireOrganizeFolder(socket, workspaceId, parsed.folderId);
      return setVerifiedIcon(socket, workspaceId, folderIconKey(parsed.folderId), icon);
    });
    return receipt("folder.update_icon", {
      workspaceId,
      folderId: parsed.folderId,
      icon: observed,
      cleared: observed === null,
    });
  };
  server.registerTool(
    "update_folder_icon",
    {
      title: "Update Folder Icon",
      description:
        "Set or clear the sidebar icon on an organize folder. " +
        "Pass an emoji string, a full icon object, or null to remove it. Experimental.",
      inputSchema: {
        workspaceId: z.string().optional(),
        folderId: z.string().min(1).describe("The organize folder whose icon to update."),
        icon: iconSchema,
      },
    },
    updateFolderIconHandler as any,
  );

  // ─── get_doc_icon ───────────────────────────────────────────────────────────
  const getDocIconHandler = async (parsed: { workspaceId?: string; docId: string }) => {
    const workspaceId = resolveWorkspaceId(parsed.workspaceId);
    const result = await withSocket(workspaceId, (socket) =>
      getExplorerIcon(socket, workspaceId, docIconKey(parsed.docId)),
    );
    return receipt("doc.get_icon", {
      workspaceId,
      docId: parsed.docId,
      icon: result.icon,
      hasIcon: result.icon !== null,
    });
  };
  server.registerTool(
    "get_doc_icon",
    {
      title: "Get Document Icon",
      description: "Read the current sidebar icon of a document. Returns null when none is set.",
      inputSchema: {
        workspaceId: z.string().optional(),
        docId: z.string().describe("The document whose icon to read."),
      },
    },
    getDocIconHandler as any,
  );

  // ─── get_folder_icon ────────────────────────────────────────────────────────
  const getFolderIconHandler = async (parsed: { workspaceId?: string; folderId: string }) => {
    const workspaceId = resolveWorkspaceId(parsed.workspaceId);
    const result = await withSocket(workspaceId, (socket) =>
      getExplorerIcon(socket, workspaceId, folderIconKey(parsed.folderId)),
    );
    return receipt("folder.get_icon", {
      workspaceId,
      folderId: parsed.folderId,
      icon: result.icon,
      hasIcon: result.icon !== null,
    });
  };
  server.registerTool(
    "get_folder_icon",
    {
      title: "Get Folder Icon",
      description:
        "Read the current sidebar icon of an organize folder. Returns null when none is set. Experimental.",
      inputSchema: {
        workspaceId: z.string().optional(),
        folderId: z.string().describe("The organize folder whose icon to read."),
      },
    },
    getFolderIconHandler as any,
  );
}
