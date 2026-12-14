import { MAX_DATABASE_SYNC_CELL_BYTES, unescapeDatabaseCsvText } from "./databaseSyncCsv.js";

// Use canonical values for planning and readback. Keep coercion at the CSV boundary.
export function normalizeDatabaseSyncValue(type: string, value: unknown, fromCsv: boolean): unknown {
  const content = typeof value === "string" ? value : JSON.stringify(value) ?? "";
  if (Buffer.byteLength(content, "utf8") > MAX_DATABASE_SYNC_CELL_BYTES) {
    throw new Error("Cell exceeds 32 KiB.");
  }
  const text = typeof value === "string" ? (fromCsv ? unescapeDatabaseCsvText(value) : value) : undefined;
  switch (type) {
    case "title":
    case "rich-text":
      if (text !== undefined) return text;
      if (!fromCsv && value === null) return "";
      if (!fromCsv && Array.isArray(value)) return value;
      throw new Error("Expected text or rich-text deltas.");
    case "link":
    case "select":
      if (text !== undefined && (type === "link" || text.trim())) return text;
      throw new Error("Expected text.");
    case "number": {
      const number = fromCsv && text !== undefined && /^[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[-+]?\d+)?$/i.test(text.trim())
        ? Number(text) : value;
      if (typeof number === "number" && Number.isFinite(number)) return number === 0 ? 0 : number;
      throw new Error("Expected a finite decimal number.");
    }
    case "checkbox":
      if (typeof value === "boolean") return value;
      if (fromCsv && text !== undefined) {
        const boolean = text.trim().toLowerCase();
        if (["true", "1", "yes"].includes(boolean)) return true;
        if (["false", "0", "no"].includes(boolean)) return false;
      }
      throw new Error("Expected true or false.");
    case "date": {
      const source = text?.trim() ?? "";
      const iso = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2}))?$/;
      const utcDay = Date.parse(source.slice(0, 10));
      const normalizedDay = Number.isFinite(utcDay) ? new Date(utcDay).toISOString().slice(0, 10) : "";
      const timestamp = typeof value === "number" ? value
        : iso.test(source) && normalizedDay === source.slice(0, 10) ? Date.parse(source) : NaN;
      if (Number.isFinite(new Date(timestamp).getTime())) return timestamp;
      throw new Error("Expected a valid ISO date, timezone-qualified timestamp, or epoch milliseconds.");
    }
    case "multi-select":
    case "attachment": {
      let entries = value;
      if (fromCsv && text !== undefined) {
        try { entries = JSON.parse(text); } catch { throw new Error("Expected a JSON array in the CSV field."); }
      }
      if (type === "attachment" && !fromCsv && entries !== null && typeof entries === "object" && !Array.isArray(entries)) {
        entries = [entries];
      }
      if (Array.isArray(entries) && (type === "attachment"
        || entries.every(entry => typeof entry === "string" && entry.trim()) && new Set(entries).size === entries.length)) {
        return entries;
      }
      throw new Error(type === "attachment" ? "Expected an array of attachment references." : "Expected an array of unique option labels.");
    }
    default:
      throw new Error(`Column type '${type}' is not writable by database sync.`);
  }
}
