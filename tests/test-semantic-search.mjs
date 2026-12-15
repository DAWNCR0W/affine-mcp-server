import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { WebSocketServer } from "ws";
import * as Y from "yjs";
import { z } from "zod/v3";
import { GraphQLClient } from "../dist/graphqlClient.js";
import { getOllamaConfig, embedWithOllama } from "../dist/semanticOllama.js";
import { buildSemanticPassages, rankWithLocalSemantics, rankEmbeddings } from "../dist/semanticSearch.js";
import { registerSemanticTools } from "../dist/tools/semantic.js";

const row = (text, docId = "project") => ({ text, docId, title: "Fixture", kind: "block", locator: {} });
const context = buildSemanticPassages([
  row("battery pack electricity power storage battery"),
  row("electricity power storage keeps essential systems running"),
  row("electrical power stored in a battery"),
  row("paint and the supplies needed for watercolor"),
  row("watercolor paint palette brush and texture"),
  row("artwork brush paint watercolor pigments"),
], 12).passages;
const related = rankWithLocalSemantics(context, "battery");
assert.equal(related.ranked[0].index, 0);
assert(related.ranked.some(hit => hit.index === 1), "co-occurrence recovers a related passage with no exact term");
assert(related.ranked.every(hit => hit.index < 3), "unrelated topics must not outrank the energy passages");
assert.equal(rankWithLocalSemantics(context, "unseen-term").ranked.length, 0);

const hangul = buildSemanticPassages([row("네이티브 배포를 자동화합니다."), row("문구류 수채화 물감")], 12).passages;
assert.equal(rankWithLocalSemantics(hangul, "배포 자동화").ranked[0].index, 0);
const capped = buildSemanticPassages([row("x".repeat(12_000), "first"), row("later document", "second")], 3);
assert(capped.total > capped.passages.length);
assert.deepEqual(capped.passages.map(item => item.docId), ["first", "second", "first"]);
assert.deepEqual(rankEmbeddings([[0, 1], [1, 0], [1, 1], [0, 1]]).map(item => item.index), [2, 1]);

const workspaceId = "fixture-workspace";
const visible = "visible";
const blocked = "blocked";
const doc = new Y.Doc();
const blocks = doc.getMap("blocks");
blocks.set("page", new Y.Map([
  ["sys:flavour", "affine:page"],
  ["sys:children", Y.Array.from(["note"])],
  ["prop:title", new Y.Text("배포 계획")],
]));
blocks.set("note", new Y.Map([
  ["sys:flavour", "affine:note"],
  ["sys:children", Y.Array.from(["paragraph"])],
]));
const excerpt = "네이티브 배포를 자동화합니다. 테스트 문장.";
blocks.set("paragraph", new Y.Map([
  ["sys:flavour", "affine:paragraph"],
  ["sys:children", Y.Array.from([])],
  ["prop:text", new Y.Text(excerpt)],
]));

