import assert from "node:assert/strict";
import * as Y from "yjs";
import { WebSocketServer } from "ws";
import {
  applyNativeBackupRestore, planNativeBackupRestore, remapNativeBackupBlobs, validateNativeBackupRestoreTargets,
} from "../dist/restoreNative.js";
import { parseMarkdownToOperations } from "../dist/markdown/parse.js";
import { connectWorkspaceSocket, joinWorkspace } from "../dist/ws.js";

const id = "synthetic-source";
const destination = "synthetic-destination";
const creator = "test-creator";
const originalBlob = "original-blob";
const restoredBlob = "restored-blob";
const firstId = "first-backup-doc";
const secondId = "second-backup-doc";
const sourceBaseUrl = "https://source.example.invalid";
const destinationBaseUrl = "https://restored.example.invalid";
const routeOptions = { sourceWorkspaceId: id, sourceBaseUrl, destinationWorkspaceId: destination, destinationBaseUrl };

function block(id, flavour, children = [], props = []) {
  const array = new Y.Array();
  array.push(children);
  return new Y.Map([["sys:id", id], ["sys:flavour", flavour], ["sys:children", array], ...props]);
}

function source(sourceDocId, title, children = []) {
  const doc = new Y.Doc();
  try {
    const blocks = doc.getMap("blocks");
    blocks.set("page", block("page", "affine:page", ["note"], [["prop:title", new Y.Text(title)]]));
    blocks.set("note", block("note", "affine:note", children.map(([id]) => id)));
    for (const [id, child] of children) blocks.set(id, child);
    return { sourceDocId, title, update: Y.encodeStateAsUpdate(doc) };
  } finally { doc.destroy(); }
}

const inline = new Y.Text();
const visibleText = "Document reference and visible formatting";
inline.insert(0, visibleText, { bold: true, "comment-reference": true });
inline.insert(visibleText.length, " ", { reference: { type: "LinkedPage", pageId: secondId } });
inline.insert(visibleText.length + 1, "\n", {});
const relativeLinks = new Y.Text();
const { operations } = parseMarkdownToOperations("See [README](./README.md) or [Jump](#heading).");
assert.equal(operations[0].type, "paragraph");
relativeLinks.applyDelta(operations[0].deltas);
const columns = new Y.Array();
columns.push([
  new Y.Map([["id", "files"], ["name", "Files"], ["type", "attachment"]]),
  new Y.Map([["id", "related"], ["name", "Related"], ["type", "link"]]),
]);
const row = new Y.Map([
  ["files", new Y.Map([["value", { [originalBlob]: { id: originalBlob, order: "a0", name: "document.txt" } }]])],
  ["related", new Y.Map([["value", `affine://doc/${secondId}`]])],
]);
const collaborativeRow = new Y.Map([
  ["files", new Y.Map([["value", new Y.Map([[originalBlob, new Y.Map([
    ["id", originalBlob], ["order", "a0"], ["name", new Y.Text("native title")],
  ])]])]])],
]);
const surface = new Y.Map([["value", new Y.Map([["shape", new Y.Map([
  ["type", "shape"], ["comments", { "surface-comment": true }], ["rotate", 10],
])]])]]);
const first = source(firstId, "First title", [
  ["paragraph", block("paragraph", "affine:paragraph", [], [
    ["prop:text", inline], ["prop:comments", { "paragraph-comment": true }],
  ])],
  ["relative-links", block("relative-links", "affine:paragraph", [], [["prop:text", relativeLinks]])],
  ["code-caption", block("code-caption", "affine:code", [], [["prop:caption", `LinkedPage:${secondId}`]])],
  ["link", block("link", "affine:embed-linked-doc", [], [["prop:pageId", secondId]])],
  ["bookmark", block("bookmark", "affine:bookmark", [], [
    ["prop:url", `${sourceBaseUrl}/workspace/${id}/${secondId}?mode=edgeless&blockIds=note#heading`],
  ])],
  ["desktop-link", block("desktop-link", "affine:bookmark", [], [
    ["prop:url", `affine://source.example.invalid/workspace/${id}/${secondId}?mode=page&commentId=ignored#section`],
  ])],
  ["external-link", block("external-link", "affine:bookmark", [], [
    ["prop:url", `https://external.example.invalid/workspace/${id}/${secondId}`],
  ])],
  ["surface", block("surface", "affine:surface", [], [["prop:elements", surface]])],
  ["image", block("image", "affine:image", [], [["prop:sourceId", originalBlob]])],
  ["blob-link", block("blob-link", "affine:bookmark", [], [["prop:url", `affine://blob/${originalBlob}`]])],
  ["database", block("database", "affine:database", [], [
    ["prop:columns", columns],
    ["prop:cells", new Y.Map([["row", row], ["collaborative-row", collaborativeRow]])],
  ])],
]);
const second = source(secondId, "Second title");
const literalOnly = planNativeBackupRestore([
  source("literal", "Literal caption", [["code", block("code", "affine:code", [], [["prop:caption", "LinkedPage:notes"]])]]),
], routeOptions);
const literalDoc = new Y.Doc();
Y.applyUpdate(literalDoc, literalOnly.documents[0].update);
assert.equal(literalDoc.getMap("blocks").get("code").get("prop:caption"), "LinkedPage:notes");
literalDoc.destroy();
assert.throws(() => planNativeBackupRestore([first], routeOptions), {
  code: "backup_native_external_document",
});
assert.throws(() => planNativeBackupRestore([
  source("unsupported", "Unsupported", [["unsafe", block("unsafe", "affine:embed-html", [], [["prop:html", "text"]])]]),
]), { code: "backup_native_invalid" });
assert.throws(() => planNativeBackupRestore([first, first, second]), { code: "backup_native_invalid" });

