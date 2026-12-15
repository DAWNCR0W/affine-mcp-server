import assert from "node:assert/strict";
import { observeToolInvocation } from "./support/observe-tool-invocations.mjs";
import { once } from "node:events";
import { createServer } from "node:http";
import { WebSocketServer } from "ws";
import * as Y from "yjs";
import { z } from "zod/v3";
process.env.AFFINE_WS_ACK_TIMEOUT_MS = "1500";
const { GraphQLClient } = await import("../dist/graphqlClient.js");
const { registerSearchTools } = await import("../dist/tools/search.js");
const { collectWorkspaceSearchCorpus, findWorkspaceSearchSnippet, searchWorkspaceIndex } = await import("../dist/workspaceSearch.js");

process.env.AFFINE_WS_JOIN_MODE = "legacy";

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
add("page", "affine:page", ["note", "surface", "canvas-note"], { "prop:title": richText("Release fixture " + "a".repeat(260) + " rare-title-needle") });
add("note", "affine:note", ["sentence", "greek", "multilingual", "table", "database"]);
add("multilingual", "affine:paragraph", [], { "prop:text": richText("版本 发布计划 · 開発 スケジュール · Протокол · مراجعة") });
add("sentence", "affine:paragraph", [], { "prop:text": richText("앞부분. 첫 회의록  릴리스 일정은 월요일.".normalize("NFD")) });
add("greek", "affine:paragraph", [], { "prop:text": richText("ΟΣΑ literal [a.] text") });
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

let unavailable;
let indexErrors;
let errorName;
let features = ["Indexer"];
let emptyIndex = false;
let mismatchedIndex = false;
let revoked = false;
let inventory = [inaccessible, missing, visible];

