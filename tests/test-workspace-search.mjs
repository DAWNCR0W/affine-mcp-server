import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { WebSocketServer } from "ws";
import * as Y from "yjs";
import { z } from "zod/v3";
import { GraphQLClient } from "../dist/graphqlClient.js";
import { registerSearchTools } from "../dist/tools/search.js";

const workspaceId = "test-workspace";
const visible = "readable-doc";
const inaccessible = "restricted-doc";
const missing = "missing-doc";
const ordinary = new Y.Doc();
const blocks = ordinary.getMap("blocks");
function add(id, flavour, children, fields = {}) {
  const block = new Y.Map([
    ["sys:id", id], ["sys:flavour", flavour], ["sys:children", Y.Array.from(children)],
    ...Object.entries(fields),
  ]);
  blocks.set(id, block);
  return block;
}
const richText = value => new Y.Text(value);
add("page", "affine:page", ["note", "surface", "canvas-note"], { "prop:title": richText("Release fixture") });
add("note", "affine:note", ["sentence", "table", "database"]);
add("sentence", "affine:paragraph", [], { "prop:text": richText("앞부분. 첫 회의록  릴리스 일정은 월요일.".normalize("NFD")) });
add("canvas-note", "affine:note", ["canvas-note-text"], { "prop:displayMode": "edgeless" });
add("canvas-note-text", "affine:paragraph", [], { "prop:text": richText("캔버스 전용 메모") });
add("orphan", "affine:paragraph", [], { "prop:text": richText("Hidden orphan-only phrase.") });
add("table", "affine:table", [], { "prop:cells.r1:c1.text": richText("표 셀의 릴리스 일정") });
add("database", "affine:database", ["row"], {
  "prop:columns": Y.Array.from([
    { id: "status", type: "select", data: { options: [{ id: "option1", value: "릴리스 일정 확인" }] } },
  ]),
  "prop:cells": new Y.Map([["row", new Y.Map([["status", new Y.Map([["value", "option1"]])]])]]),
});
add("row", "affine:paragraph", [], { "prop:text": richText("Release row") });
const surface = new Y.Map([
  ["value", new Y.Map([["shape", new Y.Map([["type", "shape"], ["text", richText("프로젝트 릴리스 일정")]])]])],
]);
add("surface", "affine:surface", ["frame"], { "prop:elements": surface });
add("frame", "affine:frame", [], { "prop:childElementIds": new Y.Map([["shape", true], ["canvas-note", true]]) });

