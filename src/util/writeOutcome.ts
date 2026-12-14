import { toolError, type ToolErrorOptions } from "./mcp.js";

// Only trusted pre-dispatch paths may attest that a failed request never
// attempted a write. A backend error or a retryable hint cannot prove this.
const notApplied = new WeakSet<object>();

export function markWriteNotApplied<T extends object>(value: T): T {
  notApplied.add(value);
  return value;
}

export function writeNotApplied(error: unknown, options?: ToolErrorOptions) {
  const result = toolError(error, options);
  markWriteNotApplied(result.structuredContent);
  return result;
}

export function isWriteNotApplied(value: unknown): boolean {
  return !!value && typeof value === "object" && notApplied.has(value);
}
