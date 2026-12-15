import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import * as Y from "yjs";
import { loadSnapshotDocument } from "../dist/documentSnapshot.js";
import { collectSourceBlobKeys, registerBackupTools } from "../dist/tools/backup.js";
import {
  describeNativeBackupDocument, fitWorkspaceBackupCaptureBudget, makeWorkspaceBackupBundle, validateWorkspaceBackupBundle,
  WorkspaceBackupBundleSchema,
} from "../dist/workspaceBackup.js";

function block(id, flavour, text) {
  const result = new Y.Map();
  result.set("sys:id", id);
  result.set("sys:flavour", flavour);
  result.set("sys:children", new Y.Array());
  if (text) result.set("prop:text", text);
  return result;
}

function fixture({ linkedPage, unsafeLink, blobKey, keepHistory = false } = {}) {
  const doc = new Y.Doc({ gc: !keepHistory });
  const blocks = doc.getMap("blocks");
  const title = new Y.Text();
  title.insert(0, "한국어 page");
  const text = new Y.Text();
  text.insert(0, "deleted sensitive history");
  const root = block("page", "affine:page");
  const para = block("paragraph", "affine:paragraph", text);
  root.set("prop:title", title);
  blocks.set("page", root);
  root.get("sys:children").push(["paragraph"]);
  blocks.set("paragraph", para);
  text.delete(0, text.length);
  text.insert(0, "한국어 paragraph", { bold: true });
  if (linkedPage) text.insert(text.length, " ", { reference: { type: "LinkedPage", pageId: linkedPage } });
  if (unsafeLink) text.insert(text.length, " link", { link: unsafeLink });
  if (blobKey) {
    const image = block("attachment", "affine:attachment");
    image.set("prop:sourceId", blobKey);
    image.set("prop:name", "fixture.txt");
    blocks.set("attachment", image);
    root.get("sys:children").push(["attachment"]);
  }
  return doc;
}

function page(id, options) {
  const doc = fixture(options);
  try {
    return describeNativeBackupDocument(id, doc, true);
  } finally {
    doc.destroy();
  }
}

function offlineValidator() {
  const handlers = new Map();
  registerBackupTools({ registerTool(name, metadata, handler) { handlers.set(name, handler); } }, {
    async getConnectionAuth() { throw new Error("Offline bundle validation attempted to connect"); },
  }, {});
  return bundle => handlers.get("validate_workspace_backup")({ bundle });
}

test("current native checkpoint omits deleted Yjs contents and includes readable Markdown", () => {
  const doc = fixture({ keepHistory: true });
  assert.ok(Buffer.from(Y.encodeStateAsUpdate(doc)).includes("deleted sensitive history"));
  const native = describeNativeBackupDocument("source", doc, true);
  const bytes = Buffer.from(native.nativeBase64, "base64");
  assert.equal(bytes.includes("deleted sensitive history"), false);
  assert.match(native.markdown, /한국어 paragraph/);
  assert.equal(native.title, "한국어 page");
  const cloned = loadSnapshotDocument(bytes);
  assert.equal(cloned.getMap("blocks").get("paragraph").get("prop:text").toString(), "한국어 paragraph");
  doc.destroy();
  cloned.destroy();
});

test("native code captions survive backup and mark the Markdown supplement as lossy", () => {
  const doc = fixture();
  try {
    const code = doc.getMap("blocks").get("paragraph");
    code.set("sys:flavour", "affine:code");
    code.set("prop:text", new Y.Text("print(42)"));
    code.set("prop:language", "python");
    code.set("prop:caption", "");
    assert.equal(describeNativeBackupDocument("source", doc, true).markdownLossy, false);
    code.set("prop:caption", "Example output");
    const archived = describeNativeBackupDocument("source", doc, true);
    assert.equal(archived.markdownLossy, true);
    assert.match(archived.markdown, /print\(42\)/);
    assert.doesNotMatch(archived.markdown, /Example output/);
    const cloned = loadSnapshotDocument(Buffer.from(archived.nativeBase64, "base64"));
    try {
      assert.equal(cloned.getMap("blocks").get("paragraph").get("prop:caption"), "Example output");
    } finally {
      cloned.destroy();
    }
  } finally {
    doc.destroy();
  }
});

