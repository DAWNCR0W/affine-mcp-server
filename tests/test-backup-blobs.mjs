import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { createServer } from "node:http";
import { once } from "node:events";
import { test } from "node:test";
import * as Y from "yjs";
import { GraphQLClient } from "../dist/graphqlClient.js";
import {
  assertRevertBlobsAvailable,
  BackupBlobRestoreFailure,
  captureBackupBlobs,
  collectNativeBackupBlobKeys,
  restoreBackupBlobs,
  validateBackupBlobs,
  verifyRestoredBackupBlobs,
} from "../dist/workspaceBackupBlobs.js";

const sourceKey = "source-file.bin";
const bytes = Buffer.from([0x00, 0xff, 0x0d, 0x0a, 0x61]);
const contentKey = createHash("sha256").update(bytes).digest("base64url");
const sha256 = createHash("sha256").update(bytes).digest("hex");
const canonicalBlob = { key: sourceKey, bytes: bytes.toString("base64"), sha256, sizeBytes: bytes.length, mimeType: "application/octet-stream" };
const auth = "Bearer backup-test";

function block(doc, id, flavour) {
  const result = new Y.Map();
  result.set("sys:id", id);
  result.set("sys:flavour", flavour);
  doc.getMap("blocks").set(id, result);
  return result;
}

test("native blob references include image, attachment, rich-text links, and both database cell formats", () => {
  const doc = new Y.Doc();
  try {
    block(doc, "image", "affine:image").set("prop:sourceId", "image-1.png");
    const attachment = block(doc, "attachment", "affine:attachment");
    attachment.set("prop:sourceId", "attachment-1.pdf");
    attachment.set("prop:name", "affine://blob/attachment-filename");
    attachment.set("prop:caption", "affine://blob/literal-caption");
    const paragraph = block(doc, "text", "affine:paragraph");
    const body = new Y.Text();
    body.insert(0, "affine://blob/plain-prose", { link: "  AFFINE://BLOB/linked%2Dpdf  " });
    paragraph.set("prop:text", body);
    paragraph.set("prop:url", "affine://blob/native-url");
    const database = block(doc, "database", "affine:database");
    const columns = new Y.Array();
    columns.insert(0, [
      { id: "file", type: "attachment" }, { id: "number", type: "number" }, { id: "urlCell", type: "link" },
    ]);
    database.set("prop:columns", columns);
    database.set("prop:cells", {
      row1: {
        file: { value: { "db-native": { id: "db-native", name: "affine://blob/db-native-filename", order: "a0" } } },
        number: { value: { ignored: { id: "ignore-not-attachment" } } },
        urlCell: { value: "affine://blob/db-link" },
      },
      row2: {
        file: { value: [{ sourceId: "db-legacy", name: "affine://blob/db-legacy-filename" }, { sourceId: "image-1.png", name: "existing.png" }] },
      },
    });
    assert.deepEqual(collectNativeBackupBlobKeys(doc), [
      "attachment-1.pdf", "db-legacy", "db-link", "db-native", "image-1.png", "linked-pdf", "native-url",
    ]);
    doc.getMap("blocks").get("image").set("prop:sourceId", "https://example.invalid/remote-image");
    assert.throws(() => collectNativeBackupBlobKeys(doc), { code: "invalid_backup_blob" });
  } finally {
    doc.destroy();
  }
});

test("strict blob wire validation checks budget, duplicates, canonical encoding, and digest", () => {
  validateBackupBlobs([canonicalBlob], bytes.length);
  for (const entry of [
    { ...canonicalBlob, key: ".." },
    { ...canonicalBlob, key: "https://example.invalid/blob" },
    { ...canonicalBlob, bytes: canonicalBlob.bytes.replace("=", "\n") },
    { ...canonicalBlob, bytes: bytes.toString("base64url") },
    { ...canonicalBlob, sha256: "0".repeat(64) },
    { ...canonicalBlob, mimeType: "application/octet-stream\r\nX-Wrong: true" },
    { ...canonicalBlob, sizeBytes: Number.MAX_SAFE_INTEGER },
  ]) {
    assert.throws(() => validateBackupBlobs([entry], bytes.length), { code: "invalid_backup_blob" });
  }
  assert.throws(() => validateBackupBlobs([canonicalBlob], bytes.length - 1), { code: "invalid_backup_blob" });
  assert.throws(() => validateBackupBlobs([canonicalBlob, canonicalBlob], bytes.length * 2), { code: "invalid_backup_blob" });
});

