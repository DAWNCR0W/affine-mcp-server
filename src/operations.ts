import { createHash, createHmac, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, open, realpath, rename, unlink } from "node:fs/promises";
import path from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z, type ZodRawShape } from "zod/v3";
import { requiredApplyRevision } from "./toolCoordination.js";
import { text, toolError, ToolFailure } from "./util/mcp.js";
import { isWriteNotApplied, writeNotApplied } from "./util/writeOutcome.js";

export const OPERATION_TOOLS = new Set([
  "create_doc", "create_doc_from_markdown", "create_semantic_page", "instantiate_template_native",
  "append_block", "append_markdown", "patch_doc_markdown", "replace_section", "replace_doc_with_markdown",
  "upsert_database_rows", "add_database_row", "add_database_rows", "import_database_csv",
  "mermaid_to_canvas", "auto_layout_canvas", "revert_doc_snapshot", "restore_workspace_backup",
]);
const APPLY_MODE_TOOLS = new Set(["mermaid_to_canvas", "auto_layout_canvas"]);

export const OperationId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/).describe(
  "Caller-generated opaque ID for one operation. Use a new random UUID for each intended write. Never include secrets.",
);

const SLOTS_PER_BUCKET = 32;
const MAX_RECORD_BYTES = 8_192;
const MAX_FINGERPRINT_BYTES = 4 * 1024 * 1024;
const RECORD_FORMAT = 1;
// The key namespace is independent of the record format so upgrades can keep
// recognizing previously used IDs even if their records need migration.
const KEY_NAMESPACE = "affine-mcp-operation";
const DIGEST = /^[a-f0-9]{64}$/;
const AFFINE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const RECEIPT_ID_FIELDS = ["workspaceId", "docId", "blockId", "databaseBlockId", "rowBlockId", "surfaceBlockId"] as const;
const RECEIPT_LIST_FIELDS = ["blockIds", "rowBlockIds"] as const;
const activeRecords = new Set<string>();

const safeIdentifier = z.string().regex(AFFINE_ID);
const SafeReceipt = z.object({
  workspaceId: safeIdentifier.optional(),
  docId: safeIdentifier.optional(),
  blockId: safeIdentifier.optional(),
  databaseBlockId: safeIdentifier.optional(),
  rowBlockId: safeIdentifier.optional(),
  surfaceBlockId: safeIdentifier.optional(),
  blockIds: z.array(safeIdentifier).max(16).optional(),
  rowBlockIds: z.array(safeIdentifier).max(16).optional(),
  revision: z.string().regex(DIGEST).nullable().optional(),
}).strict();

const RecordFormat = z.object({
  format: z.literal(RECORD_FORMAT),
  key: z.string().regex(DIGEST),
  fingerprint: z.string().regex(DIGEST),
  tool: z.string().min(1).max(64).regex(/^[a-z][a-z0-9_]*$/),
  state: z.enum(["started", "applied", "not_applied", "uncertain"]),
  startedAt: z.string().datetime(),
  finishedAt: z.string().datetime().optional(),
  receipt: SafeReceipt.optional(),
}).strict();

type OperationRecord = z.infer<typeof RecordFormat>;
type JsonArgs = Record<string, unknown>;
type Handler = (args: JsonArgs, extra: any) => CallToolResult | Promise<CallToolResult>;
type ConfirmationValidator = (payload: JsonArgs) => boolean;
type Scope = string | ((extra: any) => string | undefined | Promise<string | undefined>);
export const OPERATION_STATES = ["unknown", "in_progress", "applied", "not_applied", "uncertain"] as const;
type PublicState = typeof OPERATION_STATES[number];

const CHECK_TARGET = "Inspect the target in AFFiNE before retrying. Use a new ID only after confirming what still needs to be applied.";
const RETRY_NOT_APPLIED = "Resolve the original rejection and use a new ID to submit the write.";
const SCOPE_HELP = "Connect with a stable authenticated identity before using operation IDs.";

