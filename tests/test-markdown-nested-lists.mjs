#!/usr/bin/env node
import "./require-destructive-test-safety.mjs";

import assert from "node:assert/strict";
import * as Y from "yjs";
import { WebSocketServer } from "ws";
import { z } from "zod/v3";
import { parseMarkdownToOperations } from "../dist/markdown/parse.js";
import { registerDocTools } from "../dist/tools/docs.js";

// Exercise the real handlers and Yjs update protocol against loopback fixtures.
// AFFiNE derives parentage from sys:children; native sys:parent can remain null.
const workspaceId = "nested-lists-workspace";
const root = new Y.Doc();
root.getMap("meta").set("pages", new Y.Array());
const docs = new Map([[workspaceId, root]]);
let pushes = 0;
let timestamp = 1;
let identityQueries = 0;
let connectionRequests = 0;

function seedDocument(docId, nestedDepth = 0) {
  const doc = new Y.Doc();
  const blocks = doc.getMap("blocks");
  const seed = (id, flavour, children = [], text) => {
    const block = new Y.Map();
    block.set("sys:id", id);
    block.set("sys:flavour", flavour);
    block.set("sys:version", 1);
    block.set("sys:parent", null);
    const childIds = new Y.Array();
    childIds.push(children);
    block.set("sys:children", childIds);
    if (text !== undefined) block.set("prop:text", new Y.Text(text));
    blocks.set(id, block);
    return block;
  };
  seed("page", "affine:page", ["note"]).set("prop:title", new Y.Text("Existing document"));
  seed("note", "affine:note", ["anchor", "tail"]);
  seed("anchor", "affine:paragraph", nestedDepth > 0 ? ["nested-1"] : [], "Before lists");
  seed("tail", "affine:paragraph", [], "Keep this tail");
  for (let depth = 1; depth <= nestedDepth; depth++) {
    const last = depth === nestedDepth;
    const childIds = last ? [] : [`nested-${depth + 1}`];
    const text = depth === 1 ? "First nested item" : last ? "Last nested item" : undefined;
    seed(`nested-${depth}`, "affine:list", childIds, text);
  }
  const metadata = new Y.Map();
  for (const [key, value] of Object.entries({ id: docId, title: "Existing document", createDate: 1, updatedDate: 1 })) {
    metadata.set(key, value);
  }
  root.getMap("meta").get("pages").push([metadata]);
  docs.set(docId, doc);
  return doc;
}

