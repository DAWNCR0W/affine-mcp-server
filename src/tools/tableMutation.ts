import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { generateKeyBetween, generateNKeysBetween } from "fractional-indexing";
import * as Y from "yjs";
import { z } from "zod/v3";
import type { TextDelta } from "../markdown/types.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

export const MAX_TABLE_ROWS = 1000;
export const MAX_TABLE_COLUMNS = 100;
export const MAX_TABLE_CELLS = 5000;

type Block = Y.Map<unknown>;
type Axis = "row" | "column";
type Entry = { id: string; order: string };
type AxisWrites = Array<[id: string, properties: Record<string, unknown>]>;
type Target = { workspaceId?: string; docId: string; blockId: string };
type MutationResult = {
  index: number;
  ok?: true;
  rowId?: string;
  columnId?: string;
  added?: number;
  rowIds?: string[];
  rowCount?: number;
  columnCount?: number;
};

function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    return value as Record<string, unknown>;
  }
  return undefined;
}

function field(value: unknown, key: string): unknown {
  return value instanceof Y.Map ? value.get(key) : record(value)?.[key];
}

function orderedEntries(entries: Array<[string, unknown]>): Entry[] {
  return entries.map(([id, rawOrder]) => ({ id, order: typeof rawOrder === "string" ? rawOrder : id }))
    .sort((a, b) => a.order < b.order ? -1 : a.order > b.order ? 1 : 0);
}

function nestedAxis(block: Block, axis: Axis) {
  const prop = `prop:${axis}s`;
  const container = block.get(prop);
  const values = container instanceof Y.Map ? [...container.entries()] : Object.entries(record(container) ?? {});
  const entries = orderedEntries(values.map(([id, entry]) => [id, field(entry, "order")]));
  return {
    entries,
    writeAll(writes: AxisWrites) {
      if (container instanceof Y.Map) {
        for (const [id, properties] of writes) {
          const current = container.get(id);
          if (current instanceof Y.Map) {
            for (const [key, value] of Object.entries(properties)) current.set(key, value);
          } else if (record(current)) {
            container.set(id, { ...record(current), ...properties });
          } else {
            container.set(id, new Y.Map(Object.entries(properties)));
          }
        }
      } else {
        const current = record(block.get(prop)) ?? {};
        const replacements = Object.fromEntries(writes.map(([id, properties]) => [
          id, { ...record(current[id]), ...properties },
        ]));
        block.set(prop, { ...current, ...replacements });
      }
    },
    remove(id: string) {
      if (container instanceof Y.Map) {
        container.delete(id);
      } else {
        const current = { ...record(block.get(prop)) };
        delete current[id];
        block.set(prop, current);
      }
    },
  };
}

function flatAxis(block: Block, axis: Axis) {
  const prefix = `prop:${axis}s.`;
  const entries = orderedEntries([...block.entries()].flatMap(([key, value]) => {
    if (!key.startsWith(prefix) || !key.endsWith(".order")) return [];
    const id = key.slice(prefix.length, -".order".length);
    return id && !id.includes(".") ? [[id, value]] : [];
  }));
  return {
    entries,
    writeAll(writes: AxisWrites) {
      for (const [id, properties] of writes) {
        for (const [key, value] of Object.entries(properties)) block.set(`${prefix}${id}.${key}`, value);
      }
    },
    remove(id: string) {
      for (const key of [...block.keys()]) if (key.startsWith(`${prefix}${id}.`)) block.delete(key);
    },
  };
}