function tableFixture(flat, content = "Reviewed") {
  const doc = fixture();
  const blocks = doc.getMap("blocks");
  const bookmark = block("bookmark", "affine:bookmark");
  bookmark.set("prop:caption", new Y.Text("Release notes"));
  bookmark.set("prop:url", "https://example.com/release");
  blocks.set("bookmark", bookmark);
  const table = block("table", "affine:table");
  const value = new Y.Text();
  value.insert(0, content, { italic: true });
  if (flat) {
    table.set("prop:rows.body.order", "a1");
    table.set("prop:rows.header.order", "a0");
    table.set("prop:columns.status.order", "a0");
    table.set("prop:columns.status.width", 220);
    table.set("prop:cells.header:status.text", new Y.Text("Status"));
    table.set("prop:cells.body:status.text", value);
    table.set("prop:cells.hidden:status.text", new Y.Text("Unlisted"));
  } else {
    table.set("prop:rows", { body: { order: "a1" }, header: { order: "a0" } });
    table.set("prop:columns", { status: { order: "a0", width: 220 } });
    table.set("prop:cells", new Y.Map([
      ["header:status", { text: "Status" }],
      ["body:status", new Y.Map([["text", value]])],
      ["hidden:status", { text: "Unlisted" }],
    ]));
  }
  blocks.set("table", table);
  blocks.get("page").get("sys:children").push(["bookmark", "table"]);
  return doc;
}

test("backup Markdown uses visible table cells, display order, formatting and native captions", async () => {
  for (const flat of [true, false]) {
    const doc = tableFixture(flat);
    try {
      const archived = describeNativeBackupDocument("source", doc, true);
      assert.ok(archived.markdown.includes("[Release notes](https://example.com/release)"));
      assert.ok(archived.markdown.includes("| Status |\n| --- |\n| *Reviewed* |"), archived.markdown);
      assert.doesNotMatch(archived.markdown, /Unlisted/);
      assert.equal(archived.markdownLossy, true, "the native checkpoint carries column widths");
      const bundle = makeWorkspaceBackupBundle("workspace", [archived], []);
      assert.equal((await offlineValidator()(bundle)).structuredContent.ok, true);
    } finally {
      doc.destroy();
    }
  }
});

test("large tables retain the native checkpoint without overflowing the combined Markdown budget", () => {
  const docs = ["first", "second"].map(id => {
    const doc = tableFixture(true, "x".repeat(270_000));
    try { return describeNativeBackupDocument(id, doc, true); }
    finally { doc.destroy(); }
  });
  const original = docs.map(page => page.nativeBase64);
  const nativeBytes = original.reduce((size, data) => size + Buffer.byteLength(data, "base64"), 0);
  fitWorkspaceBackupCaptureBudget(docs, nativeBytes);
  assert.ok(docs[0].markdown.includes("x".repeat(270_000)));
  assert.ok(docs[1].markdown.includes("| |\n| --- |"));
  assert.equal(docs[1].markdownLossy, true);
  assert.deepEqual(docs.map(page => page.nativeBase64), original);
  const result = validateWorkspaceBackupBundle(makeWorkspaceBackupBundle("workspace", docs, []));
  assert.ok(result.markdownBytes <= 512 * 1024);
  assert.throws(() => fitWorkspaceBackupCaptureBudget(docs, 2 * 1024 * 1024 + 1), { code: "workspace_backup_size" });
});

test("sparse table dimensions are checked before expanding the backup matrix", () => {
  const doc = tableFixture(true);
  try {
    const table = doc.getMap("blocks").get("table");
    for (let i = 0; i < 500; i++) {
      table.set("prop:rows.r" + i + ".order", String(i));
      table.set("prop:columns.c" + i + ".order", String(i));
    }
    const archived = describeNativeBackupDocument("source", doc, true);
    assert.equal(archived.markdownLossy, true);
    assert.ok(archived.markdown.includes("| |\n| --- |"));
    assert.ok(archived.markdown.length < 1024);
  } finally {
    doc.destroy();
  }
});

