import { createInterface } from "node:readline";
import process from "node:process";
import { isJSONRPCErrorResponse, isJSONRPCResultResponse, JSONRPCMessageSchema } from "@modelcontextprotocol/sdk/types.js";
import { fetchResponseBody } from "./util/httpResponse.js";
import { isLoopbackHostname } from "./networkSecurity.js";

const DEFAULT_ENDPOINT = `http://127.0.0.1:${process.env.PORT || "3000"}/mcp`;
const REQUEST_TIMEOUT_MS = Number(process.env.AFFINE_MCP_HTTP_PROXY_TIMEOUT_MS || 60_000);
const CLOSE_TIMEOUT_MS = 5_000;
const SIGNAL_SHUTDOWN_TIMEOUT_MS = CLOSE_TIMEOUT_MS;

type JsonRpcId = string | number | null;
type JsonRpcMessage = {
  id?: JsonRpcId;
  jsonrpc?: string;
  method?: string;
  params?: unknown;
};
type HttpSession = { id: string; protocolVersion?: string };
type PendingRequest = { controller: AbortController; session?: HttpSession };

function requireHttpToken(): string {
  const token = process.env.AFFINE_MCP_HTTP_TOKEN?.trim();
  if (!token) {
    throw new Error("AFFINE_MCP_HTTP_TOKEN is required for the stdio HTTP proxy");
  }
  return token;
}

function loadEndpoint(): string {
  const raw = process.env.AFFINE_MCP_HTTP_PROXY_URL || DEFAULT_ENDPOINT;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("AFFINE_MCP_HTTP_PROXY_URL must be a valid HTTP(S) URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("AFFINE_MCP_HTTP_PROXY_URL must use http or https");
  }
  if (!isLoopbackHostname(url.hostname)) {
    throw new Error("AFFINE_MCP_HTTP_PROXY_URL must target a loopback listener");
  }
  return url.toString();
}

function writeMessage(message: unknown): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function shutdownDeadline(): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, SIGNAL_SHUTDOWN_TIMEOUT_MS);
    timer.unref();
  });
}

function protocolError(id: JsonRpcId | undefined, message: string, code = -32603): void {
  if (id === undefined) return;
  writeMessage({
    jsonrpc: "2.0",
    id,
    error: { code, message },
  });
}

function parseJsonRpcMessages(body: string, contentType: string): unknown[] {
  if (!body.trim()) return [];
  if (!contentType.toLowerCase().includes("text/event-stream")) {
    const parsed = JSON.parse(body);
    return Array.isArray(parsed) ? parsed : [parsed];
  }

  const messages: unknown[] = [];
  for (const event of body.split(/\r?\n\r?\n/)) {
    const data = event
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice("data:".length).trimStart())
      .join("\n");
    if (!data || data === "[DONE]") continue;
    const parsed = JSON.parse(data);
    if (Array.isArray(parsed)) messages.push(...parsed);
    else messages.push(parsed);
  }
  return messages;
}