// Resolve the storage once before any destructive mutation. Empty legacy
// containers may coexist with a flat layout, but two populated layouts would
// cause edits to disappear or bring old cells back after a later deletion.
export function writableTableLayout(block: Block) {
  let nested = false;
  for (const key of ["prop:rows", "prop:columns", "prop:cells"]) {
    const value = block.get(key);
    if (value == null) continue;
    if (value instanceof Y.Map) nested ||= value.size > 0;
    else if (record(value)) nested ||= Object.keys(value as object).length > 0;
    else throw new Error(`Unsupported storage for table ${key}.`);
  }
  for (const key of block.keys()) {
    if (!/^prop:(rows|columns|cells)\./.test(key)) continue;
    if (nested) throw new Error("Table mixes flat and nested storage. Resolve the conflicting layout before editing.");
    if (/^prop:(rows|columns)\./.test(key) && key.endsWith(".order") && !/^prop:(rows|columns)\.[^.]+\.order$/.test(key)) {
      throw new Error("Invalid flat table row or column ID.");
    }
  }
  const row = nested ? nestedAxis(block, "row") : flatAxis(block, "row");
  const column = nested ? nestedAxis(block, "column") : flatAxis(block, "column");
  for (const { entries } of [row, column]) {
    const orders = new Set<string>();
    for (const { id, order } of entries) {
      if (!id || id.includes(":")) throw new Error("Invalid table row or column ID.");
      if (orders.has(order)) throw new Error("Ambiguous table layout with duplicate order keys.");
      orders.add(order);
    }
  }
  if (!row.entries.length || !column.entries.length) {
    throw new Error("Table has no readable row/column layout.");
  }
  return {
    row,
    column,
    insertCell(key: string, text: Y.Text) {
      if (!nested) {
        block.set(`prop:cells.${key}.text`, text);
        return;
      }
      const existing = block.get("prop:cells");
      const cells: Y.Map<unknown> = existing instanceof Y.Map ? existing : new Y.Map(Object.entries(record(existing) ?? {}));
      if (cells !== existing) block.set("prop:cells", cells);
      cells.set(key, new Y.Map([["text", text]]));
    },
    deleteCells(axis: Axis, id: string) {
      const matches = (key: string) => axis === "row" ? key.startsWith(`${id}:`) : key.endsWith(`:${id}`);
      if (nested) {
        const cells = block.get("prop:cells");
        if (cells instanceof Y.Map) {
          for (const key of [...cells.keys()]) if (matches(key)) cells.delete(key);
        } else if (record(cells)) {
          block.set("prop:cells", Object.fromEntries(Object.entries(record(cells)!).filter(([key]) => !matches(key))));
        }
      } else {
        for (const key of [...block.keys()]) {
          const cell = /^prop:cells\.([^.]+)\./.exec(key)?.[1];
          if (cell && matches(cell)) block.delete(key);
        }
      }
    },
  };
}

function checkIndex(axis: Axis, index: number, max: number) {
  if (index < 0 || index > max) throw new Error(`Table ${axis} index ${index} is out of range (expected 0-${max}).`);
}

function insertionOrder(entries: Entry[], index: number) {
  try {
    return { order: generateKeyBetween(entries[index - 1]?.order ?? null, entries[index]?.order ?? null) };
  } catch {
    // Older servers used non-fractional order keys. Preserve the visible order
    // and IDs when repairing such a table so its entries stay editable in AFFiNE.
    const keys = generateNKeysBetween(null, null, entries.length + 1);
    const [order] = keys.splice(index, 1);
    return { order, replacementOrders: keys };
  }
}