const offlinePlan = planNativeBackupRestore([first, second], { sourceWorkspaceId: id, sourceBaseUrl });
assert.equal(offlinePlan.needsDestinationRouting, true);
const sameWorkspace = planNativeBackupRestore([first, second], {
  ...routeOptions, destinationWorkspaceId: id, destinationBaseUrl: sourceBaseUrl,
});
const sameWorkspaceDoc = new Y.Doc();
Y.applyUpdate(sameWorkspaceDoc, sameWorkspace.documents[0].update);
assert.equal(sameWorkspaceDoc.getMap("blocks").get("database").get("prop:cells").get("row").get("related").get("value"),
  `${sourceBaseUrl}/workspace/${id}/${sameWorkspace.documents[1].docId}`);
sameWorkspaceDoc.destroy();
const initial = planNativeBackupRestore([first, second], routeOptions);
const plan = remapNativeBackupBlobs(initial, new Map([[originalBlob, restoredBlob]]));
assert.deepEqual(plan.documents.map(doc => doc.docId), initial.documents.map(doc => doc.docId));
const [plannedFirst, plannedSecond] = plan.documents;
assert.notEqual(plannedFirst.docId, firstId);
assert.notEqual(plannedSecond.docId, secondId);
assert.notEqual(plannedFirst.docId, plannedSecond.docId);
const restored = new Y.Doc();
Y.applyUpdate(restored, plannedFirst.update);
const blocks = restored.getMap("blocks");
assert.equal(blocks.get("link").get("prop:pageId"), plannedSecond.docId);
assert.equal(blocks.get("code-caption").get("prop:caption"), `LinkedPage:${secondId}`);
const targetRoute = `${destinationBaseUrl}/workspace/${destination}/${plannedSecond.docId}`;
assert.equal(blocks.get("bookmark").get("prop:url"), `${targetRoute}?mode=edgeless&blockIds=note#heading`);
assert.equal(blocks.get("desktop-link").get("prop:url"), `${targetRoute}?mode=page#section`);
assert.equal(blocks.get("external-link").get("prop:url"), `https://external.example.invalid/workspace/${id}/${secondId}`);
assert.equal(blocks.get("paragraph").has("prop:comments"), false);
const renderedShape = blocks.get("surface").get("prop:elements").get("value").get("shape");
assert.equal(renderedShape.has("comments"), false);
assert.equal(renderedShape.get("rotate"), 10);
assert.ok(plan.warnings.some(warning => warning.includes("Comment anchors")));
assert.equal(blocks.get("blob-link").get("prop:url"), `affine://blob/${restoredBlob}`);
assert.equal(blocks.get("image").get("prop:sourceId"), restoredBlob);
assert.deepEqual(blocks.get("paragraph").get("prop:text").toDelta(), [
  { insert: "Document reference and visible formatting", attributes: { bold: true } },
  { insert: " ", attributes: { reference: { type: "LinkedPage", pageId: plannedSecond.docId } } },
  { insert: "\n" },
]);
assert.deepEqual(blocks.get("relative-links").get("prop:text").toDelta().filter(delta => delta.attributes?.link), [
  { insert: "README", attributes: { link: "./README.md" } },
  { insert: "Jump", attributes: { link: "#heading" } },
]);
assert.deepEqual(blocks.get("database").get("prop:cells").get("row").get("files").get("value"), {
  [restoredBlob]: { id: restoredBlob, order: "a0", name: "document.txt" },
});
const nativeFiles = blocks.get("database").get("prop:cells").get("collaborative-row").get("files").get("value");
assert.ok(nativeFiles instanceof Y.Map);
assert.equal(nativeFiles.has(originalBlob), false);
const nativeFile = nativeFiles.get(restoredBlob);
assert.ok(nativeFile instanceof Y.Map);
assert.equal(nativeFile.get("id"), restoredBlob);
assert.equal(nativeFile.get("order"), "a0");
assert.ok(nativeFile.get("name") instanceof Y.Text);
assert.equal(nativeFile.get("name").toString(), "native title");
restored.destroy();

