import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod/v3";
import { GraphQLClient } from "../graphqlClient.js";
import * as Y from "yjs";
import FormData from "form-data";
import fetch from "node-fetch";
import { receipt, text, toolError, ToolFailure } from "../util/mcp.js";
import { secureAffineId } from "../util/random.js";
import { ensureDocumentCreator, fetchCurrentUserId } from "../util/docCreator.js";
import { fetchResponseBody } from "../util/httpResponse.js";
import { buildMultipartHeaders } from "../util/multipart.js";
import { readWorkspaceProfile } from "../workspaceProfile.js";
import {
  connectWorkspaceSocket,
  joinWorkspace,
  loadDoc,
  pushDocUpdate,
  wsUrlFromGraphQLEndpoint,
  type WorkspaceSocket,
} from "../ws.js";
import { requireMatchingConfirmation } from "../util/inputSchemas.js";

type WorkspaceRecord = Record<string, unknown> & { id: string };
type WorkspaceProfileStatus = "available" | "unavailable" | "skipped";
const includeWorkspaceProfile = z.boolean().optional().default(true).describe(
  "Load the workspace name and avatar reference from realtime metadata. Set false for a faster GraphQL-only response.",
);

type WorkspaceSummary = WorkspaceRecord & {
  name: string | null;
  avatar: string | null;
  url: string;
  profileStatus: WorkspaceProfileStatus;
};

type WorkspaceToolDependencies = {
  connectWorkspaceSocket: typeof connectWorkspaceSocket;
  joinWorkspace: typeof joinWorkspace;
  loadDoc: typeof loadDoc;
};

const DEFAULT_WORKSPACE_TOOL_DEPENDENCIES: WorkspaceToolDependencies = {
  connectWorkspaceSocket,
  joinWorkspace,
  loadDoc,
};

const WORKSPACE_CREATE_TIMEOUT_MS = 30_000;

function affineBaseUrl(endpoint: string, configuredBaseUrl?: string): string {
  const explicitBaseUrl = configuredBaseUrl?.trim() || process.env.AFFINE_BASE_URL?.trim();
  return (explicitBaseUrl || new URL(endpoint).origin).replace(/\/+$/, "");
}

function isWorkspaceRecord(value: unknown): value is WorkspaceRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const { id } = value as Record<string, unknown>;
  return typeof id === "string" && id.trim().length > 0;
}

function summarizeWorkspace(
  workspace: WorkspaceRecord,
  baseUrl: string,
  profileStatus: WorkspaceProfileStatus,
  profile?: { name: string | null; avatar: string | null },
): WorkspaceSummary {
  const existingName = typeof workspace.name === "string" ? workspace.name : null;
  const existingAvatar = typeof workspace.avatar === "string" ? workspace.avatar : null;
  return {
    ...workspace,
    name: profile?.name ?? existingName,
    avatar: profile?.avatar ?? existingAvatar,
    url: `${baseUrl}/workspace/${encodeURIComponent(workspace.id)}`,
    profileStatus,
  };
}

async function enrichWorkspaceProfiles(
  gql: GraphQLClient,
  workspaces: WorkspaceRecord[],
  includeProfile: boolean,
  dependencies: WorkspaceToolDependencies,
): Promise<WorkspaceSummary[]> {
  const endpoint = gql.endpoint;
  const baseUrl = affineBaseUrl(endpoint, gql.baseUrl);
  if (!includeProfile) {
    return workspaces.map(workspace => summarizeWorkspace(workspace, baseUrl, "skipped"));
  }
  if (workspaces.length === 0) {
    return [];
  }

  let socket: WorkspaceSocket;
  try {
    const { endpoint: connectionEndpoint, cookie, bearer } = await gql.getConnectionAuth();
    socket = await dependencies.connectWorkspaceSocket(
      wsUrlFromGraphQLEndpoint(connectionEndpoint),
      cookie,
      bearer,
    );
  } catch {
    return workspaces.map(workspace => summarizeWorkspace(workspace, baseUrl, "unavailable"));
  }

  try {
    const enriched: WorkspaceSummary[] = [];
    for (const workspace of workspaces) {
      try {
        const profile = await readWorkspaceProfile(socket, workspace.id, {
          joinWorkspace: dependencies.joinWorkspace,
          loadDoc: dependencies.loadDoc,
        });
        enriched.push(summarizeWorkspace(workspace, baseUrl, "available", profile));
      } catch {
        enriched.push(summarizeWorkspace(workspace, baseUrl, "unavailable"));
      }
    }
    return enriched;
  } finally {
    socket.disconnect();
  }
}

