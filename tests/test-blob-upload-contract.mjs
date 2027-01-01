#!/usr/bin/env node
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { execFileSync } from "node:child_process";
import fsPromises, { chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile, appendFile, truncate, rename } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  decodeBlobContent,
  guessContentType,
  openUploadFile,
  createUploadFileStream,
  loadBlobUploadConfig,
  loadBlobDownloadConfig,
  resolveBlobOutputTarget,
  writeBlobOutput,
  normalizeBlobKey,
  validateBlobRedirect,
  registerBlobTools,
} from "../dist/tools/blobStorage.js";
import { createToolFilter } from "../dist/toolSurface.js";
import { GraphQLClient } from "../dist/graphqlClient.js";
import { normalizeBlobSourceId } from "../dist/urlSafety.js";

function parseToolResult(result) {
  if (result?.structuredContent) {
    return result.structuredContent;
  }
  const raw = result?.content?.[0]?.text;
  return raw ? JSON.parse(raw) : null;
}

function expectToolFailure(result, expected, label) {
  const payload = parseToolResult(result);
  assert.equal(result.isError, true, `${label}: MCP isError`);
  assert.equal(payload.ok, false, `${label}: ok`);
  assert.equal(payload.code, expected.code, `${label}: code`);
  assert.equal(payload.retryable, expected.retryable, `${label}: retryable`);
  assert.equal(payload.status, expected.status, `${label}: status`);
  assert.equal("success" in payload, false, `${label}: failure must not include success`);
  if (expected.error) assert.match(payload.error, expected.error, `${label}: error`);
  return payload;
}

class ToolRegistry {
  tools = new Map();
  definitions = new Map();

  registerTool(name, definition, handler) {
    this.tools.set(name, handler);
    this.definitions.set(name, definition);
  }
}

async function readRequest(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

async function startUploadServer() {
  const requests = [];
  const server = createServer(async (req, res) => {
    let body;
    try { body = await readRequest(req); } catch { res.destroy(); return; }
    requests.push({ path: req.url, body, headers: req.headers });

    if (req.url === "/redirect") {
      res.writeHead(303, { Location: "/redirected-upload" }).end();
      return;
    }

    if (req.url === "/status") {
      res.writeHead(413, { "content-type": "application/json" });
      res.end(JSON.stringify({ errors: [{ message: "payload rejected" }] }));
      return;
    }

    if (req.url === "/invalid-errors") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: { setBlob: "ambiguous-key" }, errors: [{ message: " " }, { message: "upload failed" }] }));
      return;
    }

    if (req.url === "/oversized") {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"data":{"setBlob":"');
      res.end(`${"x".repeat(512)}"}}`);
      return;
    }

    if (req.url === "/timeout") {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"data":');
      const timer = setTimeout(() => {
        if (!res.destroyed) {
          res.end('{"setBlob":"late-key"}}');
        }
      }, 1_000);
      req.once("aborted", () => clearTimeout(timer));
      res.once("close", () => clearTimeout(timer));
      return;
    }

    if (req.url.startsWith("/content-addressed")) {
      const name = body.toString("latin1").match(/name="0"; filename="([^"]+)"/);
      const contents = body.subarray(body.indexOf("\r\n\r\n", name.index) + 4, body.lastIndexOf("\r\n--"));
      const key = createHash("sha256").update(contents).digest("base64url");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(name[1] === key
        ? { data: { setBlob: req.url.endsWith("-wrong-key") ? "wrong-key" : key } }
        : { errors: [{ message: "Blob key mismatch" }], data: null }));
      return;
    }

    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      data: {
        setBlob: req.url === "/opaque-key" ? "Folder/My image (1).png" : "blob-key",
      },
    }));
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Test server did not expose a TCP address.");
  }

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    async close() {
      server.closeAllConnections?.();
      server.close();
      await once(server, "close");
    },
  };
}

function testContentDecoding() {
  assert.equal(decodeBlobContent("test").toString("utf8"), "test");
  assert.equal(decodeBlobContent("test").length, 4, "plain text must not be guessed as Base64");
  assert.equal(decodeBlobContent("  test\n", "utf8").toString("utf8"), "  test\n");
  assert.equal(decodeBlobContent("dGVz\ndA==", "base64").toString("utf8"), "test");
  const largePayload = Buffer.alloc(4 * 1024 * 1024, 0xff);
  assert.deepEqual(decodeBlobContent(largePayload.toString("base64"), "base64"), largePayload);

  assert.throws(
    () => decodeBlobContent("dGVzdA=", "base64"),
    /valid canonical Base64/,
  );
  assert.throws(
    () => decodeBlobContent("Zh==", "base64"),
    /valid canonical Base64/,
    "non-canonical padding bits must be rejected",
  );
  assert.throws(() => decodeBlobContent("Zm9=", "base64"), /valid canonical Base64/);
  assert.throws(() => decodeBlobContent("A===", "base64"), /valid canonical Base64/);
  assert.throws(() => decodeBlobContent("Zm=v", "base64"), /valid canonical Base64/);
  assert.throws(
    () => decodeBlobContent("hello", "utf8", 4),
    /configured limit is 4 bytes/,
  );
  assert.throws(
    () => decodeBlobContent("aGVsbG8=", "base64", 4),
    /configured limit is 4 bytes/,
  );
}

function testConfiguration() {
  assert.deepEqual(loadBlobUploadConfig({}), {
    maxDecodedBytes: 25 * 1024 * 1024,
    timeoutMs: 30_000,
    maxResponseBytes: 1024 * 1024,
    fileRoots: [],
  });
  assert.deepEqual(loadBlobUploadConfig({
    AFFINE_BLOB_UPLOAD_MAX_BYTES: "128",
    AFFINE_BLOB_UPLOAD_TIMEOUT_MS: "250",
    AFFINE_BLOB_UPLOAD_RESPONSE_MAX_BYTES: "512",
  }), {
    maxDecodedBytes: 128,
    timeoutMs: 250,
    maxResponseBytes: 512,
    fileRoots: [],
  });
  assert.throws(
    () => loadBlobUploadConfig({ AFFINE_BLOB_UPLOAD_MAX_BYTES: "0" }),
    /must be a positive integer/,
  );
  assert.throws(
    () => loadBlobUploadConfig({ AFFINE_BLOB_UPLOAD_TIMEOUT_MS: "1.5" }),
    /must be a positive integer/,
  );
  assert.throws(
    () => loadBlobUploadConfig({ AFFINE_BLOB_UPLOAD_TIMEOUT_MS: "2147483648" }),
    /must not exceed 2147483647/,
  );
  assert.throws(
    () => loadBlobUploadConfig({ AFFINE_BLOB_UPLOAD_FILE_ROOTS: "relative/dir" }),
    /must be absolute paths/,
  );
  assert.throws(
    () => loadBlobUploadConfig({ AFFINE_BLOB_UPLOAD_FILE_ROOTS: path.join(tmpdir(), "affine-mcp-missing-root-xyz") }),
    /does not exist/,
  );
}

async function testFileRootConfiguration(root) {
  const config = loadBlobUploadConfig({
    AFFINE_BLOB_UPLOAD_FILE_ROOTS: ` ${root}${path.delimiter}${path.delimiter}${path.join(root, "nested", "..")} `,
  });
  assert.deepEqual(config.fileRoots, [root, root], "roots are trimmed, empty entries dropped and realpath'd");
  assert.equal(guessContentType("/x/Photo.JPG"), "image/jpeg");
  assert.equal(guessContentType("/x/doc.pdf"), "application/pdf");
  assert.equal(guessContentType("/x/noext"), "application/octet-stream");
}