export function registerTableMutationTools(server: McpServer, deps: {
  docId: z.ZodType<string>;
  delta: z.ZodType<TextDelta>;
  width: z.ZodType<number>;
  generateId: () => string;
  makeCellText: (content: string | TextDelta[], header: boolean) => Y.Text;
  mutate: (target: Target, edit: (block: Block) => MutationResult) => Promise<CallToolResult>;
}) {
  const target = { workspaceId: z.string().optional(), docId: deps.docId, blockId: z.string().min(1) };
  const index = z.number().int().nonnegative().describe("Zero-based index.");
  const insertIndex = index.optional().describe("Zero-based insertion position. Omit to append.");
  const deltas = z.array(deps.delta);
  const richText = z.union([z.string(), deltas]);

  function insertColumn(args: Target & { index?: number; header?: string | TextDelta[]; width?: number }) {
    return deps.mutate(args, block => {
      const table = writableTableLayout(block);
      if (table.row.entries.length > MAX_TABLE_CELLS) {
        throw new Error(`Table insertion supports at most ${MAX_TABLE_CELLS} new cells per request.`);
      }
      const { entries, writeAll } = table.column;
      const at = args.index ?? entries.length;
      checkIndex("column", at, entries.length);
      const texts = table.row.entries.map((_, i) => deps.makeCellText(i === 0 ? args.header ?? "" : "", i === 0));
      const { order, replacementOrders } = insertionOrder(entries, at);
      const id = deps.generateId();
      const writes: AxisWrites = replacementOrders ? entries.map((entry, i) => [entry.id, { order: replacementOrders[i] }]) : [];
      writes.push([id, { columnId: id, order, ...(args.width === undefined ? {} : { width: args.width }) }]);
      writeAll(writes);
      table.row.entries.forEach(({ id: rowId }, i) => {
        table.insertCell(`${rowId}:${id}`, texts[i]);
      });
      return { ok: true, columnId: id, index: at };
    });
  }

  function remove(axis: Axis, args: Target & { index: number }) {
    return deps.mutate(args, block => {
      const table = writableTableLayout(block);
      const { entries, remove } = table[axis];
      checkIndex(axis, args.index, entries.length - 1);
      if (entries.length === 1) throw new Error(`Cannot delete the final table ${axis}.`);
      const { id } = entries[args.index];
      remove(id);
      table.deleteCells(axis, id);
      return { ok: true, [axis === "row" ? "rowId" : "columnId"]: id, index: args.index };
    });
  }

  server.registerTool("add_table_rows", {
    title: "Add Table Rows",
    description: "Add rows to an existing AFFiNE table, preserving its header, cells, and column widths. Append by default or insert at a zero-based index after the header.",
    inputSchema: {
      ...target,
      index: z.number().int().min(1).optional().describe("Zero-based position of the first new row, from 1 through the current row count. Omit to append. Row 0 is the header."),
      rows: z.array(z.array(richText)).min(1).max(MAX_TABLE_CELLS).optional().describe("Rows to add. Each supplied row must contain exactly one rich-text cell per existing column. Omit to add one empty row."),
    },
  }, args => deps.mutate(args, block => {
    const table = writableTableLayout(block);
    if ((args.rows?.length ?? 1) * table.column.entries.length > MAX_TABLE_CELLS) {
      throw new Error(`Table insertion supports at most ${MAX_TABLE_CELLS} new cells per request.`);
    }
    const index = args.index ?? table.row.entries.length;
    checkIndex("row", index, table.row.entries.length);
    const rows = args.rows ?? [table.column.entries.map(() => "")];
    const texts = rows.map((cells, rowIndex) => {
      if (cells.length !== table.column.entries.length) {
        throw new Error(`Table row ${rowIndex} has ${cells.length} cells; expected ${table.column.entries.length} columns.`);
      }
      return cells.map(content => deps.makeCellText(content, false));
    });
    let orders: string[];
    const writes: AxisWrites = [];
    try {
      orders = generateNKeysBetween(table.row.entries[index - 1]?.order ?? null, table.row.entries[index]?.order ?? null, texts.length);
    } catch {
      const replacement = generateNKeysBetween(null, null, table.row.entries.length + texts.length);
      orders = replacement.splice(index, texts.length);
      table.row.entries.forEach((entry, i) => writes.push([entry.id, { order: replacement[i] }]));
    }
    const rowIds = texts.map(() => deps.generateId());
    rowIds.forEach((rowId, i) => writes.push([rowId, { rowId, order: orders[i] }]));
    table.row.writeAll(writes);
    rowIds.forEach((rowId, i) => {
      table.column.entries.forEach(({ id: columnId }, j) => table.insertCell(`${rowId}:${columnId}`, texts[i][j]));
    });
    return { added: rowIds.length, rowIds, index, rowCount: table.row.entries.length + rowIds.length, columnCount: table.column.entries.length };
  }));

  server.registerTool("delete_table_row", {
    title: "Delete Table Row",
    description: "Delete a row and its cells from a native AFFiNE table. A header-only table is valid. The final row is protected.",
    inputSchema: { ...target, index },
  }, args => remove("row", args));

  server.registerTool("insert_table_column", {
    title: "Insert Table Column",
    description: "Insert a column into a native AFFiNE table while preserving existing cells and widths. The column is appended by default.",
    inputSchema: {
      ...target, index: insertIndex,
      header: richText.optional().describe("Initial first-row cell. All other cells start empty."),
      width: deps.width.optional().describe("Width in pixels. Omit to use automatic sizing."),
    },
  }, insertColumn);

  server.registerTool("delete_table_column", {
    title: "Delete Table Column",
    description: "Delete a column and its cells from a native AFFiNE table. The final column is protected.",
    inputSchema: { ...target, index },
  }, args => remove("column", args));
}
