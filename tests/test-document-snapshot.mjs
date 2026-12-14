import assert from "node:assert/strict";
import { test } from "node:test";
import * as Y from "yjs";
import {
  MAX_DOCUMENT_SNAPSHOT_BYTES, SNAPSHOT_RETENTION_MS,
  DocumentSnapshotStore, assertNativeSnapshotContent, decodeDocumentSnapshotBase64,
  loadSnapshotDocument, stageNativeSnapshotRevert,
} from "../dist/documentSnapshot.js";

function makeBlock(id, flavour) {
  const block = new Y.Map();
  block.set("sys:id", id);
  block.set("sys:flavour", flavour);
  return block;
}

function fixture() {
  const doc = new Y.Doc();
  const blocks = doc.getMap("blocks");
  const page = makeBlock("page", "affine:page");
  const children = new Y.Array();
  children.insert(0, ["paragraph", "image"]);
  page.set("sys:children", children);
  blocks.set("page", page);
  const paragraph = makeBlock("paragraph", "affine:paragraph");
  const text = new Y.Text();
  text.insert(0, "linked", { link: "https://example.com", comment: "native-comment-mark" });
  text.insert(6, " plain\n");
  paragraph.set("prop:text", text);
  blocks.set("paragraph", paragraph);
  const image = makeBlock("image", "affine:image");
  const nested = new Y.Map();
  nested.set("reference", { blob: "stored-key", coordinates: [1, 2, 3] });
  image.set("prop:data", nested);
  blocks.set("image", image);
  return doc;
}

test("revert restores native blocks, IDs, ordering, formatting, references and deletions", () => {
  const doc = fixture();
  const original = loadSnapshotDocument(Y.encodeStateAsUpdate(doc));
  const blocks = doc.getMap("blocks");
  const paragraph = blocks.get("paragraph");
  const prevText = paragraph.get("prop:text");
  const children = blocks.get("page").get("sys:children");
  prevText.delete(0, prevText.length);
  prevText.insert(0, "modified");
  paragraph.set("prop:extra", true);
  blocks.delete("image");
  children.delete(1, 1);
  children.insert(1, ["extra"]);
  blocks.set("extra", makeBlock("extra", "affine:paragraph"));
  const current = loadSnapshotDocument(Y.encodeStateAsUpdate(doc));
  const activeText = current.getMap("blocks").get("paragraph").get("prop:text");
  const update = stageNativeSnapshotRevert(current, original);
  assert.ok(update);
  assert.equal(activeText, current.getMap("blocks").get("paragraph").get("prop:text"));
  Y.applyUpdate(doc, update);
  const observed = loadSnapshotDocument(Y.encodeStateAsUpdate(doc));
  assertNativeSnapshotContent(observed, original);
  assert.equal(stageNativeSnapshotRevert(observed, original), undefined);
  assert.equal(observed.getMap("blocks").get("paragraph").get("prop:text").toDelta()[0].attributes.comment, "native-comment-mark");
  for (const instance of [doc, original, current, observed]) instance.destroy();
});

test("opaque snapshot handles enforce identity, integrity copy isolation, expiry and capacity", () => {
  const doc = fixture();
  const bytes = Y.encodeStateAsUpdate(doc);
  const snapshots = new DocumentSnapshotStore();
  const owner = { scope: "scope1", endpoint: "https://example.com/graphql", workspaceId: "ws", docId: "doc" };
  const created = snapshots.create(owner, bytes, "revision", 100);
  for (const key of Object.keys(owner)) {
    assert.throws(() => snapshots.load({ ...owner, [key]: "wrong" }, created.snapshotId, 101), { code: "document_snapshot_unavailable" });
  }
  snapshots.load(owner, created.snapshotId, 101).update.fill(0);
  assert.deepEqual(snapshots.load(owner, created.snapshotId, 102).update, Buffer.from(bytes));
  for (let i = 0; i < 31; i++) snapshots.create(owner, bytes, "revision", 103);
  assert.throws(() => snapshots.create(owner, bytes, "revision", 104), { code: "document_snapshot_capacity" });
  assert.throws(() => snapshots.load(owner, created.snapshotId, 100 + SNAPSHOT_RETENTION_MS), { code: "document_snapshot_unavailable" });
  assert.throws(() => snapshots.create(owner, new Uint8Array(MAX_DOCUMENT_SNAPSHOT_BYTES + 1), "revision"), { code: "document_snapshot_size" });
  doc.destroy();
});

test("a recreated document with the same BlockSuite IDs fails the lineage check", () => {
  const original = fixture();
  const recreated = fixture();
  assert.throws(() => stageNativeSnapshotRevert(recreated, original), { code: "document_snapshot_lineage_mismatch" });
  original.destroy();
  recreated.destroy();
});

test("unsupported native states fail before staging any update", () => {
  const doc = fixture();
  doc.getMap("blocks").get("paragraph").set("prop:anchor", { item: null, assoc: 0 });
  assert.throws(() => loadSnapshotDocument(Y.encodeStateAsUpdate(doc)), { code: "document_snapshot_unsupported" });
  doc.getMap("unexpected").set("state", 1);
  assert.throws(() => loadSnapshotDocument(Y.encodeStateAsUpdate(doc)), { code: "document_snapshot_unsupported" });
  assert.throws(() => decodeDocumentSnapshotBase64("Aw"), { code: "document_snapshot_unsupported" });
  doc.destroy();
});

test("snapshot capture rejects dangling or cyclic trees and multiply placed children", () => {
  const snapshotCode = { code: "document_snapshot_unsupported" };
  const cases = [
    doc => doc.getMap("blocks").get("page").get("sys:children").push(["missing"]),
    doc => doc.getMap("blocks").get("paragraph").set("sys:children", Y.Array.from(["page"])),
    doc => doc.getMap("blocks").get("paragraph").set("sys:children", Y.Array.from(["image"])),
    doc => {
      const blocks = doc.getMap("blocks");
      const orphan = makeBlock("orphan", "affine:paragraph");
      orphan.set("sys:children", Y.Array.from(["orphan"]));
      blocks.set("orphan", orphan);
    },
  ];
  for (const arrange of cases) {
    const doc = fixture();
    try {
      arrange(doc);
      assert.throws(() => loadSnapshotDocument(Y.encodeStateAsUpdate(doc)), snapshotCode);
    } finally {
      doc.destroy();
    }
  }
});

test("a valid page edit beyond 64 parent-child edges can still be reverted", () => {
  const doc = new Y.Doc();
  const blocks = doc.getMap("blocks");
  blocks.set("page", makeBlock("page", "affine:page"));
  let parent = blocks.get("page");
  const append = id => {
    const child = makeBlock(id, "affine:paragraph");
    parent.set("sys:children", Y.Array.from([id]));
    blocks.set(id, child);
    parent = child;
  };
  for (let index = 1; index <= 64; index++) append(`node-${index}`);
  const source = loadSnapshotDocument(Y.encodeStateAsUpdate(doc));
  append("node-65");
  const current = loadSnapshotDocument(Y.encodeStateAsUpdate(doc));
  try {
    const delta = stageNativeSnapshotRevert(current, source);
    assert.ok(delta);
    Y.applyUpdate(doc, delta);
    assert.equal(blocks.has("node-65"), false);
    assertNativeSnapshotContent(doc, source);
  } finally {
    for (const instance of [doc, source, current]) instance.destroy();
  }
});