test("aliases of one content-addressed blob cannot disagree on media type", async t => {
  const alias = { ...canonicalBlob, key: "alias.bin" };
  validateBackupBlobs([canonicalBlob, alias], bytes.length * 2);
  const conflict = { ...alias, mimeType: "text/plain" };
  assert.throws(() => validateBackupBlobs([canonicalBlob, conflict], bytes.length * 2), { code: "invalid_backup_blob" });
  const { gql, requests } = await fixture(t, { scoped: true });
  await assert.rejects(restoreBackupBlobs(gql, "target", [canonicalBlob, conflict]), { code: "invalid_backup_blob" });
  assert.deepEqual(requests, [], "a contradictory bundle must fail before inspecting or uploading any blob");
});

test("source-scoped restore uploads and verifies identical blob aliases once", async t => {
  const alias = { ...canonicalBlob, key: "alias.bin" };
  const { gql, requests, sourceDocIds } = await fixture(t, { scoped: true });
  const backup = [canonicalBlob, alias];
  const restored = await restoreBackupBlobs(gql, "target", backup);
  assert.deepEqual([...restored.keyMap], [[sourceKey, contentKey], [alias.key, contentKey]]);
  assert.deepEqual(restored.pendingVerification, [sourceKey, alias.key]);
  assert.equal(requests.filter(request => request.method === "POST").length, 1);

  sourceDocIds.add("target:destination-doc");
  const before = requests.length;
  await verifyRestoredBackupBlobs(gql, "target", backup, restored, new Map([
    [sourceKey, "destination-doc"], [alias.key, "destination-doc"],
  ]));
  assert.deepEqual(restored.pendingVerification, []);
  assert.deepEqual(restored.uploaded.map(entry => entry.status), ["verified", "verified"]);
  assert.equal(requests.slice(before).filter(({ url }) => url.pathname.includes("/blobs/v1/")).length, 1);
});

test("verified blob aliases do not hide denied access through a different restored page", async t => {
  const alias = { ...canonicalBlob, key: "alias.bin" };
  const { gql, requests, sourceDocIds, deniedDocIds } = await fixture(t, { scoped: true });
  const backup = [canonicalBlob, alias];
  const restored = await restoreBackupBlobs(gql, "target", backup);
  sourceDocIds.add("target:readable-page");
  deniedDocIds.add("target:revoked-page");
  await assert.rejects(verifyRestoredBackupBlobs(gql, "target", backup, restored, new Map([
    [sourceKey, "readable-page"], [alias.key, "revoked-page"],
  ])), error => error instanceof BackupBlobRestoreFailure && error.failedSourceKey === alias.key);
  assert.deepEqual(restored.uploaded.map(entry => entry.status), ["verified", "pending_verification"]);
  assert.equal(requests.filter(({ url }) => url.searchParams.get("docId") === "revoked-page").length, 1);
});

