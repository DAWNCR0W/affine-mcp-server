import { z } from "zod/v3";
import { validateBaseUrl, VERSION } from "./config.js";
import { parseBooleanFlag } from "./networkSecurity.js";
import { cancelResponseBody } from "./util/httpResponse.js";
import { ToolFailure } from "./util/mcp.js";
import { findWorkspaceSearchSnippet, validSearchId } from "./workspaceSearch.js";

export type NativeMcpMode = "extended" | "native" | "hybrid";

const PROTOCOL_VERSION = "2025-11-25";
const STREAMABLE_PROTOCOL_VERSIONS = new Set([PROTOCOL_VERSION, "2025-06-18", "2025-03-26"]);
const MAX_NATIVE_RESPONSE_BYTES = 2 * 1024 * 1024;
const NATIVE_TIMEOUT_MS = 15_000;
const MAX_NATIVE_SCAN_DOCUMENTS = 20;
const MAX_NATIVE_SCAN_CHARS = 1_000_000;
const SEARCH_UNAVAILABLE = "SEARCH_UNAVAILABLE";

const nativeTools = [
  { name: "native_search", upstreamName: "doc_search" },
  { name: "native_read_document", upstreamName: "read_document" },
] as const;

type WorkspaceInput = { workspaceId?: string; signal?: AbortSignal };
type DocumentInput = WorkspaceInput & { docId: string };
type SearchInput = WorkspaceInput & { query: string; docIds?: string[]; limit?: number };
type CallNative = (method: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>;
type NativeMcpOptions = {
  baseUrl: string;
  workspaceId?: string;
  token?: string;
  allowInsecureHttp?: boolean;
  timeoutMs?: number;
  maxResponseBytes?: number;
};

const searchPayloadSchema = z.object({
  retrieval_mode: z.enum(["hybrid", "lexical", "vector", "scoped"]),
  degraded_reason: z.string().nullable().optional(),
  hits: z.array(z.object({
    doc_id: z.string().min(1),
    title: z.string(),
    excerpt: z.string(),
    visibility: z.string(),
    block_id: z.string().nullish(),
    element_id: z.string().nullish(),
    frame_id: z.string().nullish(),
  })).max(20),
});

export function nativeMode(env: NodeJS.ProcessEnv = process.env): NativeMcpMode {
  const mode = env.AFFINE_MCP_MODE?.trim() || "extended";
  if (mode === "extended" || mode === "native" || mode === "hybrid") return mode;
  throw new Error("AFFINE_MCP_MODE must be extended, native, or hybrid.");
}

export function resolveNativeMcpConfig({
  baseUrl,
  workspaceId,
  token = process.env.AFFINE_NATIVE_MCP_TOKEN,
  allowInsecureHttp,
}: NativeMcpOptions): { endpoint: string; workspaceId: string; token: string } {
  if (!workspaceId || !/^[a-z\d][a-z\d_-]{0,127}$/i.test(workspaceId)) {
    throw new ToolFailure(
      "Native AFFiNE MCP requires a valid configured workspace ID.",
      "native_mcp_workspace_required",
      "Set AFFINE_WORKSPACE_ID to the ID of the workspace that issued the MCP credential.",
    );
  }
  if (!token || token.length > 4096 || !/^aff_mcp_v1\.[A-Za-z\d_-]+\.[A-Za-z\d_-]+$/.test(token)) {
    throw new ToolFailure(
      "Native AFFiNE MCP requires a workspace MCP credential.",
      "native_mcp_auth_required",
      "Create a read-only MCP credential in AFFiNE workspace settings and set AFFINE_NATIVE_MCP_TOKEN.",
    );
  }

  let base: string;
  try {
    const url = new URL(baseUrl);
    if (url.search || url.hash) throw new Error("Unexpected URL suffix.");
    base = validateBaseUrl(baseUrl, {
      label: "AFFINE_BASE_URL",
      allowInsecureHttp: allowInsecureHttp
        ?? parseBooleanFlag("AFFINE_ALLOW_INSECURE_HTTP", process.env.AFFINE_ALLOW_INSECURE_HTTP),
    });
  } catch {
    throw new ToolFailure(
      "Invalid native MCP base URL.",
      "native_mcp_configuration_invalid",
      "Set AFFINE_BASE_URL to the trusted AFFiNE instance URL. Use HTTPS outside loopback.",
    );
  }
  return { endpoint: base + "/api/workspaces/" + workspaceId + "/mcp", token, workspaceId };
}

function invalidResponse(message = "Official AFFiNE MCP returned an invalid response.") {
  return new ToolFailure(message, "native_mcp_invalid_response");
}

function parseJson(data: string): unknown {
  try {
    return JSON.parse(data) as unknown;
  } catch {
    throw invalidResponse();
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function hasResponseId(value: unknown, id: number): boolean {
  const message = record(value);
  return message?.jsonrpc === "2.0" && message.id === id;
}

/** Read the matching SSE event without waiting for the server to close the connection. */
async function readRpcResponse(response: Response, id: number, maxBytes: number): Promise<unknown> {
  const mimeType = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (mimeType !== "application/json" && mimeType !== "text/event-stream") {
    cancelResponseBody(response);
    throw invalidResponse();
  }
  const tooLarge = () => new ToolFailure(
    "Official AFFiNE MCP exceeded the response size limit.",
    "native_mcp_response_too_large",
    "Narrow the search or read a smaller document.",
  );
  if (Number(response.headers.get("content-length")) > maxBytes) {
    cancelResponseBody(response);
    throw tooLarge();
  }
  if (!response.body) throw invalidResponse();
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0;
  let pending = "";
  let eventData: string[] = [];
  let skipLf = false;
  const jsonChunks: string[] = [];

  function collectEvent(input: string): unknown {
    let lineStart = 0;
    for (let i = 0; i < input.length; i++) {
      const char = input[i];
      if (skipLf) {
        skipLf = false;
        if (char === "\n") {
          lineStart = i + 1;
          continue;
        }
      }
      if (char !== "\n" && char !== "\r") continue;
      const line = pending + input.slice(lineStart, i);
      pending = "";
      lineStart = i + 1;
      skipLf = char === "\r";
      if (line.startsWith("data:")) {
        eventData.push(line.slice(5).replace(/^ /, ""));
      } else if (line === "" && eventData.length) {
        const event = parseJson(eventData.join("\n"));
        eventData = [];
        if (hasResponseId(event, id)) return event;
      }
    }
    pending += input.slice(lineStart);
    return undefined;
  }

  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw tooLarge();
      const chunk = decoder.decode(value, { stream: true });
      if (mimeType === "application/json") {
        jsonChunks.push(chunk);
      } else {
        const match = collectEvent(chunk);
        if (match !== undefined) return match;
      }
    }
    const tail = decoder.decode();
    if (mimeType === "application/json") return parseJson(jsonChunks.join("") + tail);
    const match = collectEvent(tail);
    if (match !== undefined) return match;
    throw invalidResponse("Official AFFiNE MCP did not send the expected response event.");
  } catch (error) {
    if (error instanceof TypeError && "code" in error && error.code === "ERR_ENCODING_INVALID_ENCODED_DATA") {
      throw invalidResponse();
    }
    throw error;
  } finally {
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function httpFailure(status: number): ToolFailure {
  if (status === 401) return new ToolFailure(
    "Official AFFiNE MCP rejected the workspace credential.",
    "native_mcp_auth_required",
    "Check the native MCP credential, workspace scope, expiry, and revocation status in AFFiNE.",
  );
  if (status === 403) return new ToolFailure(
    "Official AFFiNE MCP denied access.",
    "native_mcp_access_denied",
    "Check workspace permissions and whether official MCP is enabled on the AFFiNE instance.",
  );
  if (status === 404 || status === 405) return new ToolFailure(
    "The official AFFiNE MCP endpoint is unavailable.",
    "native_mcp_endpoint_unavailable",
    "Check the AFFiNE base URL, workspace ID, and whether the instance supports official MCP.",
  );
  if (status >= 300 && status < 400) return new ToolFailure(
    "Official AFFiNE MCP returned a redirect, which was blocked.",
    "native_mcp_redirect_blocked",
    "Set AFFINE_BASE_URL to the final AFFiNE instance URL.",
  );
  if (status === 429) return new ToolFailure("Official AFFiNE MCP rate limit reached.", "native_mcp_rate_limited");
  if (status >= 500) return new ToolFailure("Official AFFiNE MCP is currently unavailable.", "native_mcp_unavailable");
  return new ToolFailure("Official AFFiNE MCP rejected the request.", "native_mcp_request_rejected");
}

function isSearchUnavailable(message: unknown): boolean {
  return message === SEARCH_UNAVAILABLE || message === "Error executing tool: " + SEARCH_UNAVAILABLE;
}

function searchUnavailable(): ToolFailure {
  return new ToolFailure(
    "Official AFFiNE document search is unavailable on this instance.",
    "native_mcp_search_unavailable",
    "Supply specific docIds to search their Markdown with the native credential. For workspace-wide search, verify the AFFiNE search provider or explicitly use search_workspace in extended or hybrid mode.",
  );
}

function rpcResult(value: unknown, id: number): Record<string, unknown> {
  if (!hasResponseId(value, id)) throw invalidResponse();
  const response = record(value)!;
  if (response.error !== undefined) {
    const upstreamError = record(response.error);
    if (isSearchUnavailable(upstreamError?.message)) throw searchUnavailable();
    if (upstreamError?.code === -32601) {
      throw new ToolFailure("An official AFFiNE MCP operation is unavailable.", "native_mcp_tool_unavailable");
    }
    throw new ToolFailure("Official AFFiNE MCP could not complete the request.", "native_mcp_request_rejected");
  }
  const result = record(response.result);
  if (!result) throw invalidResponse();
  return result;
}

function resultText(result: Record<string, unknown>): string {
  if (result.isError === true) {
    throw new ToolFailure(
      "The official AFFiNE tool could not complete the request.",
      "native_mcp_tool_failed",
      "Check document access, workspace scope and AFFiNE search availability before trying again.",
    );
  }
  if (!Array.isArray(result.content) || !result.content.length) throw invalidResponse();
  return result.content.map(item => {
    const content = record(item);
    if (content?.type !== "text" || typeof content.text !== "string") throw invalidResponse();
    return content.text;
  }).join("\n");
}

function singleErrorText(result: Record<string, unknown>): string | undefined {
  if (result.isError !== true || !Array.isArray(result.content) || result.content.length !== 1) return;
  const content = record(result.content[0]);
  if (content?.type === "text" && typeof content.text === "string") return content.text;
}

function assertReadIdentity(result: Record<string, unknown>, workspaceId: string, docId: string) {
  // The current official response is Markdown text. Verify optional identity
  // metadata against the requested document and the credential's workspace.
  const identity = record(result.structuredContent);
  if ([identity?.docId, identity?.doc_id].some(id => id !== undefined && id !== docId) ||
    [identity?.workspaceId, identity?.workspace_id].some(id => id !== undefined && id !== workspaceId)) {
    throw invalidResponse("Official AFFiNE MCP returned a different document or workspace than requested.");
  }
}

export function createNativeMcpClient(options: NativeMcpOptions) {
  const { endpoint, workspaceId, token } = resolveNativeMcpConfig(options);
  const timeoutMs = options.timeoutMs ?? NATIVE_TIMEOUT_MS;
  const maxBytes = options.maxResponseBytes ?? MAX_NATIVE_RESPONSE_BYTES;
  const redact = (value: string) => value.replaceAll(token, "[redacted]");

  async function request(
    method: string,
    params: Record<string, unknown>,
    signal: AbortSignal,
    protocolVersion?: string,
    id?: number,
  ): Promise<Record<string, unknown>> {
    const response = await fetch(endpoint, {
      method: "POST",
      redirect: "manual",
      headers: {
        "Authorization": "Bearer " + token,
        "Content-Type": "application/json",
        "Accept": "application/json, text/event-stream",
        ...(protocolVersion ? { "MCP-Protocol-Version": protocolVersion } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      signal,
    });
    if (!response.ok) {
      cancelResponseBody(response);
      throw httpFailure(response.status);
    }
    // AFFiNE implements a stateless endpoint. A session header is unexpected and
    // must not change the workspace, origin, or request routing.
    if (response.headers.has("mcp-session-id")) {
      cancelResponseBody(response);
      throw invalidResponse("Official AFFiNE MCP unexpectedly requested a stateful session.");
    }
    if (id === undefined) {
      cancelResponseBody(response);
      return {};
    }
    return rpcResult(await readRpcResponse(response, id, maxBytes), id);
  }

  async function run<T>(
    { workspaceId: requestedWorkspaceId, signal: parentSignal }: WorkspaceInput,
    action: (call: CallNative, signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    if (requestedWorkspaceId !== undefined && requestedWorkspaceId !== workspaceId) {
      throw new ToolFailure(
        "Native MCP access is restricted to its configured workspace.",
        "native_mcp_workspace_mismatch",
        "Use the configured workspace or run a separate instance with a credential for the other workspace.",
      );
    }
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = parentSignal ? AbortSignal.any([parentSignal, timeout]) : timeout;
    try {
      const init = await request("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "affine-mcp-server", version: VERSION },
      }, signal, undefined, 1);
      const protocolVersion = init.protocolVersion;
      if (typeof protocolVersion !== "string" || !STREAMABLE_PROTOCOL_VERSIONS.has(protocolVersion)) {
        throw invalidResponse("Official AFFiNE MCP negotiated an unsupported protocol version.");
      }
      if (!record(record(init.capabilities)?.tools)) {
        throw invalidResponse("The official AFFiNE endpoint did not advertise MCP tools.");
      }
      await request("notifications/initialized", {}, signal, protocolVersion);
      let nextId = 2;
      return await action((method, params) => request(method, params, signal, protocolVersion, nextId++), signal);
    } catch (error) {
      if (parentSignal?.aborted && signal.reason === parentSignal.reason) {
        throw new ToolFailure("Official AFFiNE MCP request cancelled.", "native_mcp_cancelled");
      }
      if (timeout.aborted) {
        throw new ToolFailure("Official AFFiNE MCP request timed out.", "native_mcp_timed_out");
      }
      if (error instanceof ToolFailure) throw error;
      throw new ToolFailure("Could not reach official AFFiNE MCP.", "native_mcp_unavailable");
    }
  }

  async function readResult(call: CallNative, docId: string) {
    const result = await call("tools/call", { name: "read_document", arguments: { docId } });
    assertReadIdentity(result, workspaceId, docId);
    return result;
  }

  async function scanSelectedMarkdown(call: CallNative, input: SearchInput, signal: AbortSignal) {
    const docIds = [...new Set(input.docIds)];
    if (!docIds.length) throw searchUnavailable();
    if (docIds.some(docId => !validSearchId(docId) || docId === workspaceId)) {
      throw new ToolFailure("Native Markdown search requires valid AFFiNE document IDs.", "invalid_arguments");
    }
    const coverage = {
      scope: "selected_documents" as const,
      requestedDocuments: docIds.length,
      scannedDocuments: 0,
      skippedDocuments: 0,
      corpusTruncated: docIds.length > MAX_NATIVE_SCAN_DOCUMENTS,
      resultLimitReached: false,
    };
    const hits: { docId: string; title: string; excerpt: string; visibility: "page" }[] = [];
    let chars = 0;
    for (const docId of docIds.slice(0, MAX_NATIVE_SCAN_DOCUMENTS)) {
      signal.throwIfAborted();
      if (chars >= MAX_NATIVE_SCAN_CHARS) {
        coverage.corpusTruncated = true;
        break;
      }
      let markdown: string;
      try {
        // This is the official read tool and enforces Doc.Read under the same
        // native credential. Never fall back to GraphQL or broader credentials.
        const result = await readResult(call, docId);
        // Upstream reports missing and unreadable documents identically.
        if (singleErrorText(result) === "Doc with id " + docId + " not found.") continue;
        markdown = redact(resultText(result));
      } catch (error) {
        signal.throwIfAborted();
        if (!(error instanceof ToolFailure) || error.code !== "native_mcp_response_too_large") throw error;
        coverage.corpusTruncated = true;
        continue;
      }
      signal.throwIfAborted();
      if (chars + markdown.length > MAX_NATIVE_SCAN_CHARS) {
        coverage.corpusTruncated = true;
        continue;
      }
      coverage.scannedDocuments++;
      chars += markdown.length;
      const excerpt = findWorkspaceSearchSnippet(markdown, input.query);
      if (excerpt === undefined) continue;
      if (hits.length >= (input.limit ?? 10)) {
        coverage.resultLimitReached = true;
      } else {
        // Native read does not independently report a verified title.
        hits.push({ docId: redact(docId), title: "", excerpt, visibility: "page" });
      }
    }
    coverage.skippedDocuments = docIds.length - coverage.scannedDocuments;
    const warnings = ["The official search provider is unavailable. Only Markdown returned by the native read tool was searched."];
    if (coverage.skippedDocuments > 0) warnings.push("Some requested documents could not be scanned.");
    if (coverage.corpusTruncated) warnings.push("The Markdown scan reached a size or document limit. Retry with fewer document IDs.");
    return { workspaceId, retrievalMode: "scoped" as const, degradedReason: SEARCH_UNAVAILABLE, hits, coverage, warnings };
  }

  return {
    discover(input: WorkspaceInput = {}) {
      return run(input, async call => {
        const available = new Set<string>();
        const seenCursors = new Set<string>();
        let cursor: string | undefined;
        do {
          const result = await call("tools/list", cursor ? { cursor } : {});
          if (!Array.isArray(result.tools)) throw invalidResponse();
          for (const tool of result.tools) {
            const name = record(tool)?.name;
            if (typeof name !== "string") throw invalidResponse();
            available.add(name);
          }
          if (result.nextCursor === undefined) break;
          if (typeof result.nextCursor !== "string" || !result.nextCursor || result.nextCursor.length > 1024
            || seenCursors.size >= 3 || seenCursors.has(result.nextCursor)) {
            throw invalidResponse("Official AFFiNE MCP returned invalid tool pagination.");
          }
          cursor = result.nextCursor;
          seenCursors.add(cursor);
        } while (cursor);
        return { workspaceId, tools: nativeTools.filter(tool => available.has(tool.upstreamName)) };
      });
    },
    readDocument(input: DocumentInput) {
      return run(input, async call => {
        const { docId } = input;
        const result = await readResult(call, docId);
        return { workspaceId, docId: redact(docId), markdown: redact(resultText(result)) };
      });
    },
    search(input: SearchInput) {
      return run(input, async (call, signal) => {
        let result: Record<string, unknown>;
        try {
          result = await call("tools/call", {
            name: "doc_search",
            arguments: { query: input.query, doc_ids: input.docIds, limit: input.limit },
          });
          if (isSearchUnavailable(singleErrorText(result))) throw searchUnavailable();
        } catch (error) {
          if (error instanceof ToolFailure && error.code === "native_mcp_search_unavailable") {
            return scanSelectedMarkdown(call, input, signal);
          }
          throw error;
        }
        const parsed = searchPayloadSchema.safeParse(parseJson(resultText(result)));
        if (!parsed.success) throw invalidResponse("Official AFFiNE MCP returned an invalid search result.");
        const { retrieval_mode, degraded_reason, hits } = parsed.data;
        if (hits.length > (input.limit ?? 10)) {
          throw invalidResponse("Official AFFiNE MCP returned more hits than requested.");
        }
        if (input.docIds !== undefined) {
          const allowed = new Set(input.docIds);
          if (hits.some(hit => !allowed.has(hit.doc_id))) {
            throw invalidResponse("Official AFFiNE MCP returned a hit outside the requested documents.");
          }
        }
        // Upstream scoped retrieval may return arbitrary Markdown prefixes.
        // Require actual literal matches in the requested documents instead.
        if (retrieval_mode === "scoped") return scanSelectedMarkdown(call, input, signal);
        return {
          workspaceId,
          retrievalMode: retrieval_mode,
          ...(degraded_reason ? { degradedReason: redact(degraded_reason) } : {}),
          hits: hits.map(hit => ({
            docId: redact(hit.doc_id),
            title: redact(hit.title),
            excerpt: redact(hit.excerpt),
            visibility: redact(hit.visibility),
            ...(hit.block_id != null ? { blockId: redact(hit.block_id) } : {}),
            ...(hit.element_id != null ? { elementId: redact(hit.element_id) } : {}),
            ...(hit.frame_id != null ? { frameId: redact(hit.frame_id) } : {}),
          })),
        };
      });
    },
  };
}