function failure(code: string, message: string, recovery: string) {
  return new ToolFailure(message, code, recovery);
}

function stateUnavailable() {
  return failure(
    "operation_store_unavailable",
    "The operation store could not be read or written safely.",
    "Check the configured operation directory, ownership, permissions, and available disk space. An unavailable status does not establish that a write was never applied.",
  );
}

function hasCode(error: unknown, code: string): boolean {
  return !!error && typeof error === "object" && "code" in error && error.code === code;
}

function keyFor(scope: string, operationId: string): string {
  return createHash("sha256").update(JSON.stringify([KEY_NAMESPACE, scope, operationId])).digest("hex");
}

/** Feed canonical JSON to the HMAC without constructing or retaining a copy of the call arguments. */
function fingerprintFor(scope: string, name: string, context: readonly unknown[], args: JsonArgs): string {
  const hash = createHmac("sha256", scope);
  let length = 0;
  function chunk(value: string) {
    length += Buffer.byteLength(value);
    if (length > MAX_FINGERPRINT_BYTES) throw new RangeError("Operation inputs exceed the size limit.");
    hash.update(value);
  }
  function visit(value: unknown, depth: number): void {
    if (depth > 80) throw new RangeError("Operation inputs exceed the nesting limit.");
    if (typeof value === "number" && !Number.isFinite(value)) throw new TypeError("Operation arguments need finite numbers.");
    if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      chunk(JSON.stringify(value));
      return;
    }
    if (Array.isArray(value)) {
      chunk("[");
      for (let i = 0; i < value.length; i += 1) {
        if (i > 0) chunk(",");
        visit(value[i] ?? null, depth + 1);
      }
      chunk("]");
      return;
    }
    if (!value || typeof value !== "object" ||
        (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) {
      throw new TypeError("Operation arguments must use JSON values.");
    }
    const record = value as JsonArgs;
    const keys = Object.keys(record).filter(key => record[key] !== undefined).sort();
    chunk("{");
    for (let i = 0; i < keys.length; i += 1) {
      if (i > 0) chunk(",");
      chunk(JSON.stringify(keys[i]));
      chunk(":");
      visit(record[keys[i]], depth + 1);
    }
    chunk("}");
  }
  try {
    visit([KEY_NAMESPACE, name, context, args], 0);
  } catch {
    throw failure("invalid_arguments", "The operation inputs exceed the supported size, depth, or JSON format.",
      "Reduce the batch size or submit a shallower JSON payload.");
  }
  return hash.digest("hex");
}

function safeReceipt(payload: JsonArgs | undefined) {
  const receipt: JsonArgs = {};
  for (const key of RECEIPT_ID_FIELDS) {
    const value = payload?.[key];
    if (typeof value === "string" && AFFINE_ID.test(value)) receipt[key] = value;
  }
  if (payload?.revision === null || typeof payload?.revision === "string" && DIGEST.test(payload.revision)) {
    receipt.revision = payload.revision;
  }
  for (const key of RECEIPT_LIST_FIELDS) {
    const value = payload?.[key];
    if (Array.isArray(value) && value.length <= 16 && value.every(id => typeof id === "string" && AFFINE_ID.test(id))) {
      receipt[key] = value;
    }
  }
  return Object.keys(receipt).length ? SafeReceipt.parse(receipt) : undefined;
}

function receivedAppliedResult(result: CallToolResult | undefined): boolean {
  const payload = result?.structuredContent;
  if (!payload || !Object.keys(payload).some(key => key !== "text") ||
      result?.isError || payload.ok === false || payload.success === false ||
      payload.applied === false || payload.requiresManualRepair === true ||
      payload.verified === false || payload.revisionMatches === false ||
      payload.error !== undefined || payload.dryRun === true || payload.mode === "preview") return false;
  const status = payload.status;
  return typeof status !== "string" ||
    !["preview", "partial", "failed", "pending", "unknown", "uncertain", "unconfirmed", "not_applied"].includes(status.trim().toLowerCase());
}

