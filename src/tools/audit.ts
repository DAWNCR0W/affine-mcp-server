import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod/v3";
import type { GraphQLClient } from "../graphqlClient.js";
import { auditWorkspace, MAX_AUDIT_DOCUMENTS } from "../workspaceAudit.js";
import { validSearchId } from "../workspaceSearch.js";
import { text, ToolFailure } from "../util/mcp.js";

export function registerAuditTools(server: McpServer, gql: GraphQLClient, defaults: { workspaceId?: string }) {
  const id = z.string().max(128).refine(validSearchId, "Use a valid AFFiNE workspace or document ID.");
  server.registerTool("audit_workspace", {
    title: "Audit Workspace Documents",
    description: "Check a bounded page of readable AFFiNE documents for duplicate titles and page content, incoming links, broken references, and orphan candidates. Reports coverage and a review plan. Does not modify documents.",
    inputSchema: {
      workspaceId: id.optional(),
      docIds: z.array(id).min(1).max(MAX_AUDIT_DOCUMENTS).optional().describe("Explicit selection. Omit for visible workspace inventory. Do not combine with offset or maxDocuments."),
      maxDocuments: z.number().int().min(1).max(MAX_AUDIT_DOCUMENTS).optional().describe("Inventory batch size, default 20."),
      offset: z.number().int().min(0).max(1_000_000).optional().describe("Inventory offset. Pass coverage.nextOffset to audit the next batch."),
    },
  }, async (args, extra) => {
    const workspaceId = args.workspaceId || defaults.workspaceId;
    if (!workspaceId) throw new ToolFailure("workspaceId is required.", "workspace_required");
    return text(await auditWorkspace(gql, { ...args, workspaceId }, extra?.signal)) as CallToolResult;
  });
}
