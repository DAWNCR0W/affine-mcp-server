import * as Y from "yjs";
import { richTextValueToDeltas } from "./markdown/richText.js";
import type { TextDelta } from "./markdown/types.js";

export type TableStorage = "nested" | "flat";
type Axis = "row" | "column";
type Block = Y.Map<unknown>;

function field(value: unknown, key: string): unknown {
  if (value instanceof Y.Map) return value.get(key);
  if (value && typeof value === "object" && Object.hasOwn(value, key)) {
    return (value as Record<string, unknown>)[key];
  }
}

/** Older snapshots use nested maps or records. Newer ones use dotted keys. */
export function tableAxisEntries(block: Block, axis: Axis, storage: TableStorage) {
  const entries: Array<{ id: string; order: string }> = [];
  const prop = "prop:" + axis + "s";
  if (storage === "nested") {
    const value = block.get(prop);
    const values = value instanceof Y.Map ? value : Object.entries(value ?? {});
    for (const [id, entry] of values) {
      const order = field(entry, "order");
      entries.push({ id, order: typeof order === "string" ? order : id });
    }
  } else {
    const prefix = prop + ".";
    for (const [key, order] of block) {
      if (!key.startsWith(prefix) || !key.endsWith(".order")) continue;
      const id = key.slice(prefix.length, -".order".length);
      if (id && !id.includes(".")) entries.push({ id, order: typeof order === "string" ? order : id });
    }
  }
  return entries.sort((a, b) => a.order < b.order ? -1 : a.order > b.order ? 1 : 0);
}

/** Read a native width without changing the column's storage shape. */
export function readTableColumnWidth(block: Block, columnId: string, storage?: TableStorage): number | null {
  const columns = block.get("prop:columns");
  const width = storage !== "flat" && columns && typeof columns === "object"
    ? field(field(columns, columnId), "width")
    : block.get("prop:columns." + columnId + ".width");
  return typeof width === "number" && Number.isFinite(width) ? width : null;
}

export function readTableCell(block: Block, rowId: string, columnId: string, storage: TableStorage) {
  const key = rowId + ":" + columnId;
  const payload = storage === "flat"
    ? block.get("prop:cells." + key + ".text")
    : field(block.get("prop:cells"), key);
  const value = payload instanceof Y.Map || (payload && typeof payload === "object" && Object.hasOwn(payload, "text"))
    ? field(payload, "text")
    : payload;
  const deltas = richTextValueToDeltas(value) ?? [];
  return { text: deltas.map(delta => delta.insert).join(""), deltas };
}

/** Decode visible cells in display order. A bounded supplement may omit a
 * sparse grid that cannot fit its Markdown budget even with every cell empty. */
export function extractTableData(block: Block, maxCells = Infinity) {
  let storage: TableStorage = "nested";
  let rows = tableAxisEntries(block, "row", storage);
  let columns = tableAxisEntries(block, "column", storage);
  if (!rows.length || !columns.length) {
    storage = "flat";
    rows = tableAxisEntries(block, "row", storage);
    columns = tableAxisEntries(block, "column", storage);
  }
  if (!rows.length || !columns.length || rows.length * columns.length > maxCells) return null;

  const tableData: string[][] = [];
  const tableCellDeltas: TextDelta[][][] = [];
  for (const row of rows) {
    const values: string[] = [];
    const formatted: TextDelta[][] = [];
    for (const column of columns) {
      const cell = readTableCell(block, row.id, column.id, storage);
      values.push(cell.text);
      formatted.push(cell.deltas);
    }
    tableData.push(values);
    tableCellDeltas.push(formatted);
  }
  return {
    tableData, tableCellDeltas,
    columnWidths: columns.map(column => readTableColumnWidth(block, column.id, storage)),
  };
}
