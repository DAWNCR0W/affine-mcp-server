import { MAX_DATABASE_SYNC_CELL_BYTES } from "./databaseSyncCsv.js";

const decimalPattern = /^[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[-+]?\d+)?$/i;

function decimalIdentity(value: string): string {
  const [significand, exponent = "0"] = value.toLowerCase().split("e");
  const [whole, fraction = ""] = significand.replace(/^[+-]/, "").split(".");
  const digits = (whole + fraction).replace(/^0+/, "");
  if (!digits) return "0";
  const coefficient = digits.replace(/0+$/, "");
  return `${significand.startsWith("-") ? "-" : ""}${coefficient}e${Number(exponent) - fraction.length + digits.length - coefficient.length}`;
}

// Number columns store doubles. Reject a CSV or legacy text identifier when
// conversion would merge it with another, distinct external key.
export function normalizeDatabaseNumericKey(value: unknown): number {
  const source = typeof value === "string" ? value.trim() : undefined;
  if (source?.length && !decimalPattern.test(source)) throw new Error("Expected a finite decimal numeric key.");
  const number = source ? Number(source) : value;
  if (typeof number !== "number" || !Number.isFinite(number)) throw new Error("Expected a finite decimal numeric key.");
  if ((Number.isInteger(number) && !Number.isSafeInteger(number)) ||
      (source !== undefined && decimalIdentity(source) !== decimalIdentity(String(number)))) {
    throw new Error("Numeric external key cannot be represented without rounding. Use a text key column.");
  }
  return number === 0 ? 0 : number;
}

// Use canonical values for planning and readback. Keep coercion at the CSV boundary.
export function normalizeDatabaseSyncValue(type: string, value: unknown, fromCsv: boolean): unknown {
  const content = typeof value === "string" ? value : JSON.stringify(value) ?? "";
  if (Buffer.byteLength(content, "utf8") > MAX_DATABASE_SYNC_CELL_BYTES) {
    throw new Error("Cell exceeds 32 KiB.");
  }
  const text = typeof value === "string" ? value : undefined;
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
      const number = fromCsv && text !== undefined && decimalPattern.test(text.trim())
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
      const day = /^((?:\d{4}|[+-]\d{6})-\d{2}-\d{2})(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))?$/.exec(source)?.[1];
      const utcDay = day ? Date.parse(day) : NaN;
      const timestamp = typeof value === "number" ? value
        : Number.isFinite(utcDay) && new Date(utcDay).toISOString().startsWith(`${day}T`) ? Date.parse(source) : NaN;
      const storedTimestamp = new Date(timestamp).getTime();
      if (Number.isFinite(storedTimestamp)) return storedTimestamp;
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
