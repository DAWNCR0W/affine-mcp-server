import { Agent, fetch } from "undici";
import { cancelResponseBody, readLimitedResponseBody } from "./util/httpResponse.js";
import { ToolFailure } from "./util/mcp.js";

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_BATCH_INPUT_BYTES = 64 * 1024;
const MAX_EMBEDDING_DIMENSIONS = 4096;
const EMBEDDING_BATCH = 12;
const REQUEST_TIMEOUT_MS = 8000;
const OVERALL_TIMEOUT_MS = 32_000;
const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*(?::[A-Za-z0-9][A-Za-z0-9._-]*)?$/;

type OllamaConfig = { origin: string; model: string };
type Environment = Partial<Pick<NodeJS.ProcessEnv, "AFFINE_SEMANTIC_OLLAMA_URL" | "AFFINE_SEMANTIC_OLLAMA_MODEL">>;

export function getOllamaConfig(env: Environment = process.env): OllamaConfig {
  const raw = env.AFFINE_SEMANTIC_OLLAMA_URL?.trim();
  const model = env.AFFINE_SEMANTIC_OLLAMA_MODEL?.trim();
  const invalid = () => new ToolFailure(
    "The local Ollama embedding provider is not configured.",
    "semantic_ollama_config_invalid",
    "Set AFFINE_SEMANTIC_OLLAMA_URL to a literal loopback HTTP(S) origin and AFFINE_SEMANTIC_OLLAMA_MODEL to an installed local embedding model.",
  );
  if (!raw || !model || model.length > 128 || !MODEL_NAME.test(model) || /(?:^|[.:-])cloud(?:$|[.:-])/i.test(model)) throw invalid();
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw invalid();
  }
  if (!["http:", "https:"].includes(url.protocol) ||
    !["127.0.0.1", "[::1]"].includes(url.hostname) ||
    url.username || url.password || url.pathname !== "/" || url.search || url.hash) throw invalid();
  return { origin: url.origin, model };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function requestJson(
  config: OllamaConfig,
  path: "/api/show" | "/api/embed",
  input: Record<string, unknown>,
  signal: AbortSignal,
  agent: Agent,
): Promise<unknown> {
  const outcome = new ToolFailure("The local Ollama embedding request did not complete.", "semantic_ollama_unavailable",
    "Confirm the configured daemon is running and the local model fits its context limits. Try provider local to rank without an embedding service.");
  const body = JSON.stringify(input);
  if (Buffer.byteLength(body) > MAX_BATCH_INPUT_BYTES) throw outcome;
  try {
    const response = await fetch(new URL(path, config.origin), {
      method: "POST",
      body,
      headers: { "content-type": "application/json", accept: "application/json" },
      dispatcher: agent,
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
    });
    if (!response.ok || !/^\s*application\/json\b/i.test(response.headers.get("content-type") ?? "")) {
      cancelResponseBody(response);
      throw outcome;
    }
    return JSON.parse(await readLimitedResponseBody(response, MAX_RESPONSE_BYTES, "Ollama"));
  } catch {
    throw outcome;
  }
}

/** Query metadata before sending any search text and use a direct dispatcher. */
export async function embedWithOllama(config: OllamaConfig, input: readonly string[], signal?: AbortSignal): Promise<number[][]> {
  signal?.throwIfAborted();
  const budget = AbortSignal.timeout(OVERALL_TIMEOUT_MS);
  const deadline = signal ? AbortSignal.any([signal, budget]) : budget;
  const client = new Agent({ connections: 1 });
  try {
    const info = await requestJson(config, "/api/show", { model: config.model }, deadline, client);
    signal?.throwIfAborted();
    if (!isRecord(info) || !Array.isArray(info.capabilities) || !info.capabilities.includes("embedding") ||
      !isRecord(info.model_info) || !Object.keys(info.model_info).length ||
      (info.remote_host !== undefined && info.remote_host !== "") ||
      (info.remote_model !== undefined && info.remote_model !== "")) {
      throw new ToolFailure("Ollama did not confirm an installed local embedding model.", "semantic_ollama_model_not_local",
        "Use an installed local embedding model and a trusted Ollama instance. Remote models cannot receive workspace content.");
    }

    const vectors: number[][] = [];
    let dimensions: number | undefined;
    for (let start = 0; start < input.length; start += EMBEDDING_BATCH) {
      signal?.throwIfAborted();
      const values = input.slice(start, start + EMBEDDING_BATCH);
      const result = await requestJson(config, "/api/embed", { model: config.model, input: values, truncate: false }, deadline, client);
      if (!isRecord(result) || !Array.isArray(result.embeddings) || result.embeddings.length !== values.length) {
        throw new ToolFailure("Ollama returned an unexpected embedding count.", "semantic_ollama_output_invalid");
      }
      for (const embedding of result.embeddings) {
        if (!Array.isArray(embedding) || embedding.length < 1 || embedding.length > MAX_EMBEDDING_DIMENSIONS ||
          (dimensions !== undefined && embedding.length !== dimensions) ||
          embedding.some(value => typeof value !== "number" || !Number.isFinite(value) || Math.abs(value) > 1_000_000)) {
          throw new ToolFailure("Ollama returned an invalid embedding vector.", "semantic_ollama_output_invalid");
        }
        dimensions = embedding.length;
        vectors.push(embedding);
      }
    }
    signal?.throwIfAborted();
    return vectors;
  } catch (error) {
    // Fetch and response decoding can both fail when the caller cancels.
    // Preserve cancellation while continuing to classify provider timeouts.
    signal?.throwIfAborted();
    throw error;
  } finally {
    await client.destroy();
  }
}