async function validateDirectory(directory: string, create: boolean): Promise<string | undefined> {
  const uid = process.getuid?.();
  if (uid === undefined || !path.isAbsolute(directory)) throw stateUnavailable();
  directory = path.resolve(directory);
  if (create) await mkdir(directory, { recursive: true, mode: 0o700 });
  const leaf = await lstat(directory).catch(error => {
    if (!create && hasCode(error, "ENOENT")) return undefined;
    throw error;
  });
  if (!leaf) return;
  if (!leaf.isDirectory() || leaf.uid !== uid || (leaf.mode & 0o7777) !== 0o700) throw stateUnavailable();
  const physicalPath = await realpath(directory);
  const physical = await lstat(physicalPath);
  if (physical.dev !== leaf.dev || physical.ino !== leaf.ino) throw stateUnavailable();
  // A non-sticky writable parent would let another account move this directory
  // and replace it after its ownership and permissions were checked.
  for (let parent = path.dirname(physicalPath); ; parent = path.dirname(parent)) {
    const entry = await lstat(parent);
    if (!entry.isDirectory() || entry.uid !== 0 && entry.uid !== uid ||
        (entry.mode & 0o022) && !(entry.mode & 0o1000)) throw stateUnavailable();
    if (path.dirname(parent) === parent) break;
  }
  return physicalPath;
}

async function syncDirectory(directory: string): Promise<void> {
  const handle = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat();
    if (info.uid !== process.getuid?.() || (info.mode & 0o7777) !== 0o700) throw stateUnavailable();
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function readRecord(file: string): Promise<OperationRecord | undefined> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(error => {
    if (hasCode(error, "ENOENT")) return undefined;
    throw error;
  });
  if (!handle) return;
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o7777) !== 0o600 ||
        info.size === 0 || info.size > MAX_RECORD_BYTES) throw stateUnavailable();
    const data = Buffer.alloc(MAX_RECORD_BYTES + 1);
    const { bytesRead } = await handle.read(data, 0, data.length, 0);
    if (bytesRead !== info.size) throw stateUnavailable();
    return RecordFormat.parse(JSON.parse(data.toString("utf8", 0, bytesRead)));
  } finally {
    await handle.close();
  }
}

/** Install a complete record atomically. A reservation link cannot overwrite another process's record. */
async function installRecord(file: string, record: OperationRecord, replace: boolean): Promise<boolean> {
  const directory = path.dirname(file);
  const temporary = path.join(directory, `.pending-${randomUUID()}`);
  try {
    const handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      await handle.chmod(0o600);
      await handle.writeFile(JSON.stringify(record), "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (replace) {
      await rename(temporary, file);
    } else {
      try {
        await link(temporary, file);
      } catch (error) {
        if (hasCode(error, "EEXIST")) return false;
        throw error;
      }
      await unlink(temporary);
    }
    await syncDirectory(directory);
    return true;
  } finally {
    await unlink(temporary).catch(() => {});
  }
}

function publicOperation(operationId: string, record?: OperationRecord, file?: string) {
  let state: PublicState = "unknown";
  if (record) {
    state = record.state === "started"
      ? file && activeRecords.has(file) ? "in_progress" : "uncertain"
      : record.state;
  }
  return {
    operationId,
    state,
    ...(record ? { tool: record.tool, startedAt: record.startedAt } : {}),
    ...(record?.finishedAt ? { finishedAt: record.finishedAt } : {}),
    ...(record?.receipt ? { receipt: record.receipt } : {}),
    ...(state === "uncertain" ? { recoveryGuidance: CHECK_TARGET } : {}),
    ...(state === "not_applied" ? { recoveryGuidance: RETRY_NOT_APPLIED } : {}),
  };
}