async function fixture(t, {
  scoped = false,
  uploadResult = contentKey,
  sourceMediaType = "application/octet-stream",
  targetMediaType = sourceMediaType,
  sendSourceResponse,
} = {}) {
  const requests = [];
  const stored = new Map([[`source/${sourceKey}`, bytes]]);
  const sourceDocIds = new Set(["source:source-doc"]);
  const deniedDocIds = new Set();
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, "http://localhost");
    requests.push({ url, method: request.method, auth: request.headers.authorization });
    if (request.headers.authorization !== auth) {
      response.writeHead(401).end();
      return;
    }
    if (request.method === "POST" && url.pathname === "/graphql") {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const form = Buffer.concat(chunks);
      const body = form.toString("latin1");
      const filename = body.match(/name="0"; filename="([^"]+)"/);
      if (!filename || !body.includes('"workspaceId":"target"')) {
        response.writeHead(400).end();
        return;
      }
      const payload = form.subarray(body.indexOf("\r\n\r\n", filename.index) + 4, body.lastIndexOf("\r\n--"));
      const wantedKey = createHash("sha256").update(payload).digest("base64url");
      if (filename[1] !== wantedKey) {
        response.writeHead(400).end();
        return;
      }
      stored.set(`target/${filename[1]}`, payload);
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: { setBlob: uploadResult } }));
      return;
    }
    const match = url.pathname.match(/^\/api\/workspaces\/(source|target)\/blobs\/(v1\/)?([^/]+)$/);
    if (!match) {
      response.writeHead(404).end();
      return;
    }
    const [, workspaceId, v1, key] = match;
    if (scoped && !v1) {
      response.writeHead(403, { "content-type": "application/json" }).end(JSON.stringify({
        name: "UNSUPPORTED_CLIENT_VERSION",
        data: { requiredVersion: ">=0.27.0 (source-scoped blob protocol)" },
      }));
      return;
    }
    const sourceDoc = `${workspaceId}:${url.searchParams.get("docId")}`;
    if (scoped && deniedDocIds.has(sourceDoc)) {
      response.writeHead(403).end();
      return;
    }
    if (scoped && (url.searchParams.get("sourceType") !== "currentDoc" || !sourceDocIds.has(sourceDoc))) {
      response.writeHead(404).end();
      return;
    }
    const payload = stored.get(`${workspaceId}/${decodeURIComponent(key)}`);
    if (!payload) {
      response.writeHead(404).end();
      return;
    }
    const mediaType = workspaceId === "source" ? sourceMediaType : targetMediaType;
    if (workspaceId === "source" && sendSourceResponse) {
      sendSourceResponse(response, payload, mediaType);
      return;
    }
    response.writeHead(200, { "content-type": mediaType, "content-length": payload.length }).end(payload);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  return {
    gql: new GraphQLClient({ endpoint: `${baseUrl}/graphql`, baseUrl, bearer: "backup-test" }),
    anonymous: new GraphQLClient({ endpoint: `${baseUrl}/graphql`, baseUrl }),
    requests,
    sourceDocIds,
    deniedDocIds,
    stored,
  };
}

test("backup transfers only authenticated bytes and reuses any verified content-addressed destination", async t => {
  const { gql, anonymous, requests } = await fixture(t);
  await assert.rejects(captureBackupBlobs(anonymous, "source", [sourceKey], bytes.length), { code: "auth_required" });
  await assert.rejects(captureBackupBlobs(gql, "source", ["https://example.invalid"], bytes.length), { code: "invalid_backup_blob" });
  assert.equal(requests.length, 0);
  await assert.rejects(captureBackupBlobs(gql, "source", [sourceKey], bytes.length - 1), { code: "backup_blob_read_failed" });
  const backup = await captureBackupBlobs(gql, "source", [sourceKey, sourceKey], bytes.length);
  assert.deepEqual(backup, [canonicalBlob]);
  const first = await restoreBackupBlobs(gql, "target", backup);
  assert.deepEqual(first.keyMap, new Map([[sourceKey, contentKey]]));
  assert.equal(first.uploaded[0].status, "verified");
  const second = await restoreBackupBlobs(gql, "target", backup);
  assert.equal(second.uploaded[0].status, "reused");
  assert.equal(requests.filter(request => request.method === "POST").length, 1);
  assert.ok(requests.every(request => request.auth === auth));
});

test("snapshot revert checks newly reintroduced blob references without attempting upload", async t => {
  const { gql, requests, stored } = await fixture(t, { scoped: true });
  const source = new Y.Doc();
  const current = new Y.Doc();
  try {
    block(source, "attachment", "affine:attachment").set("prop:sourceId", sourceKey);
    await assertRevertBlobsAvailable(gql, "source", "source-doc", source, current);
    stored.delete(`source/${sourceKey}`);
    await assert.rejects(assertRevertBlobsAvailable(gql, "source", "source-doc", source, current), {
      code: "document_snapshot_blob_unavailable",
    });
    block(current, "attachment", "affine:attachment").set("prop:sourceId", sourceKey);
    const priorRequests = requests.length;
    await assertRevertBlobsAvailable(gql, "source", "source-doc", source, current);
    assert.equal(requests.length, priorRequests, "keep existing references without fetching unrelated files");
    assert.ok(requests.every(request => request.method === "GET"));
  } finally {
    source.destroy();
    current.destroy();
  }
});

