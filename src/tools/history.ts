import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { GraphQLClient } from "../graphqlClient.js";
import { text, ToolFailure } from "../util/mcp.js";
import { z } from "zod/v3";
import { BoundedHistoryTake } from "../util/inputSchemas.js";

function isWorkspaceHistory(value: unknown, workspaceId: string): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  return typeof entry.id === "string" && entry.id.trim().length !== 0
    && entry.workspaceId === workspaceId
    && typeof entry.timestamp === "string" && Number.isFinite(Date.parse(entry.timestamp));
}

export function registerHistoryTools(server: McpServer, gql: GraphQLClient, defaults: { workspaceId?: string }) {
  const listHistoriesHandler = async (parsed: { workspaceId?: string; guid: string; take?: number; before?: string }) => {
    const workspaceId = parsed.workspaceId || defaults.workspaceId;
    if (!workspaceId) throw new Error("workspaceId required (or set AFFINE_WORKSPACE_ID)");
    const query = `query Histories($workspaceId:String!,$guid:String!,$take:Int,$before:DateTime){ workspace(id:$workspaceId){ histories(guid:$guid, take:$take, before:$before){ id timestamp workspaceId } } }`;
    const data = await gql.request<{ workspace?: { histories?: unknown } | null }>(
      query, { workspaceId, guid: parsed.guid, take: parsed.take, before: parsed.before },
    );
    if (!Array.isArray(data?.workspace?.histories)
      || (parsed.take !== undefined && data.workspace.histories.length > parsed.take)
      || !data.workspace.histories.every(history => isWorkspaceHistory(history, workspaceId))) {
      throw new ToolFailure("AFFiNE did not return a valid document history list.", "history_list_failed");
    }
    return text(data.workspace.histories);
  };
  server.registerTool(
    "list_histories",
    {
      title: "List Histories",
      description: "List doc histories (timestamps) for a doc.",
      inputSchema: {
        workspaceId: z.string().optional(),
        guid: z.string(),
        take: BoundedHistoryTake.optional().describe("Maximum history entries to return (1-200)."),
        before: z.string().optional()
      }
    },
    listHistoriesHandler as any
  );
}