function withOperation(result: CallToolResult, operation: ReturnType<typeof publicOperation>): CallToolResult {
  const guidance = operation.state === "not_applied" ? RETRY_NOT_APPLIED
    : operation.state === "uncertain" && (result.isError || typeof result.structuredContent?.retryable === "boolean")
      ? CHECK_TARGET : undefined;
  const payload = {
    ...result.structuredContent,
    ...(guidance ? {
      retryable: false,
      recoveryGuidance: [result.structuredContent?.recoveryGuidance, guidance]
        .filter(value => typeof value === "string" && value).join(" "),
    } : {}),
    operation,
  };
  const augmented = text(payload);
  return {
    ...result,
    structuredContent: payload,
    content: result.content.length === 1 && result.content[0]?.type === "text"
      ? augmented.content
      : [...result.content, ...text({ operation }).content],
  };
}

function confirmationMatches(
  validate: ConfirmationValidator,
  result: CallToolResult,
  operation: ReturnType<typeof publicOperation>,
): boolean {
  try {
    return validate({ ...result.structuredContent, operation });
  } catch {
    return false;
  }
}

export type OperationRegistry = ReturnType<typeof createOperationRegistry>;

export function createOperationRegistry(options: {
  directory: string;
  scope: Scope;
  fingerprintContext?: readonly unknown[];
}) {
  async function scopeFor(extra: any): Promise<string> {
    const scope = typeof options.scope === "function" ? await options.scope(extra) : options.scope;
    if (typeof scope !== "string" || !scope || scope.length > 2048) {
      throw failure("operation_scope_unavailable", "This request has no stable operation scope.", SCOPE_HELP);
    }
    return scope;
  }

  async function locate(key: string, reservation?: OperationRecord) {
    if (!options.directory) {
      throw failure("operation_store_disabled", "No local operation directory is configured.",
        "Set AFFINE_OPERATION_DIR to an absolute private directory on the MCP server and restart it.");
    }
    try {
      const directory = await validateDirectory(options.directory, Boolean(reservation));
      if (!directory) return {};
      const bucket = key.slice(0, 2);
      // A fixed number of atomic record slots per bucket guarantees a bound
      // even if multiple server processes admit different operation IDs.
      for (let attempt = 0; attempt <= SLOTS_PER_BUCKET; attempt += 1) {
        let available: string | undefined;
        // Search past empty slots. An earlier record may have been removed,
        // but unrelated operation IDs still need their existing receipt.
        for (let i = 0; i < SLOTS_PER_BUCKET; i += 1) {
          const file = path.join(directory, `operation-${bucket}-${i}.json`);
          const record = await readRecord(file);
          if (!record) {
            available ??= file;
            continue;
          }
          if (!record.key.startsWith(bucket)) throw stateUnavailable();
          if (record.key === key) return { file, record };
        }
        if (!reservation) return {};
        if (!available) break;
        if (await installRecord(available, reservation, false)) {
          activeRecords.add(available);
          return { file: available };
        }
      }
      throw failure("operation_capacity_exceeded", "The operation store has no available slot for this ID.",
        "Keep this directory for recovery. Ask the operator to rotate the recorded operation window before resuming.");
    } catch (error) {
      if (error instanceof ToolFailure) throw error;
      throw stateUnavailable();
    }
  }

  return {
    wrap(name: string, inputSchema: ZodRawShape, handler: Handler, validateConfirmation?: ConfirmationValidator) {
      if (!OPERATION_TOOLS.has(name)) return { inputSchema, handler };
      return {
        inputSchema: { ...inputSchema, operationId: OperationId.optional() },
        async handler(args: JsonArgs, extra: any) {
          const { operationId: suppliedOperationId, ...inputs } = args;
          if (suppliedOperationId === undefined) return handler(args, extra);
          const operationId = OperationId.parse(suppliedOperationId);
          if ((Object.hasOwn(inputSchema, "dryRun") && inputs.dryRun !== false) ||
              (APPLY_MODE_TOOLS.has(name) && inputs.mode !== "apply")) {
            throw failure("invalid_arguments", "Preview calls cannot reserve a write operation ID.",
              "Omit operationId for the preview. Include it when submitting the write.");
          }
          const preflightFailure = requiredApplyRevision(name, inputs);
          if (preflightFailure) return toolError(preflightFailure);
          const scope = await scopeFor(extra);
          const key = keyFor(scope, operationId);
          const reservation: OperationRecord = {
            format: RECORD_FORMAT,
            key,
            fingerprint: fingerprintFor(scope, name, options.fingerprintContext ?? [], inputs),
            tool: name,
            state: "started",
            startedAt: new Date().toISOString(),
          };
          const { file, record } = await locate(key, reservation);
          if (!file) throw stateUnavailable();
          if (record) {
            if (record.fingerprint !== reservation.fingerprint || record.tool !== name) {
              throw failure("operation_id_conflict", "This operation ID is already associated with a different request.",
                "Use get_operation_status to inspect the existing operation. Use a new ID for a different intended write.");
            }
            const operation = publicOperation(operationId, record, file);
            const code = operation.state === "applied" ? "operation_already_applied"
              : operation.state === "not_applied" ? "operation_not_applied"
              : operation.state === "in_progress" ? "operation_in_progress" : "operation_outcome_uncertain";
            const message = operation.state === "applied" ? "This write was already applied."
              : operation.state === "not_applied" ? "The earlier request was rejected before writing."
              : operation.state === "in_progress" ? "This write is already running."
                : "A previous attempt may have applied this write.";
            return toolError(message, {
              code, retryable: false, data: { operation },
              recoveryGuidance: operation.state === "applied"
                ? "Use the retained receipt or read the target for its current state."
                : operation.state === "in_progress" ? "Check get_operation_status after the original write finishes."
                  : operation.recoveryGuidance ?? CHECK_TARGET,
            });
          }

          try {
            let result: CallToolResult;
            let rejectedBeforeWrite: boolean;
            try {
              result = extra?.signal?.aborted
                ? writeNotApplied("The write was cancelled before dispatch.", { code: "WRITE_QUEUE_ABORTED" }) as CallToolResult
                : await handler(inputs, extra);
              rejectedBeforeWrite = isWriteNotApplied(result?.structuredContent);
            } catch (error) {
              rejectedBeforeWrite = isWriteNotApplied(error);
              result = toolError(error, { retryable: false }) as CallToolResult;
            }
            let finished: OperationRecord = {
              ...reservation,
              state: rejectedBeforeWrite ? "not_applied"
                : receivedAppliedResult(result) ? "applied" : "uncertain",
              finishedAt: new Date().toISOString(),
              receipt: safeReceipt(result?.structuredContent),
            };
            const invalidConfirmation = finished.state === "applied" && validateConfirmation &&
              !confirmationMatches(validateConfirmation, result, publicOperation(operationId, finished));
            if (invalidConfirmation) {
              finished = { ...finished, state: "uncertain", receipt: undefined };
            }
            try {
              await installRecord(file, finished, true);
            } catch {
              const operation = publicOperation(operationId, { ...reservation, state: "uncertain" });
              return toolError("The write ran but its final operation state could not be persisted.",
                { code: "operation_outcome_uncertain", retryable: false, data: { operation }, recoveryGuidance: CHECK_TARGET });
            }
            const operation = publicOperation(operationId, finished);
            if (invalidConfirmation) {
              return toolError("The tool returned an invalid confirmation after the write was attempted.", {
                code: "operation_outcome_uncertain", retryable: false, data: { operation }, recoveryGuidance: CHECK_TARGET,
              });
            }
            return withOperation(result, operation);
          } finally {
            activeRecords.delete(file);
          }
        },
      };
    },
    async status(operationId: string, extra?: any) {
      const scope = await scopeFor(extra);
      const { file, record } = await locate(keyFor(scope, OperationId.parse(operationId)));
      return publicOperation(operationId, record, file);
    },
  };
}