const generateDocId = secureAffineId;

// Create initial workspace data with a document
function createInitialWorkspaceData(workspaceName: string = 'New Workspace', avatar: string = '') {
  // Create workspace root YDoc
  const rootDoc = new Y.Doc();
  
  // Set workspace metadata
  const meta = rootDoc.getMap('meta');
  meta.set('name', workspaceName);
  meta.set('avatar', avatar);
  
  // Create pages array with initial document
  const pages = new Y.Array();
  const firstDocId = generateDocId();
  
  // Add first document metadata
  const pageMetadata = new Y.Map();
  const createdAt = Date.now();
  pageMetadata.set('id', firstDocId);
  pageMetadata.set('title', 'Welcome to ' + workspaceName);
  pageMetadata.set('createDate', createdAt);
  pageMetadata.set('updatedDate', createdAt);
  pageMetadata.set('tags', new Y.Array());
  
  pages.push([pageMetadata]);
  meta.set('pages', pages);
  
  // Create settings
  const setting = rootDoc.getMap('setting');
  setting.set('collections', new Y.Array());
  
  // Encode workspace update
  const workspaceUpdate = Y.encodeStateAsUpdate(rootDoc);
  
  // Create the actual document
  const docYDoc = new Y.Doc();
  const blocks = docYDoc.getMap('blocks');
  
  // Create page block with proper structure
  const pageId = generateDocId();
  const pageBlock = new Y.Map();
  pageBlock.set('sys:id', pageId);
  pageBlock.set('sys:flavour', 'affine:page');
  
  // Title as Y.Text
  const titleText = new Y.Text();
  titleText.insert(0, 'Welcome to ' + workspaceName);
  pageBlock.set('prop:title', titleText);
  
  // Children
  const pageChildren = new Y.Array();
  pageBlock.set('sys:children', pageChildren);
  
  blocks.set(pageId, pageBlock);
  
  // Add surface block (required)
  const surfaceId = generateDocId();
  const surfaceBlock = new Y.Map();
  surfaceBlock.set('sys:id', surfaceId);
  surfaceBlock.set('sys:flavour', 'affine:surface');
  surfaceBlock.set('sys:parent', null);
  surfaceBlock.set('sys:children', new Y.Array());
  
  blocks.set(surfaceId, surfaceBlock);
  pageChildren.push([surfaceId]);
  
  // Add note block with xywh
  const noteId = generateDocId();
  const noteBlock = new Y.Map();
  noteBlock.set('sys:id', noteId);
  noteBlock.set('sys:flavour', 'affine:note');
  noteBlock.set('sys:parent', null);
  noteBlock.set('prop:displayMode', 'DocAndEdgeless');
  noteBlock.set('prop:xywh', '[0,0,800,600]');
  noteBlock.set('prop:index', 'a0');
  noteBlock.set('prop:lockedBySelf', false);
  
  const noteChildren = new Y.Array();
  noteBlock.set('sys:children', noteChildren);
  
  blocks.set(noteId, noteBlock);
  pageChildren.push([noteId]);
  
  // Add initial paragraph
  const paragraphId = generateDocId();
  const paragraphBlock = new Y.Map();
  paragraphBlock.set('sys:id', paragraphId);
  paragraphBlock.set('sys:flavour', 'affine:paragraph');
  paragraphBlock.set('sys:parent', null);
  paragraphBlock.set('sys:children', new Y.Array());
  paragraphBlock.set('prop:type', 'text');
  
  const paragraphText = new Y.Text();
  paragraphText.insert(0, 'This workspace was created by AFFiNE MCP Server');
  paragraphBlock.set('prop:text', paragraphText);
  
  blocks.set(paragraphId, paragraphBlock);
  noteChildren.push([paragraphId]);
  
  // Encode document update
  const docUpdate = Y.encodeStateAsUpdate(docYDoc);
  
  return {
    workspaceUpdate,
    firstDocId,
    docUpdate
  };
}

