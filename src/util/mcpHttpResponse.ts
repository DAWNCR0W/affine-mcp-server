import {
  isJSONRPCErrorResponse, isJSONRPCNotification, isJSONRPCRequest, isJSONRPCResultResponse,
  type JSONRPCNotification, type JSONRPCRequest, type JSONRPCResponse,
} from "@modelcontextprotocol/sdk/types.js";
import { createParser } from "eventsource-parser";
import { consumeLimitedResponseBody, readLimitedResponseBody } from "./httpResponse.js";

type InterimMessage = JSONRPCNotification | JSONRPCRequest;

function parseMessages(data: string): unknown[] {
  if (!data.trim()) return [];
  try {
    const parsed = JSON.parse(data);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    throw new Error("MCP HTTP response contained invalid JSON");
  }
}

/** A POST stream may stay open after delivering the JSON-RPC reply. */
export async function readMcpHttpResponse(
  response: Response,
  maxBytes: number,
  label: string,
  requestId: string | number | null | undefined,
  onInterim: (message: InterimMessage) => void,
) {
  if (!response.ok) {
    const body = await readLimitedResponseBody(response, maxBytes, label);
    let sessionMissing = false;
    if (response.status === 404) {
      try { sessionMissing = JSON.parse(body)?.error?.code === -32001; } catch { /* ordinary HTTP error */ }
    }
    return { sessionMissing, reply: undefined };
  }

  let reply: JSONRPCResponse | undefined;
  function receive(data: string): void {
    if (reply !== undefined) return;
    for (const message of parseMessages(data)) {
      if (isJSONRPCNotification(message) || isJSONRPCRequest(message)) {
        onInterim(message);
      } else if (requestId !== undefined &&
          (isJSONRPCResultResponse(message) || isJSONRPCErrorResponse(message)) && message.id === requestId) {
        reply = message;
        break;
      }
    }
  }

  if (response.headers.get("content-type")?.toLowerCase().includes("text/event-stream")) {
    const decoder = new TextDecoder();
    const parser = createParser({
      onEvent({ data }) {
        if (data.trim() !== "[DONE]") receive(data);
      },
    });
    await consumeLimitedResponseBody(response, maxBytes, label,
      chunk => parser.feed(decoder.decode(chunk, { stream: true })),
      () => reply !== undefined,
    );
    // Also accept a final record terminated by EOF on finite listeners.
    if (reply === undefined) parser.feed(decoder.decode() + "\n\n");
  } else {
    receive(await readLimitedResponseBody(response, maxBytes, label));
  }
  if (requestId !== undefined && reply === undefined) {
    throw new Error("MCP HTTP response is missing the requested JSON-RPC result");
  }
  return { sessionMissing: false, reply };
}