function rootSnapshot() {
  const root = new Y.Doc();
  root.getMap("meta").set("pages", Y.Array.from(inventory.map(id => new Y.Map([["id", id]]))));
  const bytes = Y.encodeStateAsUpdate(root);
  root.destroy();
  return bytes;
}
let deniedBySchema = false;
let useNativeDenialMessage = false;
let permissionHttpStatus = 200;
let workspaceDeniedAt;
let localizedDocumentErrors = false;
let cancelOnPermission;
let stallJoin = false;
let stallScope = false;
let expireOnLoad = false;
let failJoin = false;
let snapshotOverride;
let joinCount = 0;
let saturateIndex = false;
const requests = [];
const loads = [];
const http = createServer(async (request, response) => {
  let data;
  let status = 200;
  if (request.url === "/info") data = { compatibility: "0.27.4" };
  else {
    let body = "";
    for await (const chunk of request) body += chunk.toString();
    const { query, variables } = JSON.parse(body);
    requests.push({ query, variables });
    assert.equal(variables.workspaceId, workspaceId);
    if (workspaceDeniedAt && query.includes(workspaceDeniedAt)) {
      response.writeHead(status, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ errors: [
        { message: "워크스페이스 권한이 없습니다.", extensions: { name: "SPACE_ACCESS_DENIED" } },
      ] }));
      return;
    }
    if (query.includes("WorkspaceSearchCapabilities")) {
      data = { data: { workspace: { id: workspaceId }, serverConfig: { features } } };
    }
    if (query.includes("WorkspaceSearchScope")) {
      if (stallScope) return;
      data = { data: { workspace: { id: workspaceId } } };
    }
    if (query.includes("WorkspaceSearchIndex")) {
      assert.match(query, /searchDocs\(input: \$input\) \{ docId title blockId highlight \}/);
      assert.ok(["release", "릴리스일정", "absent-phrase"].includes(variables.input.keyword));
      assert.equal(variables.input.limit, 20);
      const searchDocs = [
        { docId: inaccessible, title: "Restricted title", blockId: "private", highlight: "Restricted content" },
        { docId: visible, title: "Release fixture", blockId: "sentence", highlight: "a <b>release</b> hit" },
        { docId: workspaceId, title: "Root record", blockId: "root", highlight: "Private workspace metadata" },
      ];
      if (saturateIndex) {
        while (searchDocs.length < variables.input.limit) {
          searchDocs.push({ docId: "not-readable-" + searchDocs.length, title: "Hidden", blockId: "hidden", highlight: "Secret" });
        }
      }
      data = indexErrors ? { errors: indexErrors } : unavailable ? { errors: [{ message: unavailable, extensions: { name: errorName } }] } :
        { data: { workspace: { id: mismatchedIndex ? "other" : workspaceId, searchDocs: emptyIndex ? [] : searchDocs } } };
    }
    if (query.includes("WorkspaceSearchDocumentAccess")) {
      assert.match(query, /pageMeta\(pageId: \$docId\)/);
      cancelOnPermission?.abort();
      if (permissionHttpStatus !== 200) {
        status = permissionHttpStatus;
        data = { errors: [{ message: "Permission service route not found" }] };
      } else if (deniedBySchema) data = { errors: [{ message: "Unknown field pageMeta" }] };
      else if ((variables.docId === visible || variables.docId === "b-timeout-fixture") && !revoked) data = { data: { workspace: { id: workspaceId, pageMeta: { __typename: "WorkspaceDocMeta" } } } };
      else if (localizedDocumentErrors) {
        const name = variables.docId === inaccessible ? "DOC_ACTION_DENIED" : "DOC_NOT_FOUND";
        data = { errors: [{ message: "이 문서를 읽을 수 없습니다.", extensions: { name } }] };
      } else if (variables.docId === inaccessible) {
        data = { errors: [useNativeDenialMessage
          ? { message: "You do not have permission to perform Doc.Read action on doc " + inaccessible + "." }
          : { message: "Forbidden", extensions: { code: "FORBIDDEN" } }] };
      } else data = { errors: [{
        message: "Doc " + variables.docId + " under Space " + workspaceId + " not found.",
        extensions: { code: "DOC_NOT_FOUND" },
      }] };
    }
  }
  response.writeHead(status, { "Content-Type": "application/json" });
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
    if (event === "space:join") {
      joinCount++;
      if (failJoin) {
        client.send("43" + ack + JSON.stringify([{ error: { name: "FORBIDDEN", message: "Workspace join rejected." } }]));
      } else if (!stallJoin) client.send(`43${ack}[{}]`);
    } else if (event === "space:load-doc") {
      loads.push(payload.docId);
      if (payload.docId === "b-timeout-fixture") return;
      if (expireOnLoad && payload.docId === visible) {
        const time = performance.now() + 60_000;
        Object.defineProperty(performance, "now", { configurable: true, value: () => time });
      }
      assert.ok([workspaceId, visible].includes(payload.docId));
      const result = { data: { missing: Buffer.from(payload.docId === workspaceId ? rootSnapshot() : snapshotOverride ?? Y.encodeStateAsUpdate(ordinary)).toString("base64") } };
      client.send(`43${ack}${JSON.stringify([result])}`);
    } else assert.fail(`Unexpected event: ${event}`);
  });
});
http.listen(0, "127.0.0.1");
await once(http, "listening");
const baseUrl = `http://127.0.0.1:${http.address().port}`;
const gql = new GraphQLClient({ endpoint: baseUrl + "/graphql", baseUrl: baseUrl + "/affine" });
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
  observeToolInvocation("search_workspace", output);
  return output.structuredContent;
}
try {
  let probeSignal;
  const simulated = await searchWorkspaceIndex({ async request(query, _variables, signal) {
    if (query.includes("Capabilities")) {
      probeSignal = signal;
      return { workspace: { id: workspaceId }, serverConfig: { features: ["Indexer"] } };
    }
    assert.ok(probeSignal && signal && probeSignal !== signal, "probe and index query have separate time budgets");
    return { workspace: { id: workspaceId, searchDocs: [] } };
  } }, workspaceId, "release", 5);
  assert.deepEqual(simulated.hits, []);
  const probeCancel = new AbortController();
  await assert.rejects(searchWorkspaceIndex({ async request(query) {
    assert.ok(query.includes("Capabilities"));
    probeCancel.abort();
    return { workspace: { id: workspaceId }, serverConfig: { features: [] } };
  } }, workspaceId, "release", 5, probeCancel.signal), { name: "AbortError" });

  const indexed = await search({ query: "release", limit: 5 });
  assert.deepEqual(indexed.coverage, { scope: "workspace_index", resultLimitReached: false, indexCoverageLimited: false });
  assert.deepEqual(indexed.results, [{
    docId: visible,
    title: "Release fixture",
    kind: "indexed",
    snippet: "a release hit",
    locator: { blockId: "sentence" },
    deepLink: `${baseUrl}/affine/workspace/${workspaceId}/${visible}?blockIds=sentence`,
  }]);
  assert.equal(loads.length, 0);
  assert(!JSON.stringify(indexed).includes("Restricted"));
  assert(!JSON.stringify(indexed).includes("Root record"));

  const complete = await search({ query: "release", limit: 1 });
  assert.equal(complete.status, "matches", "a full page with no candidates left is complete");
  assert.equal(complete.coverage.resultLimitReached, false);
  assert.deepEqual(complete.warnings, []);
  saturateIndex = true;
  const narrowed = await search({ query: "release", limit: 1 });
  assert.deepEqual(narrowed.results.map(result => result.docId), [visible]);
  assert.deepEqual(narrowed.coverage, { scope: "workspace_index", resultLimitReached: true, indexCoverageLimited: true });
  assert(!JSON.stringify(narrowed).includes("not-readable-"));
  saturateIndex = false;
  for (const message of [
    'Cannot query field "searchDocs" on type "WorkspaceType".',
    'Search index for Space test-workspace is not ready yet.',
    'Search index is temporarily unavailable.',
    'Search provider is temporarily unavailable.',
    'Search provider not found.',
  ]) {
    unavailable = message;
    await assert.rejects(search({ query: "release", mode: "indexed", limit: 5 }), error =>
      error.code === "workspace_search_index_unavailable" && error.recoveryGuidance.includes('explicit'));
  }
  assert.equal(loads.length, 0, "explicit indexed mode must never open a socket");
  for (unavailable of ["Forbidden", "Invalid search provider request.", "Indexer permission denied.", "Permission syncing."]) {
    await assert.rejects(search({ query: "release", limit: 5 }));
  }
  unavailable = undefined;
  unavailable = "Search provider not found.";
  errorName = "TOO_MANY_REQUEST";
  await assert.rejects(search({ query: "release", limit: 5 }), { code: "rate_limited" });
  errorName = "SEARCH_PERMISSION_SYNCING";
  await assert.rejects(search({ query: "release", limit: 5 }));
  unavailable = undefined;
  errorName = undefined;
  indexErrors = [{ message: 'Unknown type "SearchDocsInput".' }, { message: "Access denied." }];
  await assert.rejects(search({ query: "release", limit: 5 }), /Access denied/);
  indexErrors = undefined;
  mismatchedIndex = true;
  await assert.rejects(search({ query: "release", limit: 5 }), { code: "access_denied" });
  mismatchedIndex = false;
  emptyIndex = true;
  const empty = await search({ query: "release", limit: 5 });
  assert.equal(empty.status, "no_matches");
  assert.equal(empty.mode, "indexed");
  emptyIndex = false;
  assert.equal(loads.length, 0, "a denial, malformed response or valid empty index must not trigger a wider search");
  unavailable = undefined;

  for (const [operation, args] of [
    ["WorkspaceSearchCapabilities", { query: "release" }],
    ["WorkspaceSearchIndex", { query: "release" }],
    ["WorkspaceSearchScope", { query: "release", mode: "local" }],
    ["WorkspaceSearchScope", { query: "release", docIds: [visible] }],
    ["WorkspaceSearchDocumentAccess", { query: "release", docIds: [visible] }],
  ]) {
    workspaceDeniedAt = operation;
    await assert.rejects(search(args), { code: "access_denied" });
  }
  workspaceDeniedAt = undefined;
  assert.equal(loads.length, 0, "an AFFiNE workspace denial must never trigger discovery or return as a document skip");

  features = ["Copilot"];
  const beforeProbe = requests.length;
  await assert.rejects(search({ query: "release", mode: "indexed", limit: 5 }), { code: "workspace_search_index_unavailable" });
  assert.equal(requests.length, beforeProbe + 1, "disabled indexer must not reach searchDocs");
  features = ["indexer"];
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

  cancelOnPermission = new AbortController();
  await assert.rejects(search({ query: "release", docIds: [inaccessible] }, cancelOnPermission.signal), { name: "AbortError" });
  cancelOnPermission = undefined;
  for (const [status, code] of [[401, "auth_required"], [429, "rate_limited"], [500, "upstream_unavailable"]]) {
    permissionHttpStatus = status;
    await assert.rejects(search({ query: "release", docIds: [visible] }), { code });
    await assert.rejects(search({ query: "release", limit: 5 }), { code });
  }
  permissionHttpStatus = 200;
  assert.equal(loads.length, 0);

  stallScope = true;
  await assert.rejects(collectWorkspaceSearchCorpus(gql, workspaceId, [visible], { deadlineMs: 80 }),
    { code: "upstream_unavailable" }, "an unverified workspace must return an error rather than scan coverage");
  stallScope = false;
  stallJoin = true;
  const joinsBefore = joinCount;
  const expired = await collectWorkspaceSearchCorpus(gql, workspaceId, [visible], { deadlineMs: 350 });
  assert.equal(joinCount, joinsBefore + 1, "exercise an in-flight join");
  assert.deepEqual(expired.coverage, {
    scope: "selected_documents", requestedDocuments: 1, scannedDocuments: 0, skippedDocuments: 1, corpusTruncated: true,
  });
  assert.equal(loads.length, 0);
  stallJoin = false;
  failJoin = true;
  await assert.rejects(collectWorkspaceSearchCorpus(gql, workspaceId, [visible], { deadlineMs: 6_000 }),
    /Workspace join rejected/);
  failJoin = false;

  useNativeDenialMessage = true;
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
  assert.equal(canvas.deepLink, `${baseUrl}/affine/workspace/${workspaceId}/${visible}?mode=edgeless&elementIds=shape`);
  const note = (await search({ query: "캔버스 전용 메모", docIds: [visible], kinds: ["canvas"] })).results[0];
  assert.deepEqual(note.locator, { blockId: "canvas-note-text", canvasBlockId: "canvas-note", mode: "edgeless", frameId: "frame" });
  assert.equal(note.deepLink, baseUrl + "/affine/workspace/" + workspaceId + "/" + visible + "?mode=edgeless&blockIds=canvas-note");
  const narrow = await search({ query: "릴리스 일정", docIds: [visible], kinds: ["database_cell"] });
  assert.deepEqual(narrow.results.map(({kind}) => kind), ["database_cell"]);
  const limited = await search({ query: "릴리스 일정", docIds: [visible], limit: 1 });
  assert.equal(limited.results.length, 1);
  assert.equal(limited.coverage.resultLimitReached, true);
  assert.match(limited.warnings.join(" "), /mode "local".*pagination/);
  assert.equal((await search({ query: "orphan-only", docIds: [visible] })).results.length, 0);

  localizedDocumentErrors = true;
  const localized = await search({ query: "릴리스 일정", docIds: [visible, inaccessible, missing] });
  assert.deepEqual(localized.results, scanned.results);
  assert.equal(localized.coverage.skippedDocuments, 2, "typed document denials and misses are skipped in any language");
  localizedDocumentErrors = false;

  const greek = await search({ query: "ΟΣ", docIds: [visible] });
  assert.equal(greek.results[0]?.snippet, "ΟΣΑ literal [a.] text");
  assert.equal((await search({ query: "[a.]", docIds: [visible] })).results[0]?.locator.blockId, "greek");
  for (const query of ["版本发布计划", "開発スケジュール"]) {
    const scoped = { query, docIds: [visible, inaccessible], kinds: ["block"] };
    assert.deepEqual((await search(scoped)).results, [], "a default scoped scan requires literal spacing");
    for (const mode of ["local", "hybrid"]) {
      const result = await search({ ...scoped, mode });
      assert.equal(result.coverage.skippedDocuments, 1);
      assert.deepEqual(result.results.map(hit => [hit.locator.blockId, hit.match]), [["multilingual", "spacing"]]);
      assert.ok(!JSON.stringify(result).includes(inaccessible));
    }
  }
  assert.equal(findWorkspaceSearchSnippet("Α " + "İ".repeat(81) + "needle" + "x".repeat(300), "needle")?.includes("needle"), true);
  const title = (await search({ query: "rare-title-needle", docIds: [visible], kinds: ["title"] })).results[0];
  assert.equal(title.title.length, 240);
  assert.doesNotMatch(title.title, /rare-title-needle/);
  assert.match(title.snippet, /rare-title-needle/);

  const baseline = Y.encodeStateVector(ordinary);
  blocks.get("sentence").get("prop:text").insert(0, "later ");
  snapshotOverride = Y.encodeStateAsUpdate(ordinary, baseline);
  const partial = await search({ query: "later", docIds: [visible] });
  assert.deepEqual(partial.results, []);
  assert.equal(partial.coverage.scannedDocuments, 0, "a pending Yjs update is not a scanned document");
  assert.equal(partial.coverage.skippedDocuments, 1);
  snapshotOverride = undefined;

  errorName = "SEARCH_PROVIDER_NOT_FOUND";
  unavailable = "검색 서비스를 사용할 수 없습니다.";
  const beforeFallback = loads.length;
  const auto = await search({ query: "릴리스일정", limit: 5 });
  assert.equal(auto.mode, "local");
  assert.equal(auto.indexStatus, "unavailable");
  assert.equal(auto.status, "partial");
  assert.equal(auto.coverage.skippedDocuments, 2);
  assert.equal(auto.results.length, 4);
  assert.ok(auto.results.every(hit => hit.docId === visible && hit.match === "spacing"));
  assert.deepEqual(loads.slice(beforeFallback), [workspaceId, visible]);
  assert.ok(!JSON.stringify(auto).includes(inaccessible));
  assert.ok(!JSON.stringify(auto).includes(missing));
  errorName = undefined;
  unavailable = "Search provider not found.";
  features = [];
  const disabled = await search({ query: "릴리스일정", limit: 5 });
  assert.equal(disabled.indexStatus, "unavailable");
  assert.deepEqual(disabled.results, auto.results);
  features = ["Indexer"];
  indexErrors = [{ message: 'Unknown type "SearchDocsInput".' },
    { message: 'Cannot query field "searchDocs" on type "WorkspaceType".' }];
  const schemaFallback = await search({ query: "릴리스일정", limit: 5 });
  assert.equal(schemaFallback.indexStatus, "unavailable");
  assert.deepEqual(schemaFallback.results, auto.results);
  indexErrors = undefined;
  const partialMiss = await search({ query: "absent-phrase", limit: 5 });
  assert.equal(partialMiss.status, "partial");
  assert.deepEqual(partialMiss.results, []);
  inventory = [visible];
  const miss = await search({ query: "absent-phrase", limit: 5 });
  assert.equal(miss.status, "no_matches");
  assert.equal(miss.indexStatus, "unavailable");
  const hit = await search({ query: "릴리스일정", mode: "hybrid", kinds: ["block"] });
  assert.equal(hit.status, "matches");
  assert.equal(hit.results[0].locator.blockId, "sentence");
  assert.equal(hit.indexStatus, "not_requested");
  const first = await search({ query: "릴리스일정", mode: "local", limit: 2 });
  assert.equal(first.status, "partial");
  const cursor = first.coverage.nextCursor;
  assert.ok(cursor && !cursor.includes(visible));
  const next = await search({ query: "릴리스일정", mode: "local", limit: 2, cursor });
  assert.equal(next.coverage.nextCursor, undefined);
  assert.deepEqual(first.results.concat(next.results), auto.results);
  await assert.rejects(search({ query: "different", mode: "local", cursor }), { code: "workspace_search_cursor_invalid" });
  await assert.rejects(search({ query: "릴리스일정", mode: "local", cursor: cursor + "x" }));
  await assert.rejects(search({ query: "릴리스일정", mode: "scan", docIds: [visible], cursor }));
  revoked = true;
  const reads = loads.length;
  const refused = await search({ query: "릴리스일정", mode: "local" });
  assert.deepEqual(refused.results, []);
  assert.equal(refused.status, "partial");
  assert.deepEqual(loads.slice(reads), [workspaceId]);
  assert.ok(!JSON.stringify(refused).includes(visible));
  await assert.rejects(search({ query: "릴리스일정", mode: "local", cursor }), { code: "workspace_search_cursor_invalid" });
  revoked = false;

  inventory = [...Array.from({ length: 125 }, (_, i) => "a-doc-" + i), visible];
  const startPage = await search({ query: "릴리스일정", limit: 5 });
  assert.equal(startPage.status, "partial");
  assert.ok(startPage.coverage.nextCursor);
  assert.deepEqual(startPage.results, []);
  const endPage = await search({ query: "릴리스일정", limit: 5, cursor: startPage.coverage.nextCursor });
  assert.equal(endPage.results[0].docId, visible);
  assert.equal(endPage.coverage.nextCursor, undefined);
  // The ACK arrives after the deadline but before the abort timer callback.
  const originalNow = Object.getOwnPropertyDescriptor(performance, "now");
  try {
    expireOnLoad = true;
    const late = await collectWorkspaceSearchCorpus(gql, workspaceId, [visible], { workspacePage: true });
    assert.equal(late.coverage.scannedDocuments, 0);
    assert.equal(late.processedDocuments, 0);
    assert.equal(late.coverage.corpusTruncated, true);
    assert.deepEqual(late.entries, []);
  } finally {
    expireOnLoad = false;
    if (originalNow) Object.defineProperty(performance, "now", originalNow);
    else delete performance.now;
  }
  inventory = [visible, "b-timeout-fixture"];
  const timedOut = await search({ mode: "local", query: "릴리스일정" });
  assert.equal(timedOut.status, "partial");
  assert.equal(timedOut.coverage.skippedDocuments, 1);
  assert.ok(timedOut.results.some(hit => hit.docId === visible));
  inventory = ["b-timeout-fixture", ...Array.from({ length: 99 }, (_, i) => "a-denied-" + i), visible];
  // This fixture ID must sort after the timeout on the first window.
  assert.equal([...inventory].sort()[100], visible);
  const stalledPage = await search({ mode: "local", query: "릴리스일정" });
  assert.equal(stalledPage.status, "partial");
  assert.equal(stalledPage.coverage.scannedDocuments, 0);
  assert.ok(stalledPage.coverage.nextCursor);
  const resumedPage = await search({ mode: "local", query: "릴리스일정", cursor: stalledPage.coverage.nextCursor });
  assert.ok(resumedPage.results.some(hit => hit.docId === visible));
  inventory = ["b-timeout-fixture"];
  await assert.rejects(search({ mode: "local", query: "릴리스일정" }), { code: "upstream_unavailable" });
  inventory = [];
  await assert.rejects(search({ query: "릴리스일정", limit: 5, cursor: startPage.coverage.nextCursor }),
    { code: "workspace_search_cursor_invalid" });
  const removed = await search({ query: "릴리스일정", mode: "local" });
  assert.deepEqual(removed.results, []);
  assert.equal(removed.status, "no_matches");
  inventory = [visible];
  unavailable = undefined;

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