export function registerWorkspaceTools(
  server: McpServer,
  gql: GraphQLClient,
  dependencyOverrides: Partial<WorkspaceToolDependencies> = {},
) {
  const dependencies = {
    ...DEFAULT_WORKSPACE_TOOL_DEPENDENCIES,
    ...dependencyOverrides,
  };

  // LIST WORKSPACES
  const listWorkspacesHandler = async ({ includeProfile = true }: { includeProfile?: boolean } = {}) => {
    try {
      const query = `query { workspaces { id public enableAi createdAt } }`;
      const data = await gql.request<{ workspaces?: unknown }>(query);
      if (!Array.isArray(data?.workspaces) || !data.workspaces.every(isWorkspaceRecord)) {
        throw new Error("AFFiNE returned an invalid workspace list.");
      }
      const workspaces = await enrichWorkspaceProfiles(
        gql,
        data.workspaces,
        includeProfile,
        dependencies,
      );
      return text(workspaces);
    } catch (error: any) {
      return toolError(error, { code: "workspace_list_failed" });
    }
  };

  server.registerTool(
    "list_workspaces",
    {
      title: "List Workspaces",
      description: "List available AFFiNE workspaces with best-effort profile metadata and direct URLs",
      inputSchema: {
        includeProfile: includeWorkspaceProfile,
      },
    },
    listWorkspacesHandler as any
  );

  // GET WORKSPACE
  const getWorkspaceHandler = async ({ id, includeProfile = true }: { id: string; includeProfile?: boolean }) => {
    try {
      const query = `query GetWorkspace($id: String!) { 
        workspace(id: $id) { 
          id 
          public 
          enableAi 
          createdAt
          permissions { 
            Workspace_Read 
            Workspace_CreateDoc 
          } 
        } 
      }`;
      const data = await gql.request<{ workspace?: unknown }>(query, { id });
      if (data?.workspace === null) {
        throw new ToolFailure("AFFiNE did not return the requested workspace.", "not_found");
      }
      if (!isWorkspaceRecord(data?.workspace) || data.workspace.id !== id) {
        throw new Error("AFFiNE returned an invalid workspace record.");
      }
      const [workspace] = await enrichWorkspaceProfiles(gql, [data.workspace], includeProfile, dependencies);
      return text(workspace);
    } catch (error: any) {
      return toolError(error, { code: "workspace_get_failed" });
    }
  };

  server.registerTool(
    "get_workspace",
    {
      title: "Get Workspace",
      description: "Get workspace details with best-effort profile metadata and a direct URL",
      inputSchema: {
        id: z.string().describe("Workspace ID"),
        includeProfile: includeWorkspaceProfile,
      },
    },
    getWorkspaceHandler as any
  );

  // CREATE WORKSPACE
  const createWorkspaceHandler = async ({ name, avatar }: { name: string; avatar?: string }) => {
      try {
        // Wait for the shared auth session before multipart or WebSocket operations.
        const connection = await gql.getConnectionAuth();
        const { endpoint, headers, cookie, bearer } = connection;
        const creatorId = await fetchCurrentUserId({
          request: (query, variables, signal) => gql.request(query, variables, signal, connection),
        });
        
        // Create initial workspace data
        const { workspaceUpdate, firstDocId, docUpdate } = createInitialWorkspaceData(name, avatar || '');
        
        // Only send workspace update - document will be created separately
        const initData = Buffer.from(workspaceUpdate);
        
        // Create multipart form
        const form = new FormData();
        
        // Add GraphQL operation
        form.append('operations', JSON.stringify({
          name: 'createWorkspace',
          query: `mutation createWorkspace($init: Upload!) {
            createWorkspace(init: $init) {
              id
              public
              createdAt
              enableAi
            }
          }`,
          variables: { init: null }
        }));
        
        // Map file to variable
        form.append('map', JSON.stringify({ '0': ['variables.init'] }));
        
        // Add workspace init data
        form.append('0', initData, {
          filename: 'init.yjs',
          contentType: 'application/octet-stream'
        });
        
        // Send request
        const { response, body } = await fetchResponseBody(
          signal => fetch(endpoint, {
            method: 'POST',
            headers: buildMultipartHeaders(headers, form.getHeaders()),
            body: form as any,
            redirect: 'manual',
            signal,
          }),
          { label: "Workspace creation request", timeoutMs: WORKSPACE_CREATE_TIMEOUT_MS },
        );

        if (response.status >= 300 && response.status < 400) {
          throw new Error(`Workspace creation returned an HTTP ${response.status} redirect. Check AFFINE_BASE_URL and AFFINE_GRAPHQL_PATH.`);
        }

        let result: { data?: { createWorkspace?: WorkspaceRecord | null }; errors?: unknown } | null;
        try {
          result = JSON.parse(body);
        } catch {
          if (!response.ok) {
            throw new Error(`Workspace creation failed with HTTP ${response.status}.`);
          }
          throw new Error("Workspace creation returned invalid JSON.");
        }

        const errors = result?.errors;
        const messages = Array.isArray(errors) ? errors.map(error => error?.message) : [];
        if (!response.ok) {
          const detail = typeof messages[0] === "string" ? `: ${messages[0]}` : "";
          throw new Error(`Workspace creation failed with HTTP ${response.status}${detail}`);
        }

        if (!result || typeof result !== "object" || Array.isArray(result)) {
          throw new Error("Workspace creation returned a JSON value that was not an object.");
        }
        if (errors != null && (!Array.isArray(errors) || !messages.every(message => typeof message === "string" && message.trim()))) {
          throw new Error("Workspace creation returned invalid GraphQL errors.");
        }
        if (messages.length > 0) throw new Error(messages[0]);

        const workspace = result.data?.createWorkspace;
        if (typeof workspace?.id !== "string" || !workspace.id.trim()) {
          throw new Error("Workspace creation returned no workspace ID.");
        }
        const wsUrl = wsUrlFromGraphQLEndpoint(endpoint);
        const baseUrl = affineBaseUrl(endpoint, gql.baseUrl);

        try {
          const socket = await dependencies.connectWorkspaceSocket(wsUrl, cookie, bearer);
          try {
            await joinWorkspace(socket, workspace.id);
            const docUpdateBase64 = Buffer.from(docUpdate).toString('base64');
            await pushDocUpdate(socket, workspace.id, firstDocId, docUpdateBase64);
            await ensureDocumentCreator(socket, workspace.id, firstDocId, creatorId);
          } finally {
            socket.disconnect();
          }
        } catch (_wsError) {
          // Keep workspace creation successful even if initial websocket sync fails.
          return receipt("workspace.create", {
            workspaceId: workspace.id,
            ...workspace,
            name,
            avatar,
            firstDocId,
            syncStatus: "partial",
            status: "partial",
            message: "Workspace created; initial document or creator sync failed. No automatic retry is scheduled.",
            requiresManualRepair: true,
            recoveryGuidance: `Workspace ${workspace.id} was created, but initial document or creator synchronization did not complete. Read workspace ${workspace.id} and document ${firstDocId} before any repair because the timed-out write may have persisted. Repair the existing document manually if needed; do not call create_workspace again. No automatic retry is scheduled.`,
            url: `${baseUrl}/workspace/${encodeURIComponent(workspace.id)}`
          });
        }

        return receipt("workspace.create", {
          workspaceId: workspace.id,
          ...workspace,
          name,
          avatar,
          firstDocId,
          syncStatus: "success",
          status: "success",
          message: "Workspace created successfully",
          url: `${baseUrl}/workspace/${encodeURIComponent(workspace.id)}`
        });
        
      } catch (error: any) {
        return toolError(error, {
          code: "workspace_create_failed",
          data: {
            kind: "workspace.create",
            status: "failed",
          },
        });
      }
    };

  server.registerTool(
    "create_workspace",
    {
      title: "Create Workspace",
      description: "Create a new workspace with initial document (accessible in UI)",
      inputSchema: {
        name: z.string().describe("Workspace name"),
        avatar: z.string().optional().describe("Avatar emoji or URL")
      }
    },
    createWorkspaceHandler as any
  );

  // UPDATE WORKSPACE
  const updateWorkspaceHandler = async ({ id, public: isPublic, enableAi }: { id: string; public?: boolean; enableAi?: boolean }) => {
      try {
        if (isPublic === undefined && enableAi === undefined) {
          return toolError("update_workspace requires at least one of: public, enableAi", {
            code: "invalid_arguments",
          });
        }
        const mutation = `
          mutation UpdateWorkspace($input: UpdateWorkspaceInput!) {
            updateWorkspace(input: $input) {
              id
              public
              enableAi
            }
          }
        `;
        
        const input: { id: string; public?: boolean; enableAi?: boolean } = { id };
        if (isPublic !== undefined) input.public = isPublic;
        if (enableAi !== undefined) input.enableAi = enableAi;
        
        const data = await gql.request<{ updateWorkspace?: unknown }>(mutation, { input });
        const updated = data?.updateWorkspace;
        
        if (updated === null) {
          return toolError("AFFiNE did not confirm the workspace update.", {
            code: "workspace_update_failed",
            data: { kind: "workspace.update", status: "not_applied", workspaceId: id, id },
          });
        }
        if (!isWorkspaceRecord(updated) || updated.id !== id
          || (isPublic !== undefined && updated.public !== isPublic)
          || (enableAi !== undefined && updated.enableAi !== enableAi)) {
          throw new Error("AFFiNE did not confirm the requested workspace settings. Read the workspace before retrying.");
        }

        return receipt("workspace.update", {
          ...updated,
          status: "updated",
          workspaceId: id,
        });
      } catch (error: any) {
        return toolError(error, {
          code: "workspace_update_failed",
          data: { kind: "workspace.update", status: "failed", workspaceId: id, id },
        });
      }
    };
  server.registerTool(
    "update_workspace",
    {
      title: "Update Workspace",
      description: "Update workspace settings. Requires at least one of public or enableAi.",
      inputSchema: {
        id: z.string().describe("Workspace ID"),
        public: z.boolean().optional().describe("Make workspace public"),
        enableAi: z.boolean().optional().describe("Enable AI features")
      }
    },
    updateWorkspaceHandler as any
  );

  // DELETE WORKSPACE
  const deleteWorkspaceHandler = async ({ id, confirmWorkspaceId }: { id: string; confirmWorkspaceId?: string }) => {
      try {
        requireMatchingConfirmation("delete_workspace", id, confirmWorkspaceId);
        const mutation = `
          mutation DeleteWorkspace($id: String!) {
            deleteWorkspace(id: $id)
          }
        `;
        
        const data = await gql.request<{ deleteWorkspace: boolean }>(mutation, { id });
        if (data.deleteWorkspace !== true) {
          return toolError("AFFiNE did not confirm workspace deletion.", {
            code: "workspace_delete_failed",
            data: {
              kind: "workspace.delete",
              status: "failed",
              workspaceId: id,
              id,
              deleted: false,
            },
          });
        }

        return receipt("workspace.delete", {
          status: "deleted",
          workspaceId: id,
          id,
          deleted: true,
          success: true,
        });
      } catch (error: any) {
        return toolError(error, {
          code: "workspace_delete_failed",
          data: {
            kind: "workspace.delete",
            status: "failed",
            workspaceId: id,
            id,
            deleted: false,
          },
        });
      }
    };
  server.registerTool(
    "delete_workspace",
    {
      title: "Delete Workspace",
      description: "Delete a workspace permanently and report success only when AFFiNE confirms the mutation.",
      inputSchema: {
        id: z.string().describe("Workspace ID"),
        confirmWorkspaceId: z.string().describe("Must exactly match id to confirm permanent workspace deletion.")
      }
    },
    deleteWorkspaceHandler as any
  );
}