async function testToolContract() {
  const uploadServer = await startUploadServer();
  try {
    const registry = new ToolRegistry();
    const mutationBehavior = {
      cleanup: "false",
      delete: "false",
    };
    const gql = {
      endpoint: `${uploadServer.baseUrl}/success`,
      headers: {
        "x-test-header": "blob-contract",
        "Content-Type": "application/json",
        "CONTENT-LENGTH": "1",
        "Transfer-Encoding": "identity",
      },
      async getConnectionAuth() {
        return {
          endpoint: this.endpoint,
          headers: {
            ...this.headers,
            Cookie: "session=test-cookie",
          },
        };
      },
      async request(query) {
        if (query.includes("deleteBlob")) {
          if (mutationBehavior.delete === "throw") throw new Error("blob deletion timed out");
          return { deleteBlob: mutationBehavior.delete === "true" };
        }
        if (query.includes("releaseDeletedBlobs")) {
          if (mutationBehavior.cleanup === "throw") throw new Error("blob cleanup timed out");
          return { releaseDeletedBlobs: mutationBehavior.cleanup === "true" };
        }
        throw new Error("Unexpected GraphQL request in blob contract test.");
      },
    };
    const uploadOptions = { maxDecodedBytes: 16, timeoutMs: 2_000, maxResponseBytes: 128 };
    registerBlobTools(registry, gql, uploadOptions);

    const uploadBlob = registry.tools.get("upload_blob");
    const deleteBlob = registry.tools.get("delete_blob");
    const cleanupBlobs = registry.tools.get("cleanup_blobs");
    assert.equal(typeof uploadBlob, "function");
    assert.equal(typeof deleteBlob, "function");
    assert.equal(typeof cleanupBlobs, "function");

    const utf8Result = parseToolResult(await uploadBlob({
      workspaceId: "workspace-1",
      content: "test",
      filename: "plain.txt",
      contentType: "text/plain",
    }));
    assert.equal(utf8Result.key, "blob-key");
    assert.equal(utf8Result.encoding, "utf8");
    assert.equal(utf8Result.size, 4);

    const base64Result = parseToolResult(await uploadBlob({
      workspaceId: "workspace-1",
      content: "AAECAw==",
      encoding: "base64",
      filename: "binary.bin",
    }));
    assert.equal(base64Result.encoding, "base64");
    assert.equal(base64Result.size, 4);

    gql.endpoint = `${uploadServer.baseUrl}/opaque-key`;
    const opaqueKeyResult = parseToolResult(await uploadBlob({
      workspaceId: "workspace-1",
      content: "image",
      filename: "My image (1).png",
    }));
    assert.equal(opaqueKeyResult.key, "Folder/My image (1).png");
    assert.equal(normalizeBlobSourceId(opaqueKeyResult.key), opaqueKeyResult.key);
    gql.endpoint = uploadServer.baseUrl;

    assert.equal(uploadServer.requests[0].headers.cookie, "session=test-cookie");
    assert.equal(uploadServer.requests[0].headers["x-test-header"], "blob-contract");
    assert.match(uploadServer.requests[0].headers["content-type"], /^multipart\/form-data; boundary=/);
    assert.notEqual(uploadServer.requests[0].headers["content-length"], "1");
    assert.notEqual(uploadServer.requests[0].headers["transfer-encoding"], "identity");
    assert.match(uploadServer.requests[0].body.toString("utf8"), /plain\.txt/);

    gql.endpoint = uploadServer.baseUrl + "/content-addressed";
    const beforeContentAddressed = uploadServer.requests.length;
    const addressedArgs = {
      workspaceId: "workspace-1",
      content: "AAECAw==",
      encoding: "base64",
      filename: "binary.bin",
      contentType: "application/octet-stream",
    };
    const addressed = parseToolResult(await uploadBlob(addressedArgs));
    const expectedKey = createHash("sha256").update(Buffer.from(addressedArgs.content, "base64")).digest("base64url");
    assert.equal(addressed.id, expectedKey);
    assert.equal(addressed.key, expectedKey);
    assert.equal(addressed.filename, addressedArgs.filename);
    assert.equal(addressed.contentType, addressedArgs.contentType);
    assert.equal(uploadServer.requests.length, beforeContentAddressed + 2);
    gql.endpoint = uploadServer.baseUrl + "/content-addressed-wrong-key";
    expectToolFailure(await uploadBlob(addressedArgs), {
      code: "blob_upload_failed",
      retryable: false,
      status: "failed",
      error: /Blob key mismatch/,
    }, "incorrect key returned after the content-addressed retry");
    gql.endpoint = uploadServer.baseUrl;

    const tooLarge = expectToolFailure(await uploadBlob({
      workspaceId: "workspace-1",
      content: "x".repeat(17),
    }), {
      code: "blob_upload_failed",
      retryable: false,
      status: "failed",
      error: /configured limit is 16 bytes/,
    }, "oversized request");
    assert.equal(tooLarge.kind, "blob.upload");

    expectToolFailure(await uploadBlob({
      workspaceId: "workspace-1",
      content: "ok",
      filename: "unsafe\r\nname.txt",
    }), {
      code: "blob_upload_failed",
      retryable: false,
      status: "failed",
      error: /filename must not contain null bytes or line breaks/,
    }, "unsafe filename");

    gql.endpoint = `${uploadServer.baseUrl}/status`;
    expectToolFailure(await uploadBlob({
      workspaceId: "workspace-1",
      content: "ok",
    }), {
      code: "blob_upload_failed",
      retryable: false,
      status: "failed",
      error: /HTTP 413: payload rejected/,
    }, "HTTP status failure");

    gql.endpoint = `${uploadServer.baseUrl}/redirect`;
    expectToolFailure(await uploadBlob({ workspaceId: "workspace-1", content: "ok" }), {
      code: "blob_upload_failed",
      retryable: false,
      status: "failed",
      error: /HTTP 303 redirect/,
    }, "multipart redirect failure");
    assert.ok(!uploadServer.requests.some(request => request.path === "/redirected-upload"));

    gql.endpoint = `${uploadServer.baseUrl}/invalid-errors`;
    expectToolFailure(await uploadBlob({
      workspaceId: "workspace-1",
      content: "ok",
    }), {
      code: "blob_upload_failed",
      retryable: false,
      status: "failed",
      error: /invalid GraphQL errors/,
    }, "invalid GraphQL errors cannot produce a successful upload receipt");

    gql.endpoint = `${uploadServer.baseUrl}/oversized`;
    expectToolFailure(await uploadBlob({
      workspaceId: "workspace-1",
      content: "ok",
    }), {
      code: "blob_upload_failed",
      retryable: false,
      status: "failed",
      error: /response exceeded the configured limit of 128 bytes/,
    }, "oversized response");

    gql.endpoint = `${uploadServer.baseUrl}/timeout`;
    const timeoutRegistry = new ToolRegistry();
    registerBlobTools(timeoutRegistry, gql, { ...uploadOptions, timeoutMs: 100 });
    expectToolFailure(await timeoutRegistry.tools.get("upload_blob")({
      workspaceId: "workspace-1",
      content: "ok",
    }), {
      code: "blob_upload_timeout",
      retryable: false,
      status: "failed",
      error: /timed out after 100ms/,
    }, "upload timeout");

    const deleteNotApplied = expectToolFailure(await deleteBlob({
      workspaceId: "workspace-1",
      key: "blob-key",
    }), {
      code: "blob_delete_failed",
      retryable: false,
      status: "not_applied",
      error: /did not confirm blob deletion/,
    }, "delete false result");
    assert.equal(deleteNotApplied.deleted, false);

    const cleanupNotApplied = expectToolFailure(
      await cleanupBlobs({
        workspaceId: "workspace-1",
        confirmWorkspaceId: "workspace-1",
      }),
      {
        code: "blob_cleanup_failed",
        retryable: false,
        status: "not_applied",
        error: /did not confirm deleted blob cleanup/,
      },
      "cleanup false result",
    );
    assert.equal(cleanupNotApplied.blobsReleased, false);

    mutationBehavior.delete = "throw";
    expectToolFailure(await deleteBlob({ workspaceId: "workspace-1", key: "blob-key" }), {
      code: "blob_delete_failed",
      retryable: false,
      status: "unconfirmed",
      error: /blob deletion timed out/,
    }, "delete exception");
    mutationBehavior.cleanup = "throw";
    expectToolFailure(await cleanupBlobs({
      workspaceId: "workspace-1",
      confirmWorkspaceId: "workspace-1",
    }), {
      code: "blob_cleanup_failed",
      retryable: false,
      status: "unconfirmed",
      error: /blob cleanup timed out/,
    }, "cleanup exception");

    mutationBehavior.delete = "true";
    mutationBehavior.cleanup = "true";
    assert.equal(parseToolResult(await deleteBlob({
      workspaceId: "workspace-1",
      key: "blob-key",
    })).success, true);
    assert.equal(parseToolResult(await cleanupBlobs({
      workspaceId: "workspace-1",
      confirmWorkspaceId: "workspace-1",
    })).success, true);
  } finally {
    await uploadServer.close();
  }
}

