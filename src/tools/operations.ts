import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { OperationId, type OperationRegistry } from "../operations.js";
import { text } from "../util/mcp.js";

export function registerOperationTools(server: McpServer, operations: OperationRegistry): void {
  server.registerTool("get_operation_status", {
    title: "Get Operation Status",
    description: "Check the local receipt for an operation ID submitted by the current caller. An uncertain result may already have changed AFFiNE. An unknown result only means this store has no record for the caller and ID.",
    inputSchema: { operationId: OperationId },
  }, async ({ operationId }, extra) => text(await operations.status(operationId, extra)) as CallToolResult);
}