test("snapshot availability rejects a truncated stream and HTTP 200 with Content-Range", async t => {
  const source = new Y.Doc();
  const current = new Y.Doc();
  block(source, "attachment", "affine:attachment").set("prop:sourceId", sourceKey);
  try {
    const truncated = await fixture(t, {
      sendSourceResponse(response, payload, mediaType) {
        response.writeHead(200, { "content-type": mediaType, "content-length": payload.length });
        response.write(payload.subarray(0, -1));
        // Send the successful headers and only part of the declared body.
        setTimeout(() => response.destroy(), 20);
      },
    });
    const ranged = await fixture(t, {
      sendSourceResponse(response, payload, mediaType) {
        response.writeHead(200, {
          "content-type": mediaType,
          "content-length": payload.length,
          "content-range": `bytes 0-${payload.length - 1}/${payload.length + 1}`,
        }).end(payload);
      },
    });
    const incompleteGzip = await fixture(t, {
      sendSourceResponse(response, payload, mediaType) {
        const encoded = gzipSync(payload).subarray(0, -8);
        response.writeHead(200, {
          "content-type": mediaType, "content-encoding": "gzip", "content-length": encoded.length,
        }).end(encoded);
      },
    });
    for (const { gql, requests } of [truncated, ranged, incompleteGzip]) {
      await assert.rejects(assertRevertBlobsAvailable(gql, "source", "source-doc", source, current), {
        code: "document_snapshot_blob_unavailable",
      });
      assert.deepEqual(requests.map(request => request.method), ["GET"]);
    }
  } finally {
    source.destroy();
    current.destroy();
  }
});

test("snapshot blob checks preserve opaque keys and ignore archive limits for current references", async t => {
  const { gql, requests, stored } = await fixture(t, { scoped: true });
  const source = new Y.Doc();
  const current = new Y.Doc();
  const opaque = "Folder/My image (1).png";
  try {
    block(source, "attachment", "affine:attachment").set("prop:sourceId", opaque);
    block(current, "attachment", "affine:attachment").set("prop:sourceId", opaque);
    for (let index = 1; index <= 256; index++) {
      block(current, `image-${index}`, "affine:image").set("prop:sourceId", `file-${index}.bin`);
    }
    await assertRevertBlobsAvailable(gql, "source", "source-doc", source, current);
    assert.deepEqual(requests, []);
    assert.throws(() => collectNativeBackupBlobKeys(source), { code: "invalid_backup_blob" });
    current.getMap("blocks").delete("attachment");
    stored.set(`source/${opaque}`, bytes);
    await assertRevertBlobsAvailable(gql, "source", "source-doc", source, current);
    assert.ok(requests.some(({ url }) => decodeURIComponent(url.pathname).endsWith(`/${opaque}`)));
  } finally {
    source.destroy();
    current.destroy();
  }
});

test("snapshot reference verification bounds only newly reintroduced attachment reads", async t => {
  const { gql, requests } = await fixture(t, { scoped: true });
  const source = new Y.Doc();
  const current = new Y.Doc();
  try {
    for (let index = 0; index <= 256; index++) {
      block(source, `image-${index}`, "affine:image").set("prop:sourceId", `file-${index}.bin`);
    }
    await assert.rejects(assertRevertBlobsAvailable(gql, "source", "source-doc", source, current), {
      code: "document_snapshot_blob_verification_limit",
    });
    assert.deepEqual(requests, []);
  } finally {
    source.destroy();
    current.destroy();
  }
});

test("source-scoped backup uses source and restored document IDs and reports pending verification", async t => {
  const { gql, requests, sourceDocIds } = await fixture(t, { scoped: true });
  const backup = await captureBackupBlobs(gql, "source", [sourceKey], bytes.length, new Map([[sourceKey, ["wrong-doc", "source-doc"]]]));
  const restored = await restoreBackupBlobs(gql, "target", backup);
  assert.deepEqual(restored.pendingVerification, [sourceKey]);
  assert.equal(restored.uploaded[0].status, "pending_verification");
  await assert.rejects(verifyRestoredBackupBlobs(gql, "target", backup, restored, new Map([[sourceKey, "destination-doc"]])), BackupBlobRestoreFailure);

  // A missing source reference becomes visible after the upload and first read.
  const uploads = requests.filter(request => request.method === "POST").length;
  const delay = setTimeout(() => sourceDocIds.add("target:destination-doc"), 90);
  t.after(() => clearTimeout(delay));
  await verifyRestoredBackupBlobs(gql, "target", backup, restored, new Map([[sourceKey, ["wrong-doc", "destination-doc"]]]));
  assert.equal(requests.filter(request => request.method === "POST").length, uploads);
  assert.deepEqual(restored.pendingVerification, []);
  assert.equal(restored.uploaded[0].status, "verified");
  assert.ok(requests.some(({ url }) => url.pathname.includes("/blobs/v1/") && url.searchParams.get("docId") === "source-doc"));
  assert.ok(requests.some(({ url }) => url.pathname.includes("/blobs/v1/") && url.searchParams.get("docId") === "destination-doc"));
});