async function listen(handler) {
  const requests = [];
  const server = createServer((req, res) => {
    requests.push({ path: req.url, headers: req.headers });
    handler(req, res);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    requests,
    async close() {
      server.closeAllConnections?.();
      server.close();
      await once(server, "close");
    },
  };
}

async function testGetBlobContract() {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const binary = Buffer.alloc(1024 * 1024, 0xad);
  // Stands in for a pre-signed object-storage URL on another origin.
  const storage = await listen((req, res) => {
    if (req.url.startsWith("/second-hop")) {
      res.writeHead(302, { location: "/must-not-follow" });
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "image/png" });
    res.end(png);
  });
  const abandonedBodies = new Set();
  const affine = await listen((req, res) => {
    const blobs = "/api/workspaces/workspace-1/blobs/";
    if (req.url === `${blobs}card.png` || req.url === `${blobs}Folder%2FMy%20image%20(1).png`) {
      res.writeHead(200, { "content-type": "image/png" });
      res.end(png);
    } else if (req.url === `${blobs}notes.txt`) {
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      res.end("hello");
    } else if (req.url === `${blobs}large.bin`) {
      res.writeHead(200, { "content-length": binary.length });
      res.end(binary);
    } else if (req.url === `${blobs}redirected.png`) {
      res.writeHead(302, { location: `${storage.baseUrl}/signed/redirected.png?sig=abc` });
      res.end();
    } else if (req.url === `${blobs}same-origin.png`) {
      res.writeHead(302, { location: `${blobs}card.png` });
      res.end();
    } else if (req.url === `${blobs}credentials.png`) {
      res.writeHead(302, { location: storage.baseUrl.replace("http://", "http://leaked-user:leaked-password@") + "/signed" });
      res.end();
    } else if (req.url === `${blobs}second-hop.png`) {
      res.writeHead(302, { location: `${storage.baseUrl}/second-hop?secret=signed-secret` });
      res.end();
    } else if (req.url === `${blobs}chunked.png`) {
      res.writeHead(200, { "content-type": "image/png" });
      res.write(png.subarray(0, 4));
      res.end(png.subarray(4));
    } else if (req.url === `${blobs}incomplete.gz`) {
      const shortened = gzipSync(binary).subarray(0, -9);
      res.writeHead(200, { "content-encoding": "gzip", "content-length": shortened.length });
      res.end(shortened);
    } else if (req.url === `${blobs}partial.bin`) {
      res.writeHead(206, { "content-range": "bytes 0-1/10" });
      res.end("ab");
    } else if (req.url === `${blobs}range-on-ok.bin`) {
      res.writeHead(200, { "content-range": "bytes 0-1/10" });
      res.end("ab");
    } else if (req.url === `${blobs}no-content.bin`) {
      res.writeHead(204);
      res.end();
    } else if (req.url === `${blobs}empty.bin`) {
      res.writeHead(200);
      res.end();
    } else if (req.url === `${blobs}hanging-error` || req.url === `${blobs}hanging-redirect` || req.url === `${blobs}hanging-success`) {
      const key = req.url.split("/").at(-1);
      res.once("close", () => abandonedBodies.add(key));
      res.writeHead(key === "hanging-error" ? 500 : key === "hanging-redirect" ? 302 : 200,
        key === "hanging-redirect" ? { location: `${blobs}card.png` } : {});
      res.write("never ending body");
    } else if (req.url === `${blobs}private.png`) {
      res.writeHead(401);
      res.end();
    } else if (req.url === `${blobs}hanging-denial.png`) {
      res.once("close", () => abandonedBodies.add("hanging-denial.png"));
      res.writeHead(403, { "content-type": "application/json" });
      res.write('{"name":"UNSUPPORTED_CLIENT_VERSION","data":');
    } else if (req.url === `${blobs}scoped.png`) {
      res.writeHead(403, { "content-type": "Application/JSON; charset=UTF-8" });
      res.end(JSON.stringify({
        name: "UNSUPPORTED_CLIENT_VERSION",
        data: { requiredVersion: ">=0.27.0 (source-scoped blob protocol)" },
      }));
    } else if (req.url === `${blobs}v1/scoped.png?sourceType=currentDoc&docId=doc%2F1`) {
      res.writeHead(200, { "content-type": "image/png" });
      res.end(png);
    } else if (req.url === `${blobs}denied.png` || req.url.startsWith(`${blobs}v1/scoped.png?`)) {
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ name: "DOC_ACTION_DENIED" }));
    } else if (req.url === "/api/workspaces/workspace-default/blobs/card.png") {
      res.writeHead(200, { "content-type": "image/png" });
      res.end(png);
    } else {
      res.writeHead(404);
      res.end();
    }
  });

  try {
    const registry = new ToolRegistry();
    const gql = {
      baseUrl: affine.baseUrl,
      async getConnectionAuth() {
        return { endpoint: `${affine.baseUrl}/graphql`, headers: { Cookie: "session=test-cookie", Authorization: "Bearer test-token", "x-private-header": "private-header" } };
      },
    };
    registerBlobTools(registry, gql, undefined, { workspaceId: "workspace-default" });
    const getBlob = registry.tools.get("get_blob");
    assert.equal(typeof getBlob, "function");

    // Image blobs must be visible to MCP clients as image content, with verifiable metadata.
    const image = await getBlob({ workspaceId: "workspace-1", key: "card.png" });
    assert.equal(image.isError, undefined);
    assert.deepEqual(parseToolResult(image), {
      workspaceId: "workspace-1",
      key: "card.png",
      contentType: "image/png",
      size: png.length,
      sha256: createHash("sha256").update(png).digest("hex"),
    });
    assert.deepEqual(image.content[1], { type: "image", data: png.toString("base64"), mimeType: "image/png" });
    assert.equal(affine.requests.at(-1).headers.cookie, "session=test-cookie");

    let beforeScoped = affine.requests.length;
    expectToolFailure(await getBlob({ workspaceId: "workspace-1", key: "scoped.png" }), {
      code: "blob_source_required", retryable: false, status: "failed", error: /requires the document/,
    }, "newer AFFiNE requires an explicit document source");
    assert.equal(affine.requests.length, beforeScoped + 1);
    beforeScoped = affine.requests.length;
    const scoped = await getBlob({ workspaceId: "workspace-1", key: "scoped.png", docId: "doc/1" });
    assert.deepEqual(scoped.content[1], image.content[1]);
    assert.equal(affine.requests.length, beforeScoped + 2);
    assert.equal(affine.requests.at(-1).headers.cookie, "session=test-cookie");
    beforeScoped = affine.requests.length;
    expectToolFailure(await getBlob({ workspaceId: "workspace-1", key: "scoped.png", docId: "other" }), {
      code: "blob_read_failed", retryable: false, status: "failed", error: /HTTP 403/,
    }, "the source still enforces document access");
    assert.equal(affine.requests.length, beforeScoped + 2);
    beforeScoped = affine.requests.length;
    expectToolFailure(await getBlob({ workspaceId: "workspace-1", key: "denied.png", docId: "doc/1" }), {
      code: "blob_read_failed", retryable: false, status: "failed", error: /HTTP 403/,
    }, "a generic access denial never triggers a source-scoped request");
    assert.equal(affine.requests.length, beforeScoped + 1);

    // Block references (affine://blob/<url-encoded key>) resolve to the exact opaque key.
    const referenced = parseToolResult(await getBlob({
      workspaceId: "workspace-1",
      key: "affine://blob/Folder%2FMy%20image%20(1).png",
    }));
    assert.equal(referenced.key, "Folder/My image (1).png");
    assert.equal(affine.requests.at(-1).path, "/api/workspaces/workspace-1/blobs/Folder%2FMy%20image%20(1).png");

    const defaultWorkspace = parseToolResult(await getBlob({ key: "card.png" }));
    assert.equal(defaultWorkspace.workspaceId, "workspace-default");

    const textBlob = await getBlob({ workspaceId: "workspace-1", key: "notes.txt" });
    assert.equal(parseToolResult(textBlob).contentType, "text/plain");
    assert.equal(textBlob.content[1].type, "resource");
    assert.equal(Buffer.from(textBlob.content[1].resource.blob, "base64").toString("utf8"), "hello");

    for (const [key, status] of [["partial.bin", 206], ["range-on-ok.bin", 200], ["no-content.bin", 204]]) {
      for (const metadataOnly of [false, true]) {
        expectToolFailure(await getBlob({ workspaceId: "workspace-1", key, metadataOnly }), {
          code: "blob_read_failed", retryable: false, status: "failed",
          error: new RegExp(`HTTP ${status} instead of a complete HTTP 200 blob`),
        }, `incomplete response ${key} in ${metadataOnly ? "metadata" : "inline"} mode`);
      }
    }

    const incompleteGzip = await getBlob({ workspaceId: "workspace-1", key: "incomplete.gz" });
    assert.equal(incompleteGzip.isError, true);
    assert.match(parseToolResult(incompleteGzip).error, /encoded response/);
    assert.equal(affine.requests.at(-1).headers["accept-encoding"], "identity");
    const binaryArgs = { workspaceId: "workspace-1", key: "large.bin" };
    const inlineBinary = await getBlob(binaryArgs);
    const metadata = await getBlob({ ...binaryArgs, metadataOnly: true });
    assert.deepEqual(parseToolResult(metadata), parseToolResult(inlineBinary));
    assert.equal(parseToolResult(metadata).size, binary.length);
    assert.equal(parseToolResult(metadata).sha256, createHash("sha256").update(binary).digest("hex"));
    assert.deepEqual(metadata.content.map(({ type }) => type), ["text"]);
    assert(Buffer.byteLength(JSON.stringify(inlineBinary)) - Buffer.byteLength(JSON.stringify(metadata)) > binary.length);

    const beforeInvalidOptions = affine.requests.length;
    expectToolFailure(await getBlob({ ...binaryArgs, metadataOnly: true, outputPath: "/tmp/unused" }), {
      code: "blob_read_failed",
      retryable: false,
      status: "failed",
      error: /metadataOnly cannot be used with outputPath/,
    }, "incompatible metadata output options");
    assert.equal(affine.requests.length, beforeInvalidOptions);

    // A cross-origin storage redirect must never receive AFFiNE credentials.
    const redirected = parseToolResult(await getBlob({ workspaceId: "workspace-1", key: "redirected.png" }));
    assert.equal(redirected.size, png.length);
    assert.equal(storage.requests.length, 1);
    assert.equal(storage.requests[0].headers.cookie, undefined);
    assert.equal(storage.requests[0].headers.authorization, undefined);
    assert.equal(storage.requests[0].headers["x-private-header"], undefined);
    assert.equal(storage.requests[0].headers["accept-encoding"], "identity");

    assert.equal(parseToolResult(await getBlob({ workspaceId: "workspace-1", key: "same-origin.png" })).size, png.length);
    assert.equal(affine.requests.at(-1).headers.authorization, "Bearer test-token");
    const beforeCredentials = storage.requests.length;
    const credentials = await getBlob({ workspaceId: "workspace-1", key: "credentials.png" });
    assert.equal(credentials.isError, true);
    assert.equal(storage.requests.length, beforeCredentials, "embedded redirect credentials must never be sent");
    assert.doesNotMatch(JSON.stringify(credentials), /leaked-user|leaked-password/);

    const secondHop = await getBlob({ workspaceId: "workspace-1", key: "second-hop.png" });
    assert.equal(secondHop.isError, true);
    assert.doesNotMatch(JSON.stringify(secondHop), /signed-secret|second-hop\?secret=/);
    assert.equal(storage.requests.filter(request => request.path === "/must-not-follow").length, 0);

    const empty = await getBlob({ workspaceId: "workspace-1", key: "empty.bin" });
    assert.equal(parseToolResult(empty).size, 0);
    assert.equal(empty.content[1].resource.blob, "");
    assert.equal(parseToolResult(empty).contentType, "application/octet-stream");

    // Traversal keys would resolve to a different API route, so they are rejected before any request.
    assert.throws(() => normalizeBlobKey(".."), /non-empty AFFiNE blob key/);
    const requestCount = affine.requests.length;
    for (const key of ["..", "affine://blob/..", "affine://blob/", "affine://blob/%E0%A4%A", "bad\nkey"]) {
      expectToolFailure(await getBlob({ workspaceId: "workspace-1", key }), {
        code: "blob_read_failed",
        retryable: false,
        status: "failed",
      }, `invalid key ${JSON.stringify(key)}`);
    }
    for (const maxBytes of [0, -1, NaN, Infinity, 1.5, 25 * 1024 * 1024 + 1]) {
      assert.equal((await getBlob({ workspaceId: "workspace-1", key: "card.png", maxBytes })).isError, true);
    }
    for (const workspaceId of [".", ".."]) {
      expectToolFailure(await getBlob({ workspaceId, key: "image.png" }), {
        code: "blob_read_failed",
        retryable: false,
        status: "failed",
        error: /valid AFFiNE workspace id/,
      }, `invalid workspaceId ${JSON.stringify(workspaceId)}`);
    }
    assert.equal(normalizeBlobKey("a/../b"), "a/../b", "slashes stay inside one encoded path segment");
    assert.equal(affine.requests.length, requestCount);

    expectToolFailure(await getBlob({ workspaceId: "workspace-1", key: "missing.png" }), {
      code: "blob_not_found",
      retryable: false,
      status: "failed",
      error: /Blob missing\.png was not found in workspace workspace-1/,
    }, "missing blob");

    const unauthorized = expectToolFailure(await getBlob({ workspaceId: "workspace-1", key: "private.png" }), {
      code: "blob_read_failed",
      retryable: false,
      status: "failed",
      error: /HTTP 401/,
    }, "unauthorized blob");
    assert.equal(unauthorized.causeCode, "auth_required");
    assert.doesNotMatch(JSON.stringify(unauthorized), /test-cookie/);

    expectToolFailure(await getBlob({ workspaceId: "workspace-1", key: "card.png", maxBytes: 4 }), {
      code: "blob_read_failed",
      retryable: false,
      status: "failed",
      error: /configured limit (?:is|of) 4 bytes/,
    }, "oversized blob");
    assert.equal((await getBlob({ workspaceId: "workspace-1", key: "chunked.png", maxBytes: 4 })).isError, true);
    for (const [key, message] of [["large.bin", /declared/], ["chunked.png", /exceeded/]]) {
      expectToolFailure(await getBlob({ workspaceId: "workspace-1", key, maxBytes: 4, metadataOnly: true }), {
        code: "blob_read_failed",
        retryable: false,
        status: "failed",
        error: message,
      }, `metadata read limit for ${key}`);
    }

    await getBlob({ workspaceId: "workspace-1", key: "hanging-error" });
    assert.equal(parseToolResult(await getBlob({ workspaceId: "workspace-1", key: "hanging-redirect" })).size, png.length);
    await new Promise(resolve => setTimeout(resolve, 20));
    assert(abandonedBodies.has("hanging-error"), "error bodies must be destroyed, not drained indefinitely");
    assert(abandonedBodies.has("hanging-redirect"), "redirect bodies must be destroyed before following");

    // Accelerate the download and probe deadlines; leave HTTP and socket timers alone.
    const realSetTimeout = globalThis.setTimeout;
    const shortenedDeadlines = new Map([[30_000, 125], [2_000, 25]]);
    globalThis.setTimeout = (fn, ms, ...args) => realSetTimeout(fn, shortenedDeadlines.get(ms) ?? ms, ...args);
    try {
      const beforeDenial = affine.requests.length;
      expectToolFailure(await getBlob({ workspaceId: "workspace-1", key: "hanging-denial.png", docId: "doc/1" }), {
        code: "blob_read_failed", retryable: false, status: "failed", error: /HTTP 403/,
      }, "a stalled JSON denial uses a separate deadline and never starts a second request");
      assert.equal(affine.requests.length, beforeDenial + 1);
      const timedOut = await getBlob({ workspaceId: "workspace-1", key: "hanging-success" });
      assert.equal(timedOut.isError, true);
      assert.match(parseToolResult(timedOut).error, /timed out/);
      let resolveAuth;
      const pendingAuth = new Promise(resolve => { resolveAuth = resolve; });
      const pendingRegistry = new ToolRegistry();
      registerBlobTools(pendingRegistry, { baseUrl: affine.baseUrl, getConnectionAuth: () => pendingAuth });
      const beforeAuth = affine.requests.length;
      const authTimeout = await pendingRegistry.tools.get("get_blob")({ workspaceId: "workspace-1", key: "card.png" });
      assert.equal(authTimeout.isError, true);
      assert.match(parseToolResult(authTimeout).error, /timed out/);
      resolveAuth({ headers: {} });
      await new Promise(resolve => realSetTimeout(resolve, 20));
      assert.equal(affine.requests.length, beforeAuth, "late authentication must not start a download");
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
    assert(abandonedBodies.has("hanging-denial.png"), "the short protocol probe must cancel a stalled denial body");
    assert(abandonedBodies.has("hanging-success"), "timeout must cancel the response body");
  } finally {
    await affine.close();
    await storage.close();
  }
}