test("portable manifest binds native bytes, Markdown and the selected source identity", () => {
  const original = makeWorkspaceBackupBundle("workspace", [page("first"), page("second")], [], {
    sourceBaseUrl: "https://affine.example/path/",
  });
  assert.equal(original.sourceBaseUrl, "https://affine.example/path");
  assert.throws(() => validateWorkspaceBackupBundle({ ...original, sourceBaseUrl: "https://elsewhere.example" }), {
    code: "workspace_backup_integrity",
  });
  assert.equal(WorkspaceBackupBundleSchema.safeParse(original).success, true);
  assert.ok(validateWorkspaceBackupBundle(original).sizeBytes > 0);
  assert.throws(() => validateWorkspaceBackupBundle({ ...original, sourceWorkspaceId: "tampered" }), {
    code: "workspace_backup_integrity",
  });
  const forged = makeWorkspaceBackupBundle("workspace", [{
    ...original.documents[0], title: "forged",
  }], []);
  assert.throws(() => validateWorkspaceBackupBundle(forged), { code: "workspace_backup_integrity" });
  const archivedMarkdown = "Markdown from another renderer version";
  const previousRenderer = makeWorkspaceBackupBundle("workspace", [{
    ...original.documents[0], markdown: archivedMarkdown,
    markdownSha256: createHash("sha256").update(archivedMarkdown).digest("hex"),
  }], []);
  assert.equal(validateWorkspaceBackupBundle(previousRenderer).bundle.documents[0].markdown, archivedMarkdown);
  const repeated = makeWorkspaceBackupBundle("workspace", [original.documents[0], original.documents[0]], []);
  assert.throws(() => validateWorkspaceBackupBundle(repeated), { code: "workspace_backup_integrity" });
  assert.equal(WorkspaceBackupBundleSchema.safeParse({ ...original, arbitrary: true }).success, false);
});

test("offline validation accepts fully contained links and rejects missing targets or unsafe URLs", async () => {
  const validate = offlineValidator();
  const first = page("first", { linkedPage: "second" });
  const second = page("second");
  const checked = await validate(makeWorkspaceBackupBundle("workspace", [first, second], []));
  assert.equal(checked.structuredContent.documentCount, 2);
  assert.equal(checked.structuredContent.blobCount, 0);
  await assert.rejects(() => validate(makeWorkspaceBackupBundle("workspace", [first], [])), {
    code: "backup_native_external_document",
  });
  await assert.rejects(() => validate(makeWorkspaceBackupBundle("workspace", [page("first", { unsafeLink: "javascript:void(0)" })], [])));
});

test("offline validation requires exactly the referenced blob hashes and rejects active media", async () => {
  const validate = offlineValidator();
  const bytes = Buffer.from("portable fixture");
  const file = {
    key: "legacy_key", bytes: bytes.toString("base64"), sizeBytes: bytes.length, mimeType: "text/plain",
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
  const native = page("first", { blobKey: file.key });
  const checked = await validate(makeWorkspaceBackupBundle("workspace", [native], [file]));
  assert.equal(checked.structuredContent.blobCount, 1);
  await assert.rejects(() => validate(makeWorkspaceBackupBundle("workspace", [native], [])), {
    code: "workspace_backup_blob_manifest",
  });
  await assert.rejects(() => validate(makeWorkspaceBackupBundle("workspace", [native], [{ ...file, sha256: "0".repeat(64) }])), {
    code: "invalid_backup_blob",
  });
  await assert.rejects(() => validate(makeWorkspaceBackupBundle("workspace", [native], [{ ...file, mimeType: "text/html" }])), {
    code: "workspace_backup_blob_type",
  });
});

test("blob reads prioritize a native attachment anchor over an earlier selected link", () => {
  const physical = fixture({ blobKey: "blob_key" });
  const linked = fixture({ unsafeLink: "affine://blob/blob_key" });
  const cases = [
    [[linked, "link"], [physical, "attachment"]],
    [[physical, "attachment"], [linked, "link"]],
  ];
  for (const docs of cases) {
    const sources = new Map();
    for (const [doc, name] of docs) collectSourceBlobKeys(doc, sources, name);
    assert.deepEqual(sources.get("blob_key"), ["attachment", "link"]);
  }
  physical.destroy();
  linked.destroy();
});

test("offline validation scopes absolute workspace links to the recorded source origin", async () => {
  const validate = offlineValidator();
  const options = { sourceBaseUrl: "https://source.example" };
  const external = page("first", { unsafeLink: "https://unrelated.example/workspace/workspace/unselected" });
  const checked = await validate(makeWorkspaceBackupBundle("workspace", [external], [], options));
  assert.equal(checked.structuredContent.documentCount, 1);
  const internal = page("first", { unsafeLink: "https://source.example/workspace/workspace/second?mode=edgeless#node" });
  await assert.rejects(() => validate(makeWorkspaceBackupBundle("workspace", [internal], [], options)), {
    code: "backup_native_external_document",
  });
  assert.equal((await validate(makeWorkspaceBackupBundle("workspace", [internal, page("second")], [], options)))
    .structuredContent.documentCount, 2);
});
