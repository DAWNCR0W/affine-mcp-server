import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod/v3";
import { text } from "../util/mcp.js";
import { MAX_DATABASE_CSV_BYTES, MAX_DATABASE_SYNC_COLUMNS, MAX_DATABASE_SYNC_ROWS } from "../databaseSyncCsv.js";

const scope = {
  workspaceId: z.string().min(1).optional(),
  docId: z.string().min(1),
  databaseBlockId: z.string().min(1),
};
const syncOptions = {
  ...scope,
  keyColumn: z.string().min(1).describe("External key column ID or unambiguous name. Keys must be unique and nonblank."),
  dryRun: z.boolean().optional().describe("Default true. Set false to apply."),
};
const csv = z.string().max(MAX_DATABASE_CSV_BYTES);
const rows = z.array(z.record(z.unknown())).min(1).max(MAX_DATABASE_SYNC_ROWS);

export type DatabaseSyncScope = z.infer<z.ZodObject<typeof scope>>;
export type DatabaseSyncInput = z.infer<z.ZodObject<typeof syncOptions>> & (
  { rows: Array<Record<string, unknown>> } | { csv: string; spreadsheetEscaped?: boolean }
);
export type DatabaseCsvExportInput = DatabaseSyncScope & { columns?: string[] };

function syncResult(payload: Record<string, unknown>) {
  return { ...text(payload), structuredContent: payload };
}

export function registerDatabaseSyncTools(server: McpServer, handlers: {
  upsert: (input: DatabaseSyncInput) => Promise<Record<string, unknown>>;
  exportCsv: (input: DatabaseCsvExportInput) => Promise<Record<string, unknown>>;
}) {
  server.registerTool("upsert_database_rows", {
    title: "Upsert Database Rows",
    description: "Preview or apply a batch of keyed database rows. Omitted columns keep their values. Repeating the same rows leaves matching rows unchanged.",
    inputSchema: { ...syncOptions, rows },
  }, async input => syncResult(await handlers.upsert(input)));
  server.registerTool("import_database_csv", {
    title: "Import Database CSV",
    description: "Preview or apply CSV rows with a header of column IDs or unambiguous names. Blank cells leave existing values in place.",
    inputSchema: { ...syncOptions, csv, spreadsheetEscaped: z.boolean().optional().describe(
      "Reverse spreadsheet-protection escapes produced by export_database_csv. Omit for ordinary CSV.",
    ) },
  }, async input => syncResult(await handlers.upsert(input)));
  server.registerTool("export_database_csv", {
    title: "Export Database CSV",
    description: "Export the named AFFiNE database as CSV, including a header of column IDs. The export is limited to 200 rows and 2 MiB.",
    inputSchema: { ...scope, columns: z.array(z.string().min(1)).min(1).max(MAX_DATABASE_SYNC_COLUMNS).optional() },
  }, async input => syncResult(await handlers.exportCsv(input)));
}