async function testBlobCancellation() {
  let notifyStarted;
  let notifyClosed;
  const affine = await listen((req, res) => {
    req.resume();
    req.once("end", () => {
      res.once("close", notifyClosed);
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"data":');
      notifyStarted();
    });
  });
  const sandbox = await realpath(await mkdtemp(path.join(tmpdir(), "affine-blob-cancel-")));
  try {
    const registry = new ToolRegistry();
    const gql = new GraphQLClient({ endpoint: `${affine.baseUrl}/graphql`, baseUrl: affine.baseUrl });
    registerBlobTools(registry, gql, undefined, {}, { fileRoots: [sandbox] });
    const workspaceId = "workspace-1";
    const outputPath = path.join(sandbox, "keep.bin");
    await writeFile(outputPath, "original");
    const inputs = [
      ["get_blob", { workspaceId, key: "card.png", outputPath, overwrite: true }, "read", false],
      ["upload_blob", { workspaceId, content: "ok" }, "upload", true],
      ["delete_blob", { workspaceId, key: "delete-key" }, "delete", true],
      ["cleanup_blobs", { workspaceId, confirmWorkspaceId: workspaceId }, "cleanup", true],
    ];
    for (const [name, input, operation, mutates] of inputs) {
      const handler = registry.tools.get(name);
      const requestCount = affine.requests.length;
      const cancelled = AbortSignal.abort();
      expectToolFailure(await handler(input, { signal: cancelled }), {
        code: `blob_${operation}_cancelled`, retryable: false, status: "failed",
      }, `${name} cancelled before starting`);
      assert.equal(affine.requests.length, requestCount);

      const started = new Promise(resolve => { notifyStarted = resolve; });
      const closed = new Promise(resolve => { notifyClosed = resolve; });
      const controller = new AbortController();
      const call = handler(input, { signal: controller.signal });
      await started;
      controller.abort();
      expectToolFailure(await call, {
        code: `blob_${operation}_cancelled`, retryable: false, status: mutates ? "unconfirmed" : "failed",
      }, `${name} cancelled during response`);
      await closed;
      assert.equal(affine.requests.length, requestCount + 1, "no cancellation retry");
    }
    const authController = new AbortController();
    const authRegistry = new ToolRegistry();
    registerBlobTools(authRegistry, {
      baseUrl: affine.baseUrl,
      getConnectionAuth() {
        authController.abort();
        return new Promise(() => {});
      },
    });
    const beforeAuth = affine.requests.length;
    expectToolFailure(await authRegistry.tools.get("get_blob")({ workspaceId, key: "card.png" }, { signal: authController.signal }), {
      code: "blob_read_cancelled", retryable: false, status: "failed",
    }, "cancellation raised while authentication starts");
    assert.equal(affine.requests.length, beforeAuth);
    assert.equal(await readFile(outputPath, "utf8"), "original");
    assert.deepEqual(await readdir(sandbox), ["keep.bin"]);
  } finally {
    await affine.close();
    await rm(sandbox, { recursive: true, force: true });
  }
}