const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
wss.on("connection", socket => {
  socket.send(`0${JSON.stringify({ sid: "nested-engine", upgrades: [], pingInterval: 25000, pingTimeout: 20000, maxPayload: 1000000 })}`);
  socket.on("message", message => {
    const packet = String(message);
    if (packet === "2") { socket.send("3"); return; }
    if (packet.startsWith("40")) { socket.send('40{"sid":"nested-socket"}'); return; }
    if (!packet.startsWith("42")) return;
    const index = packet.indexOf("[");
    const ackId = packet.slice(2, index);
    const [event, payload = {}] = JSON.parse(packet.slice(index));
    let ack;
    if (event === "space:join") ack = undefined;
    else if (event === "space:load-doc") {
      const doc = docs.get(payload.docId);
      ack = { data: doc ? { missing: Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64") } : {} };
    } else if (event === "space:push-doc-update") {
      pushes++;
      if (!docs.has(payload.docId)) docs.set(payload.docId, new Y.Doc());
      Y.applyUpdate(docs.get(payload.docId), Buffer.from(payload.update, "base64"));
      ack = { data: { timestamp: ++timestamp } };
    } else throw new Error(`Unexpected event ${event}`);
    socket.send(`43${ackId}${JSON.stringify(ack === undefined ? [] : [ack])}`);
  });
});
await new Promise((resolve, reject) => { wss.once("listening", resolve); wss.once("error", reject); });
const tools = new Map();
registerDocTools({ registerTool(name, definition, handler) { tools.set(name, { definition, handler }); } }, {
  async getConnectionAuth() { connectionRequests++; return { endpoint: `http://127.0.0.1:${wss.address().port}/graphql` }; },
  async request(query) {
    assert.match(query, /currentUser\s*\{\s*id\s*\}/);
    identityQueries++;
    return { currentUser: { id: "nested-list-author" } };
  },
}, { workspaceId });

async function call(name, args = {}) {
  const { definition, handler } = tools.get(name);
  const result = await handler(z.object(definition.inputSchema).parse({ workspaceId, ...args }));
  const payload = result.structuredContent ?? JSON.parse(result.content[0].text);
  assert.ok(!result.isError, `${name}: ${JSON.stringify(payload)}`);
  return payload;
}

const markdown = [
  "- Parent **bold**",
  "  1. Ordered *child*",
  "     - [x] Done [link](https://example.com)",
  "     - [ ] Pending `code`",
  "  2. Ordered sibling",
  "- Parent sibling",
  "",
  "After lists.",
].join("\n");
const expectedLists = [
  { text: "Parent bold", style: "bulleted", children: [
    { text: "Ordered child", style: "numbered", children: [
      { text: "Done link", style: "todo", checked: true, children: [] },
      { text: "Pending code", style: "todo", checked: false, children: [] },
    ] },
    { text: "Ordered sibling", style: "numbered", children: [] },
  ] },
  { text: "Parent sibling", style: "bulleted", children: [] },
];

function operationLists(operations) {
  return operations.filter(op => op.type === "list").map(op => ({
    text: op.text,
    style: op.style,
    ...(op.style === "todo" ? { checked: op.checked } : {}),
    children: operationLists(op.children ?? []),
  }));
}

async function assertImportedHierarchy(docId) {
  const blocks = docs.get(docId).getMap("blocks");
  const read = await call("read_doc", { docId });
  const lists = read.blocks.filter(block => block.flavour === "affine:list");
  assert.equal(lists.length, 6, "all six list items must be stored as native list blocks");
  const byText = new Map(lists.map(block => [block.text, block]));
  const first = byText.get("Parent bold");
  const second = byText.get("Parent sibling");
  const ordered = byText.get("Ordered child");
  const orderedSibling = byText.get("Ordered sibling");
  const done = byText.get("Done link");
  const pending = byText.get("Pending code");
  for (const block of [first, second, ordered, orderedSibling, done, pending]) assert.ok(block, "expected list text must survive import");
  const note = read.blocks.find(block => block.id === first.parentId);
  assert.equal(note.flavour, "affine:note");
  assert.equal(second.parentId, note.id, "the next root item must not attach to the previous item's deepest descendant");
  assert.equal(ordered.parentId, first.id);
  assert.equal(orderedSibling.parentId, first.id, "an ordered sibling must remain at its original level");
  assert.equal(done.parentId, ordered.id);
  assert.equal(pending.parentId, ordered.id);
  assert.deepEqual(first.childIds, [ordered.id, orderedSibling.id]);
  assert.deepEqual(ordered.childIds, [done.id, pending.id]);
  for (const block of [second, orderedSibling, done, pending]) assert.deepEqual(block.childIds, []);
  assert.deepEqual([first.type, ordered.type, done.type], ["bulleted", "numbered", "todo"]);
  assert.equal(done.checked, true);
  assert.equal(pending.checked, false);
  const after = read.blocks.find(block => block.text === "After lists.");
  assert.equal(after.parentId, note.id, "following content must resume at the root list's level");
  for (const block of lists) {
    assert.deepEqual(blocks.get(block.id).get("sys:children").toArray(), block.childIds,
      "read_doc parentage must come from the actual stored child arrays");
  }
  const deltas = block => blocks.get(block.id).get("prop:text").toDelta();
  assert.ok(deltas(first).some(delta => delta.insert === "bold" && delta.attributes?.bold === true));
  assert.ok(deltas(ordered).some(delta => delta.insert === "child" && delta.attributes?.italic === true));
  assert.ok(deltas(done).some(delta => delta.insert === "link" && delta.attributes?.link === "https://example.com"));
  assert.ok(deltas(pending).some(delta => delta.insert === "code" && delta.attributes?.code === true));

  const exported = await call("export_doc_markdown", { docId });
  assert.match(exported.markdown, /^- Parent \*\*bold\*\*$/m);
  assert.match(exported.markdown, /^  1\. Ordered \*child\*$/m);
  assert.match(exported.markdown, /^ +[-] \[x\] Done \[link\]\(https:\/\/example\.com\)$/m);
  assert.match(exported.markdown, /^ +[-] \[ \] Pending `code`$/m);
  assert.match(exported.markdown, /^- Parent sibling$/m);
  assert.deepEqual(operationLists(parseMarkdownToOperations(exported.markdown).operations), expectedLists,
    "export must retain enough indentation to re-import grandchildren under an ordered parent");
  return { read, first, second, after, note };
}

async function rejectedWithoutWrite(name, args, pattern) {
  const beforePushes = pushes;
  const beforeQueries = identityQueries;
  const snapshots = new Map([...docs].map(([id, doc]) => [id, Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64")]));
  await assert.rejects(call(name, args), pattern);
  assert.equal(pushes, beforePushes, "failed Markdown must not push any content, metadata or creator update");
  assert.equal(identityQueries, beforeQueries, "invalid Markdown must fail before document creation or creator updates");
  assert.deepEqual(new Map([...docs].map(([id, doc]) => [id, Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64")])), snapshots);
}

{
  const paragraphs = Array.from({ length: 512 }, (_, index) => `Line **${index}**`);
  const markdown = '- [x] ' + paragraphs.join('\n\n  ');
  const parsed = parseMarkdownToOperations(markdown);
  const task = parsed.operations[0];
  assert.equal(parsed.stats.blockCount, 1);
  assert.deepEqual([task.style, task.checked], ['todo', true]);
  assert.equal(task.text, paragraphs.map((_, index) => `Line ${index}`).join('\n'));
  assert.equal(task.deltas.filter(delta => delta.attributes?.bold).length, paragraphs.length);
}

try {
  const created = await call("create_doc_from_markdown", { title: "Nested creation", markdown });
  assert.equal(created.status, "created");
  assert.equal(created.stats.appliedBlocks, 7, "creation counts include list descendants");
  assert.ok(!created.warnings.some(warning => /flatten|depth.*reduc/i.test(warning)));
  await assertImportedHierarchy(created.docId);

  const appendId = "nested-append";
  seedDocument(appendId);
  const appended = await call("append_markdown", { docId: appendId, markdown, placement: { afterBlockId: "anchor" } });
  assert.equal(appended.appendedCount, 7);
  assert.equal(appended.blockIds.length, 7);
  assert.equal(appended.stats.parsedBlocks, 7);
  const appendedTree = await assertImportedHierarchy(appendId);
  assert.deepEqual(appendedTree.note.childIds, ["anchor", appendedTree.first.id, appendedTree.second.id, appendedTree.after.id, "tail"],
    "only root operations advance the placement anchor; descendants cannot capture later root siblings");

  const previousContentIds = appendedTree.read.blocks.filter(block => !["page", "note"].includes(block.id)).map(block => block.id);
  const replaced = await call("replace_doc_with_markdown", { docId: appendId, markdown });
  assert.equal(replaced.stats.appliedBlocks, 7);
  assert.equal(replaced.stats.parsedBlocks, 7);
  assert.equal(replaced.stats.removedBlocks, previousContentIds.length);
  const replacementTree = await assertImportedHierarchy(appendId);
  const replacementBlocks = docs.get(appendId).getMap("blocks");
  for (const id of previousContentIds) assert.equal(replacementBlocks.has(id), false, "replacement removes old nested descendants");
  assert.deepEqual(replacementTree.note.childIds, [replacementTree.first.id, replacementTree.second.id, replacementTree.after.id]);

  const relativeMarkdown = "[README](./README.md)\n\n[Runbook](#runbook)\n\n![Architecture](./images/architecture.png)";
  const relative = await call("create_doc_from_markdown", { markdown: relativeMarkdown });
  assert.equal(relative.stats.appliedBlocks, 3);
  assert.match(relative.warnings.join(" "), /relative.*plain text/);
  const relativeDoc = await call("read_doc", { docId: relative.docId });
  const readme = relativeDoc.blocks.find(block => block.text === "README");
  assert.deepEqual(readme.deltas, [{ insert: "README", attributes: { link: "./README.md" } }]);

  const nativeTemplateId = "native-template-with-database";
  seedDocument(nativeTemplateId);
  const database = await call("compose_database_from_intent", {
    docId: nativeTemplateId, intent: "table", columns: [{ name: "Score", type: "number" }],
    seedRows: [{ title: "Original row", Score: 23 }],
  });
  await call("append_block", { docId: nativeTemplateId, type: "image", sourceId: nativeTemplateId });
  seedDocument("anchor"); // An unrelated document can share its ID with a template block.
  await call("append_block", { docId: nativeTemplateId, type: "embed_linked_doc", pageId: "anchor" });
  await call("append_block", { docId: nativeTemplateId, type: "embed_linked_doc", pageId: nativeTemplateId });
  const nativeClone = await call("instantiate_template_native", { templateDocId: nativeTemplateId, allowFallback: false });
  assert.equal(nativeClone.mode, "native");
  const nativeBlocks = (await call("read_doc", { docId: nativeClone.docId })).blocks;
  const clonedDatabase = nativeBlocks.find(block => block.flavour === "affine:database");
  assert.ok(clonedDatabase);
  assert.notEqual(clonedDatabase.id, database.databaseBlockId);
  const copiedCells = await call("read_database_cells", {
    docId: nativeClone.docId, databaseBlockId: clonedDatabase.id, compact: true,
  });
  assert.notEqual(copiedCells.rows[0].rowBlockId, database.rowBlockIds[0]);
  assert.equal(copiedCells.rows[0].title, "Original row");
  assert.equal(copiedCells.rows[0].cells.Score, 23);
  assert.equal(nativeBlocks.find(block => block.flavour === "affine:image").sourceId, nativeTemplateId);
  const clonedEmbedIds = [...docs.get(nativeClone.docId).getMap("blocks").values()]
    .filter(block => block.get("sys:flavour") === "affine:embed-linked-doc")
    .map(block => block.get("prop:pageId"));
  assert.deepEqual(new Set(clonedEmbedIds), new Set(["anchor", nativeClone.docId]));

  const templateId = "markdown-template-with-image";
  const templateDoc = seedDocument(templateId);
  const sourceId = "folder/architecture (v2).png";
  const caption = "Architecture [v2]";
  await call("append_block", { docId: templateId, type: "image", sourceId, caption });
  const templateBlocks = templateDoc.getMap("blocks");
  templateBlocks.get("anchor").set("sys:flavour", "fixture:unsupported-template-block");
  templateBlocks.get("anchor").set("prop:xml", new Y.XmlFragment());
  const copy = await call("instantiate_template_native", { templateDocId: templateId });
  assert.equal(copy.mode, "markdown_fallback");
  const copyDoc = await call("read_doc", { docId: copy.docId });
  const copiedImage = copyDoc.blocks.find(block => block.flavour === "affine:image");
  assert.equal(copiedImage?.sourceId, sourceId);
  assert.equal(copiedImage.caption, caption);
  assert.match(copy.warnings.join(" "), /unsupported-template-block/);

  const exportWithImage = await call("export_doc_markdown", { docId: templateId });
  assert.equal(exportWithImage.lossy, true, "a portable Markdown export cannot embed the original image");
  assert.match(exportWithImage.warnings.join(" "), /image references without embedding/);
  const unverifiedCopy = await call("create_doc_from_markdown", { markdown: exportWithImage.markdown });
  assert.match(unverifiedCopy.warnings.join(" "), /blob references unavailable.*bookmarks/);
  const unverifiedDoc = await call("read_doc", { docId: unverifiedCopy.docId });
  assert.ok(unverifiedDoc.blocks.some(block => block.flavour === "affine:bookmark"));
  assert.ok(!unverifiedDoc.blocks.some(block => block.flavour === "affine:image"));

  const appendedImage = await call("append_markdown", { docId: templateId, markdown: exportWithImage.markdown });
  const appendedImageBlock = appendedImage.blockIds.map(id => templateBlocks.get(id))
    .find(block => block.get("sys:flavour") === "affine:image");
  assert.equal(appendedImageBlock?.get("prop:sourceId"), sourceId);
  assert.equal(appendedImageBlock?.get("prop:caption"), caption);
  await call("replace_doc_with_markdown", { docId: templateId, markdown: exportWithImage.markdown });
  const imageBlocks = [...templateBlocks.values()].filter(block => block.get("sys:flavour") === "affine:image");
  assert.equal(imageBlocks.length, 1);
  assert.equal(imageBlocks[0].get("prop:sourceId"), sourceId);

  // A late invalid operation follows valid nested content: preflight and local
  // materialization must fail before any part of the hierarchy reaches AFFiNE.
  const invalidMarkdown = `${markdown}\n\n\`\`\`${"x".repeat(65)}\ninvalid language\n\`\`\``;
  await rejectedWithoutWrite("create_doc_from_markdown", { title: "Must not be created", markdown: invalidMarkdown }, /language.*64|64.*language/i);
  await rejectedWithoutWrite("append_markdown", { docId: appendId, markdown: invalidMarkdown }, /language.*64|64.*language/i);
  await rejectedWithoutWrite("replace_doc_with_markdown", { docId: appendId, markdown: invalidMarkdown, strict: false }, /language.*64|64.*language/i);
  await rejectedWithoutWrite("append_markdown", { docId: appendId, markdown, placement: { afterBlockId: "missing-anchor" } }, /not found|resolve/i);

  const clearId = "empty-markdown";
  const clearedDocument = seedDocument(clearId);
  const beforeEmpty = connectionRequests;
  for (const empty of ["", "  \n", "[unused]: ./guide.md"]) {
    await rejectedWithoutWrite("replace_doc_with_markdown", { docId: clearId, markdown: empty }, /allowEmpty/);
  }
  assert.equal(connectionRequests, beforeEmpty, "reject empty replacements before authentication");
  const cleared = await call("replace_doc_with_markdown", { docId: clearId, markdown: "", allowEmpty: true });
  assert.equal(cleared.stats.removedBlocks, 2);
  assert.equal(cleared.stats.appliedBlocks, 0);
  assert.deepEqual([...clearedDocument.getMap("blocks").keys()].sort(), ["note", "page"]);
  assert.deepEqual(clearedDocument.getMap("blocks").get("note").get("sys:children").toArray(), []);

  const multiNoteId = "markdown-replace-preserves-canvas";
  const multiNoteBlocks = seedDocument(multiNoteId).getMap("blocks");
  multiNoteBlocks.get("note").set("prop:displayMode", "edgeless");
  const docNote = await call("append_block", { docId: multiNoteId, type: "note", markdown: "Main text" });
  const docNoteChildren = multiNoteBlocks.get(docNote.blockId).get("sys:children");
  const canvasChildren = multiNoteBlocks.get("note").get("sys:children").toArray();
  const originalMainBlock = docNoteChildren.toArray()[0];
  // A malformed shared block must not be deleted from either note.
  docNoteChildren.push([canvasChildren[0]]);
  await rejectedWithoutWrite("replace_doc_with_markdown", { docId: multiNoteId, markdown: "new" }, /shares blocks/);
  docNoteChildren.delete(docNoteChildren.length - 1, 1);
  const result = await call("replace_doc_with_markdown", { docId: multiNoteId, markdown: "New page content" });
  assert.equal(result.stats.removedBlocks, 1);
  assert.equal(multiNoteBlocks.has(originalMainBlock), false);
  assert.deepEqual(multiNoteBlocks.get("note").get("sys:children").toArray(), canvasChildren);
  assert.equal(multiNoteBlocks.get("anchor").get("prop:text").toString(), "Before lists");
  assert.equal(multiNoteBlocks.get(docNoteChildren.toArray()[0]).get("prop:text").toString(), "New page content");

  await call("append_markdown", { docId: multiNoteId, markdown: "## Agenda\n\n## agenda" });
  await rejectedWithoutWrite("append_semantic_section", {
    docId: multiNoteId, sectionTitle: "New topic", afterSectionTitle: "Agenda",
  }, /ambiguous/);

  const noteId = "case-normalized-note";
  const noteDocument = seedDocument(noteId);
  const note = await call("append_block", {
    docId: noteId, type: " NOTE ", markdown: "Native **Markdown**", text: "Ignored fallback",
  });
  assert.equal(note.normalizedType, "note");
  assert.equal(note.markdown.appendedCount, 1);
  const noteBlocks = noteDocument.getMap("blocks");
  const [paragraphId] = noteBlocks.get(note.blockId).get("sys:children").toArray();
  assert.deepEqual(noteBlocks.get(paragraphId).get("prop:text").toDelta(), [
    { insert: "Native " }, { insert: "Markdown", attributes: { bold: true } },
  ]);

  const canvasId = "replace-markdown-with-canvas-ownership";
  const canvasDocument = seedDocument(canvasId);
  const embed = await call("append_block", { docId: canvasId, type: "embed_synced_doc", pageId: "linked-doc" });
  const shape = await call("add_surface_element", { docId: canvasId, type: "shape", shapeType: "rect" });
  const ownership = [embed.blockId, shape.elementId];
  const group = await call("add_surface_element", { docId: canvasId, type: "group", children: ownership });
  const frame = await call("append_block", { docId: canvasId, type: "frame", childElementIds: ownership });
  async function assertCanvasOwnership(expected) {
    const canvas = await call("get_edgeless_canvas", { docId: canvasId });
    const groupChildren = canvas.surfaceElements.find(element => element.id === group.elementId).children;
    const frameChildren = canvas.edgelessBlocks.find(block => block.id === frame.blockId).childElementIds;
    assert.deepEqual(Object.keys(groupChildren).sort(), [...expected].sort());
    assert.deepEqual(frameChildren.sort(), [...expected].sort());
    assert.ok(canvas.surfaceElements.some(element => element.id === shape.elementId));
  }
  await assertCanvasOwnership(ownership);
  await call("replace_doc_with_markdown", { docId: canvasId, markdown: "Replacement body" });
  assert.equal(canvasDocument.getMap("blocks").has(embed.blockId), false);
  await assertCanvasOwnership([shape.elementId]);

  const moveId = "move-block-from-grouped-children";
  const moveDocument = seedDocument(moveId);
  const moveBlocks = moveDocument.getMap("blocks");
  const sourceChildren = moveBlocks.get("note").get("sys:children");
  sourceChildren.delete(0, sourceChildren.length);
  sourceChildren.insert(0, [["anchor", "tail"]]);
  const destination = await call("append_block", { docId: moveId, type: "note" });
  const moved = await call("move_block", { docId: moveId, blockId: "anchor", placement: { parentId: destination.blockId } });
  assert.equal(moved.fromParentId, "note");
  assert.equal(moved.toParentId, destination.blockId);
  assert.deepEqual(sourceChildren.toArray(), [["tail"]]);
  assert.ok(moveBlocks.get(destination.blockId).get("sys:children").toArray().includes("anchor"));
  const afterMove = await call("read_doc", { docId: moveId });
  assert.equal(afterMove.blocks.find(block => block.id === "anchor").parentId, destination.blockId);

  const deepCanvasId = "canvas-with-deep-note";
  seedDocument(deepCanvasId, 8000);
  const deepTemplate = await call("inspect_template_structure", { templateDocId: deepCanvasId });
  assert.equal(deepTemplate.blockCount, 8004);
  assert.equal(deepTemplate.blocks.find(block => block.id === "nested-8000").parentId, "nested-7999");
  const deepCanvas = await call("get_edgeless_canvas", { docId: deepCanvasId });
  const deepNote = deepCanvas.edgelessBlocks.find(block => block.id === "note");
  assert.equal(deepNote.text, "Before lists\nFirst nested item\nLast nested item\nKeep this tail");
  assert.equal(deepNote.childrenTruncated, true);
  assert.deepEqual(deepNote.children.map(child => child.id), ["anchor", "tail"]);
  let child = deepNote.children[0];
  let depth = 1;
  while (child.children?.length) {
    child = child.children[0];
    depth++;
  }
  assert.equal(depth, 512);
  assert.equal(child.id, "nested-511");
  const normalCanvas = await call("get_edgeless_canvas", { docId: clearId });
  assert.equal(Object.hasOwn(normalCanvas.edgelessBlocks.find(block => block.id === "note"), "childrenTruncated"), false);

  console.log("PASS: nested Markdown create/append/replace, mixed list hierarchy, native rich text, export round-trip, placement and atomic failure safety");
} finally {
  for (const socket of wss.clients) socket.terminate();
  await new Promise(resolve => wss.close(resolve));
  for (const doc of docs.values()) doc.destroy();
}