let unavailable = false;
let deniedBySchema = false;
const requests = [];
const loads = [];
const http = createServer(async (request, response) => {
  let data;
  if (request.url === "/info") data = { compatibility: "0.27.4" };
  else {
    let body = "";
    for await (const chunk of request) body += chunk.toString();
    const { query, variables } = JSON.parse(body);
    requests.push({ query, variables });
    assert.equal(variables.workspaceId, workspaceId);
    if (query.includes("WorkspaceSearchScope")) data = { data: { workspace: { id: workspaceId } } };
    if (query.includes("WorkspaceSearchIndex")) {
      assert.match(query, /searchDocs\(input: \$input\) \{ docId title blockId highlight \}/);
      assert.deepEqual(variables.input, { keyword: "release", limit: 5 });
      data = unavailable ? { errors: [{ message: 'Cannot query field "searchDocs" on type "WorkspaceType".' }] } :
        { data: { workspace: { id: workspaceId, searchDocs: [
          { docId: inaccessible, title: "Restricted title", blockId: "private", highlight: "Restricted content" },
          { docId: visible, title: "Release fixture", blockId: "sentence", highlight: "a <b>release</b> hit" },
          { docId: workspaceId, title: "Root record", blockId: "root", highlight: "Private workspace metadata" },
        ] } } };
    }
    if (query.includes("WorkspaceSearchDocumentAccess")) {
      assert.match(query, /pageMeta\(pageId: \$docId\)/);
      if (deniedBySchema) data = { errors: [{ message: "Unknown field pageMeta" }] };
      else if (variables.docId === visible) data = { data: { workspace: { id: workspaceId, pageMeta: { __typename: "WorkspaceDocMeta" } } } };
      else if (variables.docId === inaccessible) data = { errors: [{ message: "Forbidden", extensions: { code: "FORBIDDEN" } }] };
      else data = { errors: [{ message: "Doc not found", extensions: { code: "DOC_NOT_FOUND" } }] };
    }
  }
  response.writeHead(200, { "Content-Type": "application/json" });
  response.end(JSON.stringify(data));
});
const wss = new WebSocketServer({ server: http });
wss.on("connection", client => {
  client.send(`0${JSON.stringify({ sid: "search-test", upgrades: [], pingInterval: 25000, pingTimeout: 20000, maxPayload: 1_000_000 })}`);
  client.on("message", message => {
    const packet = String(message);
    if (packet.startsWith("40")) client.send('40{"sid":"search-socket"}');
    if (packet === "2") client.send("3");
    if (!packet.startsWith("42")) return;
    const split = packet.indexOf("[");
    const ack = packet.slice(2, split);
    const [event, payload] = JSON.parse(packet.slice(split));
    if (event === "space:join") client.send(`43${ack}[{}]`);
    else if (event === "space:load-doc") {
      loads.push(payload.docId);
      assert.equal(payload.docId, visible);
      const result = { data: { missing: Buffer.from(Y.encodeStateAsUpdate(ordinary)).toString("base64") } };
      client.send(`43${ack}${JSON.stringify([result])}`);
    } else assert.fail(`Unexpected event: ${event}`);
  });
});
http.listen(0, "127.0.0.1");
await once(http, "listening");
const baseUrl = `http://127.0.0.1:${http.address().port}`;
const gql = new GraphQLClient({ endpoint: baseUrl + "/graphql", baseUrl });
let registration;
registerSearchTools({
  registerTool(name, options, handler) {
    assert.equal(name, "search_workspace");
    registration = { input: z.object(options.inputSchema), handler };
  },
}, gql, { workspaceId });
async function search(args, signal = new AbortController().signal) {
  const output = await registration.handler(registration.input.parse(args), { signal });
  assert.deepEqual(JSON.parse(output.content[0].text), output.structuredContent);
  return output.structuredContent;
}
try {
  const indexed = await search({ query: "release", limit: 5 });
  assert.deepEqual(indexed.coverage, { scope: "workspace_index", resultLimitReached: false });
  assert.deepEqual(indexed.results, [{
    docId: visible,
    title: "Release fixture",
    kind: "indexed",
    snippet: "a release hit",
    locator: { blockId: "sentence" },
    deepLink: `${baseUrl}/workspace/${workspaceId}/${visible}?blockIds=sentence`,
  }]);
  assert.equal(loads.length, 0);
  assert(!JSON.stringify(indexed).includes("Restricted"));
  assert(!JSON.stringify(indexed).includes("Root record"));

  unavailable = true;
  await assert.rejects(search({ query: "release", limit: 5 }), { code: "workspace_search_index_unavailable" });
  assert.equal(loads.length, 0, "unavailable index must not silently start a scan");
  unavailable = false;

  const before = requests.length;
  await assert.rejects(search({ query: "release", mode: "indexed", docIds: [visible] }), { code: "invalid_arguments" });
  await assert.rejects(search({ query: "release", mode: "indexed", kinds: ["canvas"] }), { code: "invalid_arguments" });
  await assert.rejects(search({ query: "release", mode: "scan" }), { code: "invalid_arguments" });
  await assert.rejects(search({ query: "release", docIds: [visible, visible] }), { code: "invalid_arguments" });
  await assert.rejects(search({ query: "release", docIds: [workspaceId] }), { code: "invalid_arguments" });
  await assert.rejects(search({ query: "release", docIds: ["../outside"] }));
  assert.equal(requests.length, before, "no upstream call on ambiguous or unsafe scope");
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(search({ query: "release", docIds: [visible] }, controller.signal), { name: "AbortError" });
  assert.equal(requests.length, before);

  const scanned = await search({ query: "릴리스 일정", docIds: [visible, inaccessible, missing] });
  assert.deepEqual(scanned.coverage, {
    scope: "selected_documents", requestedDocuments: 3, scannedDocuments: 1, skippedDocuments: 2,
    corpusTruncated: false, resultLimitReached: false,
  });
  assert.equal(scanned.mode, "scan");
  assert.deepEqual(loads, [visible]);
  assert(!JSON.stringify(scanned).includes(inaccessible));
  assert(!JSON.stringify(scanned).includes(missing));
  assert.deepEqual(scanned.results.map(({kind}) => kind).sort(), ["block", "canvas", "database_cell", "table_cell"]);
  const resultFor = kind => scanned.results.find(result => result.kind === kind);
  assert.match(resultFor("block").snippet, /릴리스 일정은 월요일/);
  assert.deepEqual(resultFor("table_cell").locator, { blockId: "table", rowId: "r1", columnId: "c1" });
  assert.deepEqual(resultFor("database_cell").locator, { blockId: "database", rowId: "row", columnId: "status" });
  const canvas = resultFor("canvas");
  assert.deepEqual(canvas.locator, { elementId: "shape", frameId: "frame", mode: "edgeless" });
  assert.equal(canvas.deepLink, `${baseUrl}/workspace/${workspaceId}/${visible}?mode=edgeless&elementIds=shape`);
  const note = (await search({ query: "캔버스 전용 메모", docIds: [visible], kinds: ["canvas"] })).results[0];
  assert.deepEqual(note.locator, { blockId: "canvas-note-text", canvasBlockId: "canvas-note", mode: "edgeless", frameId: "frame" });
  assert.equal(note.deepLink, baseUrl + "/workspace/" + workspaceId + "/" + visible + "?mode=edgeless&blockIds=canvas-note");
  const narrow = await search({ query: "릴리스 일정", docIds: [visible], kinds: ["database_cell"] });
  assert.deepEqual(narrow.results.map(({kind}) => kind), ["database_cell"]);
  const limited = await search({ query: "릴리스 일정", docIds: [visible], limit: 1 });
  assert.equal(limited.results.length, 1);
  assert.equal(limited.coverage.resultLimitReached, true);
  assert.equal((await search({ query: "orphan-only", docIds: [visible] })).results.length, 0);

  deniedBySchema = true;
  const beforeDenied = loads.length;
  await assert.rejects(search({ query: "release", docIds: [visible] }), { code: "workspace_search_permission_unavailable" });
  assert.equal(loads.length, beforeDenied, "permission check failures must fail closed");
  console.log("PASS workspace content search, per-document permission checks, bounded scan, native cells and canvas locators");
} finally {
  for (const client of wss.clients) client.terminate();
  await new Promise(resolve => wss.close(resolve));
  await new Promise(resolve => http.close(resolve));
  ordinary.destroy();
}