let daemonMode = "valid";
let modelCheckStarted;
let allowVisible = true;
const outbound = [];
const touches = [];
const app = createServer(async (request, response) => {
  if (request.url === "/info") {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ compatibility: "0.27.4" }));
    return;
  }
  let raw = "";
  for await (const chunk of request) raw += chunk.toString();
  const body = JSON.parse(raw);
  let data;
  if (request.url === "/graphql") {
    assert.equal(body.variables.workspaceId, workspaceId);
    if (body.query.includes("WorkspaceSearchScope")) data = { data: { workspace: { id: workspaceId } } };
    else if (body.variables.docId === blocked || !allowVisible) data = { errors: [{ message: "Forbidden", extensions: { code: "FORBIDDEN" } }] };
    else data = { data: { workspace: { id: workspaceId, pageMeta: { __typename: "WorkspaceDocMeta" } } } };
  } else {
    assert(!Object.hasOwn(request.headers, "cookie"));
    assert(!Object.hasOwn(request.headers, "authorization"));
    outbound.push({ path: request.url, body });
    if (request.url === "/api/show") {
      assert.deepEqual(body, { model: "bge-m3" });
      if (daemonMode === "stall") {
        modelCheckStarted();
        return;
      }
      if (daemonMode === "redirect") {
        response.writeHead(307, { location: "/redirect-target" });
        response.end();
        return;
      }
      if (daemonMode === "oversized") {
        response.writeHead(200, { "content-type": "application/json", "content-length": "2300000" });
        response.end("{}");
        return;
      }
      data = { capabilities: ["embedding"], model_info: { "general.architecture": "bert" } };
      if (daemonMode === "remote") data.remote_host = "https://not-configured.invalid";
    } else if (request.url === "/api/embed") {
      assert.equal(body.truncate, false);
      assert(Array.isArray(body.input));
      data = { embeddings: body.input.map((value, index) => daemonMode === "malformed" && index === 1 ? [0] :
        value.includes("자동화") ? [0, 1] : [1, 0]) };
    } else assert.fail("A request must never follow an embedding redirect.");
  }
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify(data));
});
const wss = new WebSocketServer({ server: app });
wss.on("connection", socket => {
  socket.send('0{"sid":"semantic","upgrades":[],"pingInterval":25000,"pingTimeout":20000,"maxPayload":1000000}');
  socket.on("message", message => {
    const packet = String(message);
    if (packet.startsWith("40")) socket.send('40{"sid":"search"}');
    if (packet === "2") socket.send("3");
    if (!packet.startsWith("42")) return;
    const marker = packet.indexOf("[");
    const ack = packet.slice(2, marker);
    const [event, payload] = JSON.parse(packet.slice(marker));
    if (event === "space:join") socket.send(`43${ack}[{}]`);
    else if (event === "space:load-doc") {
      touches.push(payload.docId);
      assert.equal(payload.docId, visible);
      const data = { missing: Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64") };
      socket.send(`43${ack}${JSON.stringify([{ data }])}`);
    } else assert.fail(event);
  });
});
app.listen(0, "127.0.0.1");
await once(app, "listening");
const origin = `http://127.0.0.1:${app.address().port}`;
const gql = new GraphQLClient({ endpoint: origin + "/graphql", baseUrl: origin, bearer: "synthetic-affine-token" });
let schema, handle;
registerSemanticTools({
  registerTool(name, options, handler) {
    assert.equal(name, "semantic_search");
    schema = z.object(options.inputSchema);
    handle = handler;
  },
}, gql, { workspaceId });
async function semantic(args) {
  const result = await handle(schema.parse(args), { signal: new AbortController().signal });
  assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
  return result.structuredContent;
}
function ollamaConfig(url, model = "bge-m3") {
  return getOllamaConfig({ AFFINE_SEMANTIC_OLLAMA_URL: url, AFFINE_SEMANTIC_OLLAMA_MODEL: model });
}

const envKeys = ["AFFINE_SEMANTIC_OLLAMA_URL", "AFFINE_SEMANTIC_OLLAMA_MODEL"];
const previousEnv = envKeys.map(key => process.env[key]);
process.env.AFFINE_SEMANTIC_OLLAMA_URL = origin;
process.env.AFFINE_SEMANTIC_OLLAMA_MODEL = "bge-m3";
try {
  for (const url of [
    "https://192.0.2.1", "http://localhost", "http://127.0.0.1.example.invalid",
    "http://127.0.0.1@192.0.2.1", "http://user:secret@127.0.0.1", "http://127.0.0.1/proxy",
    "http://127.0.0.1?proxy=other", "file://127.0.0.1", "http://[::ffff:127.0.0.1]",
  ]) assert.throws(() => ollamaConfig(url), { code: "semantic_ollama_config_invalid" });
  for (const model of ["model:cloud", "model:v1-cloud", "ollama.com/remote", "model-cloud", " cloud "]) {
    assert.throws(() => ollamaConfig(origin, model), { code: "semantic_ollama_config_invalid" });
  }
  assert.equal(ollamaConfig("http://[::1]:11434").origin, "http://[::1]:11434");

  const args = { docIds: [visible, blocked], query: "배포 자동화", kinds: ["block"] };
  const local = await semantic(args);
  assert.equal(local.model.id, "corpus-lsa-v1");
  assert.equal(local.model.provider, "local");
  assert.equal(local.model.indexReused, false);
  assert.equal(local.results[0].snippet, excerpt);
  assert.equal(local.results[0].locator.blockId, "paragraph");
  assert.equal(local.results[0].deepLink, origin + "/workspace/" + workspaceId + "/" + visible + "?blockIds=paragraph");
  assert.deepEqual(touches, [visible]);
  assert.equal(local.coverage.skippedDocuments, 1);
  assert.equal(outbound.length, 0, "Ollama config never affects the default provider");

  assert.equal((await semantic(args)).model.indexReused, true, "identical, freshly authorized content can reuse the index");
  allowVisible = false;
  const revoked = await semantic(args);
  assert.equal(revoked.results.length, 0);
  assert.equal(revoked.model.indexReused, false, "a cached index cannot expose a newly revoked document");
  allowVisible = true;
  blocks.get("paragraph").set("prop:text", new Y.Text(excerpt + " 변경됨."));
  assert.equal((await semantic(args)).model.indexReused, false, "changed content requires a fresh index");
  blocks.get("paragraph").set("prop:text", new Y.Text(excerpt));

  const embed = await semantic({ ...args, provider: "ollama" });
  assert.deepEqual(embed.model, { provider: "ollama", id: "bge-m3", dimensions: 2 });
  assert.deepEqual(touches, [visible, visible, visible, visible], "verify permissions and read fresh data on every authorized request");
  assert.deepEqual(outbound.map(entry => entry.path), ["/api/show", "/api/embed"]);
  assert.deepEqual(outbound[1].body.input, [args.query, excerpt]);
  assert.equal(embed.results[0].score, 1);

  const config = ollamaConfig(origin);
  for (const [mode, code, paths] of [
    ["remote", "semantic_ollama_model_not_local", ["/api/show"]],
    ["redirect", "semantic_ollama_unavailable", ["/api/show"]],
    ["oversized", "semantic_ollama_unavailable", ["/api/show"]],
    ["malformed", "semantic_ollama_output_invalid", ["/api/show", "/api/embed"]],
  ]) {
    daemonMode = mode;
    outbound.length = 0;
    await assert.rejects(embedWithOllama(config, [args.query, excerpt]), { code });
    assert.deepEqual(outbound.map(entry => entry.path), paths);
    assert(!JSON.stringify(outbound[0]).includes(excerpt), "the model check must not receive workspace content");
  }
  const stop = new AbortController();
  stop.abort();
  await assert.rejects(embedWithOllama(config, [args.query], stop.signal), { name: "AbortError" });
  daemonMode = "stall";
  outbound.length = 0;
  const started = new Promise(resolve => { modelCheckStarted = resolve; });
  const controller = new AbortController();
  const reason = new DOMException("The embedding search was cancelled.", "AbortError");
  const embedding = embedWithOllama(config, [args.query, excerpt], controller.signal);
  // Set up the rejection handler before releasing the delayed model check.
  const cancelled = assert.rejects(embedding, error => error === reason);
  await started;
  controller.abort(reason);
  await cancelled;
  assert.deepEqual(outbound.map(entry => entry.path), ["/api/show"],
    "aborting the model check must prevent sending document passages");
  // Unicode lowercasing can expand a single code point, e.g. dotted capital I.
  // The exact match sits outside the initial excerpt.
  blocks.get("paragraph").set("prop:text", new Y.Text("intro ".repeat(60) + "İstanbul deployment"));
  const dotted = await semantic({ ...args, query: "İstanbul" });
  assert.ok(dotted.results[0]?.snippet.includes("İstanbul deployment"));
  blocks.get("paragraph").set("prop:text", new Y.Text("intro ".repeat(60) + "发布 计划"));
  const spaced = await semantic({ ...args, query: "发布计划" });
  assert.ok(spaced.results[0]?.snippet.includes("发布 计划"), "a late spacing variant belongs in the returned excerpt");
  blocks.get("paragraph").set("prop:text", new Y.Text("क" + "\u093c".repeat(900)));
  const oversized = await semantic({ query: "क", docIds: [visible], kinds: ["block"] });
  assert.equal(oversized.coverage.rankingTruncated, true);
  assert.equal(oversized.coverage.passagesRanked, 0);
  assert.match(oversized.warnings.join(" "), /passage size limit/);
  console.log("PASS semantic search, corpus relationships, multilingual excerpts, permission-scoped sources, direct local Ollama, redirect rejection and response validation");
} finally {
  envKeys.forEach((key, index) => {
    if (previousEnv[index] === undefined) delete process.env[key];
    else process.env[key] = previousEnv[index];
  });
  for (const socket of wss.clients) socket.terminate();
  await new Promise(resolve => wss.close(resolve));
  await new Promise(resolve => app.close(resolve));
  doc.destroy();
}