test("media type verification accepts case and transport parameters but rejects a type change", async t => {
  const match = await fixture(t, {
    sourceMediaType: "TEXT/PLAIN; charset=UTF-8",
    targetMediaType: "text/plain; charset=us-ascii",
  });
  const matchingBackup = await captureBackupBlobs(match.gql, "source", [sourceKey], bytes.length);
  assert.equal(matchingBackup[0].mimeType, "text/plain");
  const matchingRestore = await restoreBackupBlobs(match.gql, "target", matchingBackup);
  assert.equal(matchingRestore.uploaded[0].status, "verified");

  const mismatch = await fixture(t, { sourceMediaType: "text/plain", targetMediaType: "application/octet-stream" });
  const mismatchedBackup = await captureBackupBlobs(mismatch.gql, "source", [sourceKey], bytes.length);
  const targetPath = `target/${contentKey}`;
  mismatch.stored.set(targetPath, bytes);
  await assert.rejects(restoreBackupBlobs(mismatch.gql, "target", mismatchedBackup), {
    reasonCode: "backup_blob_media_type_mismatch",
    writeMayHaveApplied: false,
  });
  assert.equal(mismatch.requests.some(request => request.method === "POST"), false);
  mismatch.stored.delete(targetPath);
  await assert.rejects(restoreBackupBlobs(mismatch.gql, "target", mismatchedBackup), {
    reasonCode: "backup_blob_media_type_mismatch",
    writeMayHaveApplied: true,
  });
});

test("source-scoped verification rejects matching bytes served with a different media type", async t => {
  const { gql, sourceDocIds } = await fixture(t, {
    scoped: true, sourceMediaType: "text/plain", targetMediaType: "application/octet-stream",
  });
  const backup = await captureBackupBlobs(gql, "source", [sourceKey], bytes.length, new Map([[sourceKey, "source-doc"]]));
  const restored = await restoreBackupBlobs(gql, "target", backup);
  sourceDocIds.add("target:destination-doc");
  await assert.rejects(
    verifyRestoredBackupBlobs(gql, "target", backup, restored, new Map([[sourceKey, "destination-doc"]])),
    { reasonCode: "backup_blob_media_type_mismatch", writeMayHaveApplied: true },
  );
  assert.deepEqual(restored.pendingVerification, [sourceKey]);
});

test("destination collision and unexpected server storage keys produce an honest partial receipt", async t => {
  const { gql, requests, stored } = await fixture(t, { uploadResult: "unexpected-key" });
  stored.set(`target/${contentKey}`, Buffer.alloc(bytes.length, 0x21));
  await assert.rejects(restoreBackupBlobs(gql, "target", [canonicalBlob]), error => {
    assert(error instanceof BackupBlobRestoreFailure);
    assert.equal(error.writeMayHaveApplied, false);
    assert.equal(error.failedSourceKey, sourceKey);
    assert.equal(error.partial.uploaded.length, 0);
    return true;
  });
  assert.equal(requests.some(request => request.method === "POST"), false);

  stored.delete(`target/${contentKey}`);
  await assert.rejects(restoreBackupBlobs(gql, "target", [canonicalBlob]), error => {
    assert(error instanceof BackupBlobRestoreFailure);
    assert.equal(error.writeMayHaveApplied, true);
    assert.match(error.message, /unexpected key/);
    assert.equal(error.partial.keyMap.size, 0);
    assert.deepEqual(error.partial.uploaded, [{ sourceKey, targetKey: "unexpected-key", status: "unconfirmed" }]);
    return true;
  });
});

test("an acknowledged upload without a usable response preserves the attempted content key", async t => {
  const { gql, stored } = await fixture(t, { uploadResult: null });
  await assert.rejects(restoreBackupBlobs(gql, "target", [canonicalBlob]), error => {
    assert(error instanceof BackupBlobRestoreFailure);
    assert.equal(error.writeMayHaveApplied, true);
    assert.deepEqual(error.partial.uploaded, [{ sourceKey, targetKey: contentKey, status: "unconfirmed" }]);
    assert.deepEqual(stored.get(`target/${contentKey}`), bytes);
    return true;
  });
});
