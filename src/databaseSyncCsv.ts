export const MAX_DATABASE_CSV_BYTES = 2 * 1024 * 1024;
export const MAX_DATABASE_SYNC_ROWS = 200;
export const MAX_DATABASE_SYNC_COLUMNS = 200;
export const MAX_DATABASE_SYNC_CELL_BYTES = 32 * 1024;

// Keep embedded line endings in quoted fields and let unquoted CRLF delimit records.
export function parseDatabaseCsv(csv: string): string[][] {
  if (Buffer.byteLength(csv, "utf8") > MAX_DATABASE_CSV_BYTES) throw new Error("CSV exceeds 2 MiB.");
  const records: string[][] = [];
  let row: string[] = [];
  let start = csv.charCodeAt(0) === 0xfeff ? 1 : 0;
  let index = start;
  while (index < csv.length) {
    start = index;
    let value: string;
    if (csv[index] === '"') {
      start = ++index;
      while ((index = csv.indexOf('"', index)) !== -1 && csv[index + 1] === '"') index += 2;
      if (index < 0) throw new Error(`Unclosed quoted CSV field in record ${records.length + 1}.`);
      value = csv.slice(start, index++).replace(/""/g, '"');
    } else {
      while (index < csv.length && ![",", "\r", "\n", '"'].includes(csv[index])) index++;
      value = csv.slice(start, index);
    }
    if (Buffer.byteLength(value, "utf8") > MAX_DATABASE_SYNC_CELL_BYTES) throw new Error("CSV field exceeds 32 KiB.");
    row.push(value);
    if (row.length > MAX_DATABASE_SYNC_COLUMNS) throw new Error("CSV has more than 200 columns.");
    const next = csv[index++];
    if (next === ",") {
      if (index < csv.length) continue;
      row.push("");
      if (row.length > MAX_DATABASE_SYNC_COLUMNS) throw new Error("CSV has more than 200 columns.");
    } else if (next === "\r") {
      if (csv[index] === "\n") index++;
    } else if (next !== "\n" && next !== undefined) {
      throw new Error(`Unexpected characters in CSV record ${records.length + 1}.`);
    }
    records.push(row);
    if (records.length > MAX_DATABASE_SYNC_ROWS + 1) throw new Error("CSV has more than 200 data rows.");
    row = [];
  }
  return records;
}

const spreadsheetFormula = /^[\s\ufeff]*[=+\-@]/;

// Prefix formula-looking text for spreadsheets. Escape a literal leading apostrophe
// too, so leading apostrophes in a server export can be restored by a server import.
export function unescapeDatabaseCsvText(value: string): string {
  if (value.startsWith("'") && (value[1] === "'" || spreadsheetFormula.test(value.slice(1)))) {
    return value.slice(1);
  }
  return value;
}

export function formatDatabaseCsv(rows: Iterable<unknown[]>): string {
  const records: string[] = [];
  let totalBytes = 0;
  for (const row of rows) {
    const record = row.map(value => {
      const field = value == null ? "" : typeof value === "object" ? JSON.stringify(value) : String(value);
      const text = typeof value === "string" && (field.startsWith("'") || spreadsheetFormula.test(field))
        ? "'" + field : field;
      if (Buffer.byteLength(text, "utf8") > MAX_DATABASE_SYNC_CELL_BYTES) throw new Error("CSV field exceeds 32 KiB.");
      return /[",\r\n]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
    }).join(",") + "\r\n";
    totalBytes += Buffer.byteLength(record, "utf8");
    if (totalBytes > MAX_DATABASE_CSV_BYTES) throw new Error("CSV export exceeds 2 MiB.");
    records.push(record);
  }
  return records.join("");
}