process.env.AFFINE_WS_PROTOCOL_VERSION = "1";
process.env.AFFINE_WS_JOIN_MODE = "legacy";
const root = new Y.Doc();
root.getMap("meta").set("pages", new Y.Array());
const remote = new Map([[destination, root]]);
const writes = [];
let divergentTarget;
let incompleteRoot;
const fixture = new WebSocketServer({ host: "127.0.0.1", port: 0 });
fixture.on("connection", socket => {
  socket.send('0{"sid":"restore-fixture","upgrades":[],"pingInterval":25000,"pingTimeout":20000,"maxPayload":1000000}');
  socket.on("message", message => {
    const packet = String(message);
    if (packet === "2") { socket.send("3"); return; }
    if (packet.startsWith("40")) { socket.send('40{"sid":"restore-fixture"}'); return; }
    if (!packet.startsWith("42")) return;
    const start = packet.indexOf("[");
    const [event, args] = JSON.parse(packet.slice(start));
    let ack;
    if (event === "space:join") {
      ack = {};
    } else if (event === "space:load-doc") {
      const doc = remote.get(args.docId);
      const update = args.docId === destination && incompleteRoot
        ? incompleteRoot
        : doc && Y.encodeStateAsUpdate(doc);
      ack = update ? { data: { missing: Buffer.from(update).toString("base64") } }
        : { error: { name: "DOC_NOT_FOUND", message: "Not found" } };
    } else if (event === "space:push-doc-update") {
      writes.push(args.docId);
      if (!remote.has(args.docId)) remote.set(args.docId, new Y.Doc());
      Y.applyUpdate(remote.get(args.docId), Buffer.from(args.update, "base64"));
      if (args.docId === divergentTarget) {
        remote.get(args.docId).getMap("blocks").get("page").get("prop:title").insert(0, "Changed: ");
      }
      ack = { data: { timestamp: Date.now(), accepted: true } };
    } else assert.fail(`Unexpected restore fixture event ${event}`);
    socket.send(`43${packet.slice(2, start)}${JSON.stringify([ack])}`);
  });
});
await new Promise((resolve, reject) => {
  fixture.once("listening", resolve);
  fixture.once("error", reject);
});

// All writes target the test-owned in-memory server, regardless of AFFINE_BASE_URL.
const { address, port } = fixture.address();
assert.equal(address, "127.0.0.1");
const socket = await connectWorkspaceSocket(`ws://${address}:${port}`);
try {
  await joinWorkspace(socket, destination);
  await assert.rejects(validateNativeBackupRestoreTargets(socket, destination, offlinePlan), { code: "backup_native_invalid" });
  root.getMap("meta").set("pages", "malformed");
  await assert.rejects(validateNativeBackupRestoreTargets(socket, destination, plan), { code: "backup_native_invalid" });
  root.getMap("meta").set("pages", new Y.Array());
  const beforeMarker = Y.encodeStateVector(root);
  root.getMap("meta").set("later-update", true);
  incompleteRoot = Y.encodeStateAsUpdate(root, beforeMarker);
  await assert.rejects(validateNativeBackupRestoreTargets(socket, destination, plan), /incomplete Yjs snapshot/);
  incompleteRoot = undefined;
  await validateNativeBackupRestoreTargets(socket, destination, plan);
  assert.deepEqual(writes, []);
  const result = await applyNativeBackupRestore(socket, destination, plan, creator);
  assert.deepEqual(result.map(doc => doc.status), ["restored", "restored"]);
  assert.ok(result.every(doc => doc.revision?.length === 64));
  assert.deepEqual(root.getMap("meta").get("pages").toArray().map(page => page.get("id")), [
    plannedFirst.docId, plannedSecond.docId,
  ]);
  assert.equal(remote.get(`db$${destination}$docProperties`).getMap(plannedFirst.docId).get("createdBy"), creator);
  assert.equal(remote.has(firstId), false);
  assert.equal(remote.has(secondId), false);
  const beforeRepeat = writes.length;
  await assert.rejects(applyNativeBackupRestore(socket, destination, plan, creator), { code: "backup_native_invalid" });
  assert.equal(writes.length, beforeRepeat);
  const replacement = planNativeBackupRestore([first, second], routeOptions);
  divergentTarget = replacement.documents[0].docId;
  const divergent = await applyNativeBackupRestore(socket, destination, replacement, creator);
  assert.deepEqual(divergent.map(doc => doc.status), ["unconfirmed", "not_attempted"]);
  assert.match(divergent[0].error, /differs from the prepared restore/);
  assert.equal(remote.has(replacement.documents[1].docId), false);
  console.log("PASS: native backup restore preserves page identity isolation, selected references and verified write state");
} finally {
  socket.disconnect();
  for (const client of fixture.clients) client.terminate();
  await new Promise(resolve => fixture.close(resolve));
  for (const doc of remote.values()) doc.destroy();
}