async function testGetBlobOutputPathContract() {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff]);
  const pngSha = createHash("sha256").update(png).digest("hex");
  const affine = await listen((req, res) => {
    const blobs = "/api/workspaces/workspace-1/blobs/";
    if (req.url === `${blobs}partial.png`) {
      res.writeHead(206, { "content-range": "bytes 0-1/10" });
      res.end(png.subarray(0, 2));
    } else if (req.url === `${blobs}card.png` || req.url === `${blobs}Folder%2Fcard.png`) {
      res.writeHead(200, { "content-type": "image/png" });
      res.end(png);
    } else if (req.url === `${blobs}notes.txt`) {
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      res.end("hello");
    } else if (req.url === `${blobs}declared-big.bin`) {
      res.writeHead(200, { "content-length": "64" });
      res.end(Buffer.alloc(64));
    } else if (req.url === `${blobs}stalled.bin`) {
      res.writeHead(200);
      res.write("x");
    } else if (req.url === `${blobs}chunked-big.bin`) {
      res.writeHead(200);
      res.write(Buffer.alloc(8, 1));
      res.end(Buffer.alloc(8, 2));
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  const sandbox = await realpath(await mkdtemp(path.join(tmpdir(), "affine-mcp-blob-out-")));
  try {
    const root = path.join(sandbox, "allowed");
    const outside = path.join(sandbox, "outside");
    await mkdir(root);
    await mkdir(outside);
    await writeFile(path.join(outside, "secret.txt"), "secret");
    await symlink(outside, path.join(root, "escape-dir"));
    await symlink(path.join(outside, "secret.txt"), path.join(root, "escape.txt"));
    await symlink(path.join(outside, "missing.txt"), path.join(root, "dangling.txt"));
    await writeFile(path.join(root, "kept.txt"), "kept");
    await symlink(path.join(root, "kept.txt"), path.join(root, "in-root.txt"));

    assert.deepEqual(loadBlobDownloadConfig({}), { fileRoots: [] });
    assert.deepEqual(loadBlobDownloadConfig({ AFFINE_BLOB_DOWNLOAD_FILE_ROOTS: ` ${root} ` }), { fileRoots: [root] });
    assert.throws(() => loadBlobDownloadConfig({ AFFINE_BLOB_DOWNLOAD_FILE_ROOTS: "relative/dir" }), /AFFINE_BLOB_DOWNLOAD_FILE_ROOTS entries must be absolute/);
    assert.throws(() => loadBlobDownloadConfig({ AFFINE_BLOB_DOWNLOAD_FILE_ROOTS: path.join(sandbox, "missing") }), /AFFINE_BLOB_DOWNLOAD_FILE_ROOTS entry does not exist/);

    assert.deepEqual(loadBlobDownloadConfig({}, { profile: "read_only" }), { fileRoots: [] });

    const downloadEnv = { AFFINE_BLOB_DOWNLOAD_FILE_ROOTS: root };
    const bearerHttpEnv = { ...downloadEnv, MCP_TRANSPORT: "http", AFFINE_MCP_AUTH_MODE: "bearer" };
    const allowedDownload = loadBlobDownloadConfig(bearerHttpEnv, createToolFilter(bearerHttpEnv));
    assert.deepEqual(allowedDownload, { fileRoots: [root] }, "explicit roots enable file output in full bearer HTTP mode");
    assert.deepEqual(
      loadBlobDownloadConfig(downloadEnv, { profile: "full", oauthServiceWritesAllowed: true }),
      { fileRoots: [root] },
      "acknowledged OAuth service writes retain configured output roots",
    );

    const gql = { baseUrl: affine.baseUrl, async getConnectionAuth() { return { headers: {} }; } };
    const register = (downloadConfig) => {
      const registry = new ToolRegistry();
      registerBlobTools(registry, gql, undefined, {}, downloadConfig);
      register.definition = registry.definitions.get("get_blob");
      return registry.tools.get("get_blob");
    };
    // File output changes the host, so get_blob is advertised as read-only only while it is disabled.
    register(loadBlobDownloadConfig({}));
    assert.equal(register.definition.annotations, undefined, "disabled outputPath keeps the static read-only annotations");
    const getBlob = register(allowedDownload);
    assert.deepEqual(register.definition.annotations, { readOnlyHint: false, destructiveHint: true, idempotentHint: false });
    const failed = (result, error, label, code = "blob_read_failed") =>
      expectToolFailure(result, { code, retryable: false, status: "failed", error }, label);
    const entries = async (directory) => (await readdir(directory)).sort();

    // Without AFFINE_BLOB_DOWNLOAD_FILE_ROOTS, outputPath is rejected before any request.
    const beforeUnconfigured = affine.requests.length;
    const disabled = failed(
      await register(loadBlobDownloadConfig({}))({ workspaceId: "workspace-1", key: "card.png", outputPath: path.join(root, "card.png") }),
      /outputPath downloads are disabled/,
      "disabled",
    );
    assert.equal(disabled.outputPath, path.join(root, "card.png"));
    assert.equal(affine.requests.length, beforeUnconfigured);

    const writeRestrictions = [
      ["read_only profile", createToolFilter({ AFFINE_TOOL_PROFILE: "read_only" })],
      ["authoring profile", createToolFilter({ AFFINE_TOOL_PROFILE: "authoring" })],
      ["write group disabled", createToolFilter({ AFFINE_DISABLED_GROUPS: "write" })],
      ["destructive group disabled", createToolFilter({ AFFINE_DISABLED_GROUPS: "destructive" })],
      ["blobs.write group disabled", createToolFilter({ AFFINE_DISABLED_GROUPS: "blobs.write" })],
      ["OAuth service writes denied", { ...createToolFilter({}), oauthServiceWritesAllowed: false }],
    ];
    const outputPath = path.join(root, "blocked.png");
    for (const [label, restrictions] of writeRestrictions) {
      const config = loadBlobDownloadConfig(downloadEnv, restrictions);
      assert.deepEqual(config.fileRoots, [], label);
      assert.ok(config.disabledReason, label);
      const getRestrictedBlob = register(config);
      assert.equal(register.definition.annotations, undefined, label);
      const before = affine.requests.length;
      failed(
        await getRestrictedBlob({ workspaceId: "workspace-1", key: "card.png", outputPath }),
        /outputPath downloads are disabled/,
        label,
      );
      assert.equal(affine.requests.length, before, `${label}: rejected output must not download`);
      await assert.rejects(() => lstat(outputPath), { code: "ENOENT" }, label);
      const inline = await getRestrictedBlob({ workspaceId: "workspace-1", key: "card.png" });
      assert.deepEqual(inline.content[1], { type: "image", data: png.toString("base64"), mimeType: "image/png" }, label);
    }

    let requests = affine.requests.length;
    failed(await getBlob({ workspaceId: "workspace-1", key: "card.png", outputPath: "relative/card.png" }), /absolute path/, "relative");
    failed(await getBlob({ workspaceId: "workspace-1", key: "card.png", overwrite: true }), /overwrite requires outputPath/, "overwrite alone");

    // Outside the root, through '..' or through a symlinked directory: same rejection, nothing written.
    const outsideError = /not a writable location inside AFFINE_BLOB_DOWNLOAD_FILE_ROOTS/;
    failed(await getBlob({ workspaceId: "workspace-1", key: "card.png", outputPath: path.join(outside, "card.png") }), outsideError, "outside root");
    failed(await getBlob({ workspaceId: "workspace-1", key: "card.png", outputPath: `${root}/../outside/card.png` }), /'\.\.' segments/, "dot-dot");
    failed(await getBlob({ workspaceId: "workspace-1", key: "card.png", outputPath: path.join(root, "escape-dir", "card.png") }), outsideError, "symlinked directory");
    failed(await getBlob({ workspaceId: "workspace-1", key: "card.png", outputPath: path.join(root, "escape-dir", "new", "card.png") }), outsideError, "missing dir below symlink");
    failed(await getBlob({ workspaceId: "workspace-1", key: "card.png", outputPath: path.join(root, "escape-dir") }), outsideError, "symlinked directory target");
    failed(await getBlob({ workspaceId: "workspace-1", key: "card.png", outputPath: sandbox }), outsideError, "parent of root");
    failed(await getBlob({ workspaceId: "workspace-1", key: "Folder/card.png", outputPath: outside }), outsideError, "unusable key outside root");
    assert.deepEqual(await entries(outside), ["secret.txt"]);
    assert.equal(affine.requests.length, requests, "rejected destinations must not start a download");

    expectToolFailure(await getBlob({
      workspaceId: "workspace-1", key: "partial.png", outputPath: path.join(root, "kept.txt"), overwrite: true,
    }), {
      code: "blob_read_failed", retryable: false, status: "failed", error: /HTTP 206/,
    }, "an incomplete blob cannot overwrite an existing local file");
    assert.equal(await readFile(path.join(root, "kept.txt"), "utf8"), "kept");

    // A file path inside the root: missing parents are created and only metadata is returned.
    async function downloadWithPermissiveUmask(args) {
      if (process.platform === "win32") return getBlob(args);
      const previousUmask = process.umask(0);
      try {
        return await getBlob(args);
      } finally {
        process.umask(previousUmask);
      }
    }
    const nestedPath = path.join(root, "photos", "2026", "card.png");
    const saved = await downloadWithPermissiveUmask({ workspaceId: "workspace-1", key: "card.png", outputPath: nestedPath });
    assert.equal(saved.isError, undefined);
    assert.deepEqual(parseToolResult(saved), {
      workspaceId: "workspace-1",
      key: "card.png",
      contentType: "image/png",
      path: nestedPath,
      size: png.length,
      sha256: pngSha,
    });
    assert.equal(saved.content.length, 1, "outputPath must not return the blob inline");
    assert.deepEqual(await readFile(nestedPath), png);
    if (process.platform !== "win32") {
      assert.equal((await lstat(nestedPath)).mode & 0o777, 0o600, "new output is owner-readable and writable");
      assert.equal((await lstat(path.dirname(nestedPath))).mode & 0o777, 0o700, "new output directories are private");
    }

    // Existing files are kept unless overwrite is set, and the check runs before downloading.
    requests = affine.requests.length;
    failed(
      await getBlob({ workspaceId: "workspace-1", key: "notes.txt", outputPath: nestedPath }),
      /outputPath already exists/,
      "exists",
      "blob_output_exists",
    );
    assert.equal(affine.requests.length, requests);
    assert.deepEqual(await readFile(nestedPath), png);
    if (process.platform !== "win32") await chmod(nestedPath, 0o644);
    const replaced = parseToolResult(await downloadWithPermissiveUmask({
      workspaceId: "workspace-1", key: "notes.txt", outputPath: nestedPath, overwrite: true,
    }));
    assert.equal(replaced.contentType, "text/plain");
    assert.equal(replaced.size, 5);
    assert.equal(await readFile(nestedPath, "utf8"), "hello");
    if (process.platform !== "win32") {
      assert.equal((await lstat(nestedPath)).mode & 0o777, 0o600, "replacement is private even when the original file was public");
    }
    assert.deepEqual(await entries(path.dirname(nestedPath)), ["card.png"], "no temporary file may remain");

    // Links outside the root and dangling links produce the same failure before fetching.
    requests = affine.requests.length;
    for (const name of ["escape.txt", "escape-dir", "dangling.txt"]) {
      failed(await getBlob({ workspaceId: "workspace-1", key: "notes.txt", outputPath: path.join(root, name), overwrite: true }),
        outsideError, name);
      assert.equal((await lstat(path.join(root, name))).isSymbolicLink(), true);
    }
    assert.equal(affine.requests.length, requests);
    assert.equal(await readFile(path.join(outside, "secret.txt"), "utf8"), "secret");

    // Overwriting a permitted file link replaces only the link.
    const inRootFileLink = path.join(root, "in-root.txt");
    failed(await getBlob({ workspaceId: "workspace-1", key: "notes.txt", outputPath: inRootFileLink }), /already exists/, "symlink exists", "blob_output_exists");
    await getBlob({ workspaceId: "workspace-1", key: "notes.txt", outputPath: inRootFileLink, overwrite: true });
    assert.equal(await readFile(path.join(root, "kept.txt"), "utf8"), "kept");
    assert.equal((await lstat(inRootFileLink)).isFile(), true);
    assert.equal(await readFile(inRootFileLink, "utf8"), "hello");

    // A directory target (the root itself, or a new path ending in a separator) uses the blob key as filename.
    const intoRoot = parseToolResult(await getBlob({ workspaceId: "workspace-1", key: "affine://blob/card.png", outputPath: root }));
    assert.equal(intoRoot.path, path.join(root, "card.png"));
    assert.deepEqual(await readFile(path.join(root, "card.png")), png);
    const intoNewDirectory = parseToolResult(await getBlob({ workspaceId: "workspace-1", key: "card.png", outputPath: `${path.join(root, "inbox")}${path.sep}` }));
    assert.equal(intoNewDirectory.path, path.join(root, "inbox", "card.png"));
    const inboxLink = path.join(root, "inbox-link");
    await symlink(path.join(root, "inbox"), inboxLink);
    const intoLinkedDirectory = parseToolResult(await getBlob({ workspaceId: "workspace-1", key: "notes.txt", outputPath: inboxLink }));
    assert.equal(intoLinkedDirectory.path, path.join(root, "inbox", "notes.txt"));
    await symlink(path.join(outside, "secret.txt"), path.join(root, "inbox", "outside.txt"));
    failed(await getBlob({ workspaceId: "workspace-1", key: "outside.txt", outputPath: inboxLink, overwrite: true }),
      outsideError, "outside symlink derived from blob key");
    failed(await getBlob({ workspaceId: "workspace-1", key: "card.png", outputPath: root }), /already exists/, "directory target exists", "blob_output_exists");
    failed(await getBlob({ workspaceId: "workspace-1", key: "Folder/card.png", outputPath: root }), /cannot be used as a filename/, "key with slash");
    failed(await getBlob({ workspaceId: "workspace-1", key: "card.png", outputPath: `${nestedPath}${path.sep}` }), outsideError, "file used as directory");

    // maxBytes applies to the declared and the streamed size; failures leave no file behind.
    const limitDirectory = path.join(root, "limits");
    failed(await getBlob({ workspaceId: "workspace-1", key: "declared-big.bin", outputPath: path.join(limitDirectory, "a.bin"), maxBytes: 16 }), /configured limit is 16 bytes/, "declared size");
    failed(await getBlob({ workspaceId: "workspace-1", key: "chunked-big.bin", outputPath: path.join(limitDirectory, "b.bin"), maxBytes: 12 }), /configured limit of 12 bytes/, "streamed size");
    assert.deepEqual(await entries(limitDirectory), []);
    await writeFile(path.join(limitDirectory, "keep.bin"), "keep");
    failed(await getBlob({ workspaceId: "workspace-1", key: "chunked-big.bin", outputPath: path.join(limitDirectory, "keep.bin"), maxBytes: 12, overwrite: true }), /configured limit of 12 bytes/, "streamed size with overwrite");
    assert.equal(await readFile(path.join(limitDirectory, "keep.bin"), "utf8"), "keep", "a failed download must keep the existing file");
    assert.deepEqual(await entries(limitDirectory), ["keep.bin"]);
    assert.equal(parseToolResult(await getBlob({ workspaceId: "workspace-1", key: "chunked-big.bin", outputPath: path.join(limitDirectory, "c.bin"), maxBytes: 16 })).size, 16);

    // AFFINE_BLOB_DOWNLOAD_MAX_BYTES bounds maxBytes in both directions and is the default for streamed calls.
    const limited = (bytes, extra = {}) =>
      register(loadBlobDownloadConfig({ ...downloadEnv, AFFINE_BLOB_DOWNLOAD_MAX_BYTES: String(bytes), ...extra }));
    const large = 100 * 1024 * 1024;
    const getLarge = limited(large);
    const { maxBytes: maxBytesSchema } = register.definition.inputSchema;
    assert.equal(maxBytesSchema.safeParse(large).success, true);
    assert.equal(maxBytesSchema.safeParse(large + 1).success, false);
    assert.match(maxBytesSchema.description, /Defaults to 10485760, or 104857600 with outputPath or metadataOnly/);
    assert.equal(parseToolResult(await getLarge({ workspaceId: "workspace-1", key: "card.png", maxBytes: large })).size, png.length);
    failed(await getLarge({ workspaceId: "workspace-1", key: "card.png", maxBytes: large + 1 }), /no greater than 104857600/, "above the configured limit");
    const getSmall = limited(12);
    for (const [label, args] of [
      ["inline", {}],
      ["metadataOnly", { metadataOnly: true }],
      ["outputPath", { outputPath: path.join(limitDirectory, "d.bin") }],
    ]) {
      failed(await getSmall({ workspaceId: "workspace-1", key: "chunked-big.bin", ...args }), /configured limit of 12 bytes/, `configured default, ${label}`);
    }
    for (const [name, value, error] of [
      ["AFFINE_BLOB_DOWNLOAD_MAX_BYTES", "0", /must be a positive integer/],
      ["AFFINE_BLOB_DOWNLOAD_TIMEOUT_MS", "1.5", /must be a positive integer/],
      ["AFFINE_BLOB_DOWNLOAD_TIMEOUT_MS", "2147483648", /must not exceed 2147483647/],
    ]) {
      assert.throws(() => loadBlobDownloadConfig({ [name]: value }), error);
    }
    failed(
      await limited(large, { AFFINE_BLOB_DOWNLOAD_TIMEOUT_MS: "50" })({ workspaceId: "workspace-1", key: "stalled.bin", metadataOnly: true }),
      /timed out after 50ms/, "configured deadline");
    // The limits hold where file output is refused, too.
    assert.deepEqual(
      loadBlobDownloadConfig({ AFFINE_BLOB_DOWNLOAD_MAX_BYTES: "128", AFFINE_BLOB_DOWNLOAD_TIMEOUT_MS: "250" }, { profile: "read_only" }),
      { maxBytes: 128, timeoutMs: 250, fileRoots: [] },
    );

    // Even a stream that reports a clean end must agree with a declared wire length.
    for (const overwrite of [false, true]) {
      const filename = overwrite ? "keep.bin" : "incomplete.bin";
      const output = path.join(limitDirectory, filename);
      const target = await resolveBlobOutputTarget(output, filename, [root]);
      const body = (async function* () { yield Buffer.from("short"); })();
      const headers = new Headers({ "content-length": "10" });
      await assert.rejects(
        writeBlobOutput({ body, headers }, target, { maxBytes: 16, overwrite, fileRoots: [root] }),
        /did not match its declared Content-Length/,
      );
    }
    assert.equal(await readFile(path.join(limitDirectory, "keep.bin"), "utf8"), "keep");
    assert.deepEqual((await entries(limitDirectory)).sort(), ["c.bin", "keep.bin"]);

    // A missing blob creates neither the file nor its parent directories.
    failed(await getBlob({ workspaceId: "workspace-1", key: "missing.png", outputPath: path.join(root, "never", "missing.png") }), /was not found/, "missing blob", "blob_not_found");
    await assert.rejects(() => lstat(path.join(root, "never")), { code: "ENOENT" });

    // An expired waiter returns while the earlier writer still owns the same path.
    const queuedTarget = await resolveBlobOutputTarget(path.join(root, "queued.bin"), "queued.bin", [root]);
    const queuedOptions = { maxBytes: 16, overwrite: true, fileRoots: [root] };
    const headers = new Headers();
    let markActive;
    const active = new Promise(resolve => { markActive = resolve; });
    let releaseActive;
    const activeGate = new Promise(resolve => { releaseActive = resolve; });
    const activeBody = (async function* () {
      markActive();
      await activeGate;
      yield Buffer.from("first");
    })();
    const activeWrite = writeBlobOutput({ body: activeBody, headers }, queuedTarget, queuedOptions);
    let nextWrite;
    await active;
    const watchdog = setTimeout(releaseActive, 1_500);
    try {
      let expiredBodyRead = false;
      const expiredBody = (async function* () {
        expiredBodyRead = true;
        yield Buffer.from("expired");
      })();
      const controller = new AbortController();
      const expiredWrite = writeBlobOutput({ body: expiredBody, headers }, queuedTarget, {
        ...queuedOptions, signal: controller.signal,
      });
      const rejected = assert.rejects(expiredWrite, /timed out/);
      await Promise.resolve();
      controller.abort();
      await rejected;

      let nextBodyRead = false;
      const nextBody = (async function* () {
        nextBodyRead = true;
        yield Buffer.from("next");
      })();
      nextWrite = writeBlobOutput({ body: nextBody, headers }, queuedTarget, queuedOptions);
      await new Promise(resolve => setTimeout(resolve, 20));
      assert.equal(nextBodyRead, false, "an expired waiter must not release the preceding writer's lock");
      releaseActive();
      await activeWrite;
      await nextWrite;
      assert.equal(expiredBodyRead, false, "an expired waiter must never start writing");
      assert.equal(await readFile(queuedTarget.path, "utf8"), "next");
    } finally {
      clearTimeout(watchdog);
      releaseActive();
      await Promise.allSettled([activeWrite, nextWrite]);
    }

    // A deadline that expires while the last bytes are written must not publish the file.
    const deadlineDirectory = path.join(root, "deadline");
    await mkdir(deadlineDirectory);
    await writeFile(path.join(deadlineDirectory, "kept.bin"), "kept");
    for (const [name, overwrite] of [["new.bin", false], ["kept.bin", true]]) {
      const controller = new AbortController();
      const body = (async function* () { yield Buffer.from("late"); controller.abort(); })();
      const target = await resolveBlobOutputTarget(path.join(deadlineDirectory, name), "late.bin", [root]);
      await assert.rejects(
        () => writeBlobOutput({ body, headers: new Headers() }, target, { maxBytes: 16, overwrite, fileRoots: [root], signal: controller.signal }),
        /timed out/,
      );
    }
    assert.deepEqual(await entries(deadlineDirectory), ["kept.bin"]);
    assert.equal(await readFile(path.join(deadlineDirectory, "kept.bin"), "utf8"), "kept");

    // Case variants must wait for the first writer, even on case-sensitive test volumes.
    const raceDirectory = path.join(root, "race");
    await mkdir(raceDirectory);
    const racePath = path.join(raceDirectory, "result.bin");
    const raceAlias = path.join(raceDirectory, "Result.bin");
    let startWrite;
    const writing = new Promise(resolve => { startWrite = resolve; });
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const slowBody = (async function* () { startWrite(); await gate; yield Buffer.alloc(32); })();
    const first = writeBlobOutput({ body: slowBody, headers: new Headers() },
      await resolveBlobOutputTarget(raceAlias, "a.bin", [root]), { maxBytes: 16, overwrite: false, fileRoots: [root] });
    const firstFailed = assert.rejects(first, /configured limit of 16 bytes/);
    await writing;
    const replacementTarget = await resolveBlobOutputTarget(racePath, "b.bin", [root]);
    const realOpen = fsPromises.open;
    let replacementOpened = false;
    fsPromises.open = (name, ...args) => {
      if (name.startsWith(path.join(raceDirectory, ".affine-blob-"))) replacementOpened = true;
      return realOpen(name, ...args);
    };
    syncBuiltinESMExports();
    let second;
    try {
      second = writeBlobOutput({ body: (async function* () { yield Buffer.from("winner"); })(), headers: new Headers() },
        replacementTarget, { maxBytes: 16, overwrite: true, fileRoots: [root] });
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(replacementOpened, false, "the case-variant overwrite must wait for the first writer");
    } finally {
      fsPromises.open = realOpen;
      syncBuiltinESMExports();
      release();
    }
    await firstFailed;
    assert.equal((await second).size, 6);
    assert.equal(await readFile(racePath, "utf8"), "winner");
    assert.deepEqual(await entries(raceDirectory), ["result.bin"]);

    // The resolver can observe an incomplete file that disappears before preflight acts on it.
    const stalePath = path.join(raceDirectory, "retry.bin");
    let beginStaleWrite;
    const staleWriting = new Promise(resolve => { beginStaleWrite = resolve; });
    let finishStaleWrite;
    const staleWriteGate = new Promise(resolve => { finishStaleWrite = resolve; });
    const staleBody = (async function* () { beginStaleWrite(); await staleWriteGate; yield Buffer.alloc(32); })();
    const staleWrite = writeBlobOutput({ body: staleBody, headers: new Headers() },
      await resolveBlobOutputTarget(stalePath, "retry.bin", [root]), { maxBytes: 16, overwrite: false, fileRoots: [root] });
    const staleWriteFailed = assert.rejects(staleWrite, /configured limit of 16 bytes/);
    await staleWriting;
    const realLstat = fsPromises.lstat;
    fsPromises.lstat = async (name, options) => {
      const result = await realLstat(name, options);
      // Pause only the resolver's first observation, leaving cleanup's bigint lstat alone.
      if (name === stalePath && !options) {
        finishStaleWrite();
        await staleWriteFailed;
      }
      return result;
    };
    syncBuiltinESMExports();
    try {
      const retried = parseToolResult(await getBlob({ workspaceId: "workspace-1", key: "notes.txt", outputPath: stalePath }));
      assert.equal(retried.path, stalePath);
      assert.equal(await readFile(stalePath, "utf8"), "hello");
    } finally {
      fsPromises.lstat = realLstat;
      syncBuiltinESMExports();
      finishStaleWrite();
      await staleWriteFailed;
    }

    // Without outputPath the blob is still returned inline.
    const inline = await getBlob({ workspaceId: "workspace-1", key: "card.png" });
    assert.deepEqual(inline.content[1], { type: "image", data: png.toString("base64"), mimeType: "image/png" });
    assert.equal("path" in parseToolResult(inline), false);
  } finally {
    await affine.close();
    await rm(sandbox, { recursive: true, force: true });
  }
}

function testRedirectPolicy() {
  const https = new URL("https://affine.example");
  for (const target of ["http://storage.example/file", "file:///etc/passwd", "ftp://storage.example/file", "https://user:password@storage.example/file"]) {
    assert.throws(() => validateBlobRedirect(new URL(target), https));
  }
  validateBlobRedirect(new URL("https://storage.example/file?signature=opaque"), https);
  validateBlobRedirect(new URL("http://127.0.0.1:5000/file"), new URL("http://localhost:3000"));
  assert.throws(() => validateBlobRedirect(new URL("http://other.example/file"), new URL("http://affine.example")));
}

async function testFilePathContract() {
  const uploadServer = await startUploadServer();
  const sandbox = await realpath(await mkdtemp(path.join(tmpdir(), "affine-mcp-blob-")));
  try {
    const root = path.join(sandbox, "allowed");
    const outside = path.join(sandbox, "outside");
    await mkdir(path.join(root, "sub"), { recursive: true });
    await mkdir(outside);
    const imageBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff]);
    await writeFile(path.join(root, "sub", "frame.png"), imageBytes);
    await writeFile(path.join(root, "big.bin"), Buffer.alloc(17));
    await writeFile(path.join(root, "..dotted.txt"), "dotted");
    await writeFile(path.join(root, "empty.txt"), "");
    await writeFile(path.join(outside, "secret.txt"), "secret");
    await symlink(path.join(outside, "secret.txt"), path.join(root, "escape.txt"));
    await symlink(path.join(root, "sub", "frame.png"), path.join(root, "alias.png"));

    await testFileRootConfiguration(root);
    assert.throws(() => loadBlobUploadConfig({ AFFINE_BLOB_UPLOAD_FILE_ROOTS: path.join(root, "empty.txt") }), /must be a directory/);

    const gql = {
      endpoint: uploadServer.baseUrl,
      async getConnectionAuth() {
        return { endpoint: this.endpoint, headers: { Cookie: "session=test-cookie" } };
      },
    };
    const register = (fileRoots) => {
      const registry = new ToolRegistry();
      registerBlobTools(registry, gql, {
        maxDecodedBytes: 16,
        timeoutMs: 1_000,
        maxResponseBytes: 128,
        fileRoots,
      });
      return registry.tools.get("upload_blob");
    };
    const uploadBlob = register([root]);

    const uploaded = parseToolResult(await uploadBlob({
      workspaceId: "workspace-1",
      filePath: path.join(root, "sub", "frame.png"),
    }));
    assert.equal(uploaded.key, "blob-key");
    assert.equal(uploaded.source, "file");
    assert.equal(uploaded.filename, "frame.png");
    assert.equal(uploaded.contentType, "image/png");
    assert.equal(uploaded.size, imageBytes.length);
    assert.equal("encoding" in uploaded, false, "file uploads do not report a content encoding");
    const request = uploadServer.requests.at(-1);
    assert.equal(request.headers.cookie, "session=test-cookie");
    assert.equal(Number(request.headers["content-length"]), request.body.length, "file upload must be length-delimited");
    assert.equal(request.headers["transfer-encoding"], undefined);
    assert.ok(request.body.includes(imageBytes), "multipart body carries the exact file bytes");
    assert.match(request.body.toString("latin1"), /filename="frame\.png"\r\nContent-Type: image\/png/);

    gql.endpoint += "/content-addressed";
    const beforeAddressedFile = uploadServer.requests.length;
    const addressed = parseToolResult(await uploadBlob({
      workspaceId: "workspace-1",
      filePath: path.join(root, "sub", "frame.png"),
    }));
    assert.equal(addressed.key, createHash("sha256").update(imageBytes).digest("base64url"));
    assert.equal(addressed.filename, "frame.png");
    assert.equal(addressed.contentType, "image/png");
    const addressedRequests = uploadServer.requests.slice(beforeAddressedFile);
    assert.equal(addressedRequests.length, 2);
    for (const request of addressedRequests) {
      assert.ok(request.body.includes(imageBytes));
      assert.equal(Number(request.headers["content-length"]), request.body.length);
    }
    gql.endpoint = uploadServer.baseUrl;

    const overridden = parseToolResult(await uploadBlob({
      workspaceId: "workspace-1",
      filePath: path.join(root, "alias.png"),
      filename: "storyboard.png",
      contentType: "image/x-custom",
    }));
    assert.equal(overridden.filename, "storyboard.png", "explicit filename wins over the basename");
    assert.equal(overridden.contentType, "image/x-custom");
    const dotted = parseToolResult(await uploadBlob({
      workspaceId: "workspace-1",
      filePath: path.join(root, "..dotted.txt"),
    }));
    assert.equal(dotted.filename, "..dotted.txt", "names starting with '..' stay inside the root");
    assert.equal(dotted.contentType, "text/plain");
    const empty = parseToolResult(await uploadBlob({
      workspaceId: "workspace-1",
      filePath: path.join(root, "empty.txt"),
    }));
    assert.equal(empty.size, 0);
    const emptyRequest = uploadServer.requests.at(-1);
    assert.equal(Number(emptyRequest.headers["content-length"]), emptyRequest.body.length, "empty file upload stays length-delimited");
    assert.equal(parseToolResult(await uploadBlob({
      workspaceId: "workspace-1",
      content: "inline",
    })).source, "content");

    const requestsBeforeRejections = uploadServer.requests.length;
    const rejected = async (args, error, label, upload = uploadBlob) => {
      const payload = expectToolFailure(await upload({ workspaceId: "workspace-1", ...args }), {
        code: "blob_upload_failed",
        retryable: false,
        status: "failed",
        error,
      }, label);
      assert.equal(payload.kind, "blob.upload");
      return payload;
    };

    const disabled = await rejected(
      { filePath: path.join(root, "sub", "frame.png") },
      /filePath uploads are disabled.*AFFINE_BLOB_UPLOAD_FILE_ROOTS on the MCP server/,
      "file roots unset",
      register([]),
    );
    assert.equal(disabled.filePath, path.join(root, "sub", "frame.png"));
    assert.equal("encoding" in disabled, false);
    await rejected({ filePath: "sub/frame.png" }, /must be an absolute path/, "relative path");
    await rejected({ filePath: path.join(outside, "secret.txt") }, /not an accessible file inside AFFINE_BLOB_UPLOAD_FILE_ROOTS/, "outside root");
    await rejected({ filePath: path.join(root, "..", "outside", "secret.txt") }, /not an accessible file inside AFFINE_BLOB_UPLOAD_FILE_ROOTS/, "dot-dot escape");
    await rejected({ filePath: path.join(root, "escape.txt") }, /not an accessible file inside AFFINE_BLOB_UPLOAD_FILE_ROOTS/, "symlink escape");
    await rejected({ filePath: root }, /not an accessible file inside AFFINE_BLOB_UPLOAD_FILE_ROOTS/, "root itself");
    await rejected({ filePath: path.join(root, "sub") }, /must point to a regular file/, "directory");
    if (process.platform !== "win32") {
      execFileSync("mkfifo", [path.join(root, "pipe")]);
      await rejected({ filePath: path.join(root, "pipe") }, /must point to a regular file/, "fifo");
    }
    const missing = await rejected(
      { filePath: path.join(root, "missing.png") },
      /not an accessible file inside AFFINE_BLOB_UPLOAD_FILE_ROOTS/,
      "missing file",
    );
    assert.equal(missing.error.includes("missing.png"), false, "errors must not echo the supplied path");
    await rejected({ filePath: path.join(root, "big.bin") }, /configured limit is 16 bytes/, "oversized file");
    await rejected(
      { filePath: path.join(root, "sub", "frame.png"), content: "x" },
      /exactly one of content or filePath/,
      "both sources",
    );
    await rejected({}, /exactly one of content or filePath/, "no source");
    assert.equal(uploadServer.requests.length, requestsBeforeRejections, "rejected uploads must not reach AFFiNE");

    // A bounded stream never includes bytes appended after the descriptor check.
    const changingPath = path.join(root, "changing.txt");
    await writeFile(changingPath, "original");
    const growingFile = await openUploadFile(changingPath, [root], 16);
    try {
      await appendFile(changingPath, "extra beyond limit");
      const chunks = [];
      for await (const chunk of createUploadFileStream(growingFile)) chunks.push(chunk);
      assert.equal(Buffer.concat(chunks).toString(), "original");
    } finally { await growingFile.handle.close(); }

    await writeFile(changingPath, "original");
    const shrinkingFile = await openUploadFile(changingPath, [root], 16);
    try {
      await truncate(changingPath, 2);
      await assert.rejects(async () => {
        for await (const _chunk of createUploadFileStream(shrinkingFile)) { /* consume */ }
      }, /truncated/);
    } finally { await shrinkingFile.handle.close(); }

    // Track descriptors so pre-request failures and stalled authentication cannot leak them.
    const originalOpen = fsPromises.open;
    const handles = [];
    fsPromises.open = async (...args) => {
      const handle = await originalOpen(...args);
      handles.push(handle);
      return handle;
    };
    syncBuiltinESMExports();
    try {
      await rejected({ filePath: path.join(root, "empty.txt"), filename: "bad\nname" }, /line breaks/, "invalid file metadata");
      assert.equal(handles.at(-1).fd, -1, "metadata failure closes the file");
      const pendingRegistry = new ToolRegistry();
      registerBlobTools(pendingRegistry, { getConnectionAuth: () => new Promise(() => {}) }, {
        maxDecodedBytes: 16, timeoutMs: 30, maxResponseBytes: 128, fileRoots: [root],
      });
      const timeoutResult = await pendingRegistry.tools.get("upload_blob")({ workspaceId: "workspace-1", filePath: path.join(root, "empty.txt") });
      assert.equal(parseToolResult(timeoutResult).code, "blob_upload_timeout");
      assert.equal(handles.at(-1).fd, -1, "authentication timeout closes the file");

      // Change the file after opening, before multipart creation, through the auth seam.
      await writeFile(changingPath, "original");
      const shrinkingRegistry = new ToolRegistry();
      registerBlobTools(shrinkingRegistry, { getConnectionAuth: async () => {
        await truncate(changingPath, 2);
        return { endpoint: uploadServer.baseUrl, headers: {} };
      } }, { maxDecodedBytes: 16, timeoutMs: 1_000, maxResponseBytes: 128, fileRoots: [root] });
      const shortUpload = await shrinkingRegistry.tools.get("upload_blob")({ workspaceId: "workspace-1", filePath: changingPath });
      assert.equal(shortUpload.isError, true);
      assert.equal(parseToolResult(shortUpload).code, "blob_upload_failed", "truncation fails promptly instead of waiting for timeout");
      assert.equal(handles.at(-1).fd, -1, "stream failure closes the file");
    } finally {
      fsPromises.open = originalOpen;
      syncBuiltinESMExports();
    }

    // Deterministically replace a parent after the first realpath. Exercise Linux
    // descriptor verification and the non-procfs algorithm (not a native macOS test).
    if (process.platform === "linux") {
      await writeFile(path.join(outside, "frame.png"), "outside-secret");
      const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
      const originalRealpath = fsPromises.realpath;
      for (const platform of ["linux", "darwin"]) {
        let swapped = false;
        Object.defineProperty(process, "platform", { ...platformDescriptor, value: platform });
        fsPromises.realpath = async (...args) => {
          const resolved = await originalRealpath(...args);
          if (!swapped && args[0] === path.join(root, "sub", "frame.png")) {
            swapped = true;
            await rename(path.join(root, "sub"), path.join(root, "held"));
            await symlink(outside, path.join(root, "sub"));
          }
          return resolved;
        };
        syncBuiltinESMExports();
        try {
          await assert.rejects(() => openUploadFile(path.join(root, "sub", "frame.png"), [root], 16), /not an accessible file/);
        } finally {
          fsPromises.realpath = originalRealpath;
          syncBuiltinESMExports();
          Object.defineProperty(process, "platform", platformDescriptor);
          if (swapped) {
            await rm(path.join(root, "sub"));
            await rename(path.join(root, "held"), path.join(root, "sub"));
          }
        }
      }
    }
  } finally {
    await uploadServer.close();
    await rm(sandbox, { recursive: true, force: true });
  }
}

testRedirectPolicy();
testContentDecoding();
testConfiguration();
await testToolContract();
await testGetBlobContract();
await testBlobCancellation();
await testGetBlobOutputPathContract();
await testFilePathContract();
console.log("Blob upload contract tests passed");