async function fetchWithTimeout(
  input: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<{ response: Response; body: string }> {
  return fetchResponseBody(
    signal => fetch(input, {
      ...init, redirect: "manual",
      signal: init.signal ? AbortSignal.any([signal, init.signal]) : signal,
    }),
    { label: "MCP HTTP request", timeoutMs },
  );
}

class StdioHttpProxy {
  private session: HttpSession | undefined;
  private initializeMessage: JsonRpcMessage | undefined;
  private closing = false;
  private queue = Promise.resolve();
  private readonly pending = new Map<string | number, PendingRequest>();

  constructor(
    private readonly endpoint: string,
    private readonly token: string,
  ) {}

  forward(message: JsonRpcMessage): void {
    if (this.closing) {
      protocolError(message.id, "MCP stdio proxy is closing");
      return;
    }
    if (message.method === "notifications/cancelled" && message.id === undefined) {
      this.cancelRequest(message);
      return;
    }
    const id = typeof message.id === "string" || typeof message.id === "number" ? message.id : undefined;
    let request: PendingRequest | undefined;
    if (id !== undefined && message.method && message.method !== "initialize") {
      if (this.pending.has(id)) {
        protocolError(id, "A request with this ID is already pending", -32600);
        return;
      }
      request = { controller: new AbortController() };
      this.pending.set(id, request);
    }
    this.queue = this.queue
      .then(() => this.forwardOne(message, true, true, request))
      .catch((error: unknown) => {
        if (request?.controller.signal.aborted) return;
        const detail = error instanceof Error ? error.message : "MCP HTTP proxy request failed";
        protocolError(message.id, detail);
      })
      .finally(() => {
        if (request && id !== undefined) this.pending.delete(id);
      });
  }

  private cancelRequest(message: JsonRpcMessage): void {
    const params = message.params as { requestId?: unknown } | undefined;
    const id = params?.requestId;
    if (typeof id !== "number" && typeof id !== "string") return;
    const request = this.pending.get(id);
    if (!request || request.controller.signal.aborted) return;
    if (request.session) {
      // Notify only the session that received the request. A cancellation
      // must never start a fresh session or replay the operation.
      void this.exchange(message, request.session).catch(() => {});
    }
    request.controller.abort();
  }

  async close(): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    await this.queue;
    const session = this.detachSession();
    if (!session) return;
    await this.deleteSession(session);
  }

  private detachSession(): HttpSession | undefined {
    const session = this.session;
    this.session = undefined;
    return session;
  }

  private async deleteSession(session: HttpSession): Promise<void> {
    try {
      await fetchWithTimeout(
        this.endpoint,
        {
          method: "DELETE",
          headers: this.sessionHeaders(session),
        },
        CLOSE_TIMEOUT_MS,
      );
    } catch {
      // The server idle timeout is the fallback if cleanup cannot be delivered.
    }
  }

  private sessionHeaders(session = this.session): Record<string, string> {
    const headers: Record<string, string> = { Authorization: `Bearer ${this.token}` };
    if (session) {
      headers["mcp-session-id"] = session.id;
      if (session.protocolVersion) headers["mcp-protocol-version"] = session.protocolVersion;
    }
    return headers;
  }

  private async exchange(message: JsonRpcMessage, session = this.session, signal?: AbortSignal) {
    const headers: Record<string, string> = {
      Accept: "application/json, text/event-stream",
      "Content-Type": "application/json",
      ...this.sessionHeaders(session),
    };
    return fetchWithTimeout(this.endpoint, {
      method: "POST", headers, body: JSON.stringify(message), signal,
    }, REQUEST_TIMEOUT_MS);
  }

  private async restoreSession(): Promise<void> {
    this.session = undefined;
    if (!this.initializeMessage) throw new Error("MCP session is not initialized");
    await this.forwardOne(this.initializeMessage, false, false);
    try {
      const { response } = await this.exchange({
        jsonrpc: "2.0", method: "notifications/initialized",
      });
      if (!response.ok) {
        throw new Error(`MCP reinitialization failed with status ${response.status}`);
      }
    } catch (error) {
      const abandoned = this.detachSession();
      if (abandoned) await this.deleteSession(abandoned);
      throw error;
    }
  }

  private async forwardOne(message: JsonRpcMessage, emit = true, recover = true, request?: PendingRequest): Promise<void> {
    const signal = request?.controller.signal;
    if (signal?.aborted) return;
    const isInitialize = message.method === "initialize";
    if (isInitialize && this.session) {
      throw new Error("MCP session is already initialized");
    }
    if (!isInitialize && !this.session) {
      await this.restoreSession();
    }
    if (signal?.aborted) return;
    if (request) request.session = this.session;
    const { response, body: responseBody } = await this.exchange(message, this.session, signal);
    if (signal?.aborted) return;
    // This listener rejects unknown session IDs before dispatching the tool.
    // Only that explicit rejection is safe to replay, including for writes.
    // Network failures/timeouts are ambiguous and must never replay a write.
    let sessionMissing = false;
    if (response.status === 404) {
      try { sessionMissing = JSON.parse(responseBody)?.error?.code === -32001; } catch { /* not an MCP session rejection */ }
    }
    if (sessionMissing && !isInitialize) {
      this.session = undefined;
      if (recover) {
        await this.restoreSession();
        if (message.method !== "notifications/initialized") {
          return this.forwardOne(message, emit, false, request);
        }
        return;
      }
    }
    if (!response.ok) {
      throw new Error(`MCP HTTP request failed with status ${response.status}`);
    }

    const messages = parseJsonRpcMessages(responseBody, response.headers.get("content-type") || "");
    const reply = message.method !== undefined && message.id !== undefined
      ? messages.find(value => (isJSONRPCResultResponse(value) || isJSONRPCErrorResponse(value)) && value.id === message.id)
      : undefined;
    if (message.method !== undefined && message.id !== undefined && reply === undefined) {
      throw new Error("MCP HTTP response is missing the requested JSON-RPC result");
    }
    if (isInitialize) {
      if (!isJSONRPCResultResponse(reply)) throw new Error("MCP initialization did not succeed");
      const sessionId = response.headers.get("mcp-session-id");
      if (!sessionId) throw new Error("MCP initialize response did not include mcp-session-id");
      const protocolVersion = reply.result.protocolVersion;
      this.session = {
        id: sessionId,
        protocolVersion: typeof protocolVersion === "string" ? protocolVersion : undefined,
      };
      this.initializeMessage = message;
    }
    if (emit) {
      for (const responseMessage of messages) writeMessage(responseMessage);
    }
  }
}

async function main(): Promise<void> {
  if (!Number.isSafeInteger(REQUEST_TIMEOUT_MS) || REQUEST_TIMEOUT_MS < 100 || REQUEST_TIMEOUT_MS > 300_000) {
    throw new Error("AFFINE_MCP_HTTP_PROXY_TIMEOUT_MS must be an integer between 100 and 300000");
  }
  const proxy = new StdioHttpProxy(loadEndpoint(), requireHttpToken());
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let closing: Promise<void> | undefined;
  const close = () => {
    if (!closing) closing = proxy.close();
    return closing;
  };

  input.on("line", (line) => {
    if (!line.trim()) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      protocolError(null, "Parse error: invalid JSON", -32700);
      return;
    }
    const message = JSONRPCMessageSchema.safeParse(parsed);
    if (!message.success) {
      protocolError(null, "Invalid Request: expected an MCP JSON-RPC message", -32600);
      return;
    }
    proxy.forward(message.data);
  });

  input.once("close", () => {
    void close().catch(() => {
      process.exitCode = 1;
    });
  });
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      input.close();
      void Promise.race([close().catch(() => undefined), shutdownDeadline()]).finally(() => {
        process.exit(signal === "SIGINT" ? 130 : 143);
      });
    });
  }
}

main().catch((error: unknown) => {
  const detail = error instanceof Error ? error.message : "stdio HTTP proxy failed";
  console.error(`[affine-mcp] ${detail}`);
  process.exitCode = 1;
});
