import "./require-destructive-test-safety.mjs";
import assert from "node:assert/strict";
import { execFile, fork } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as Y from "yjs";
import { z } from "zod/v3";
import { createOperationRegistry } from "../src/operations.ts";
import { coordinateTool } from "../src/toolCoordination.ts";
import { toolOutputSchemaFor } from "../src/toolOutputSchemas.ts";
import { activeDocumentMutation } from "../src/util/documentMutation.ts";
import { documentRevision } from "../src/util/documentRevision.ts";
import { text, toolError } from "../src/util/mcp.ts";
import { WriteCoordinator } from "../src/util/writeCoordinator.ts";

const fixtureScope = "server-and-actor-a";
const fixtureTool = "create_doc_from_markdown";
const filename = fileURLToPath(import.meta.url);
const registry = (directory, scope = fixtureScope, fingerprintContext = []) =>
  createOperationRegistry({ directory, scope, fingerprintContext });
const wrap = (operations, handler) => operations.wrap(fixtureTool, {}, handler).handler;
const secret = "fixture value excluded from durable state";

if (process.argv[2] === "--child") {
  const [directory, operationId, behavior] = process.argv.slice(3);
  const run = wrap(registry(directory), async () => {
    if (behavior === "crash") {
      process.send("started");
      await delay(15_000);
    }
    await delay(100);
    return text({ ok: true, docId: "from-child" });
  });
  const result = await run({ operationId }, {});
  process.stdout.write(JSON.stringify(result.structuredContent));
} else if (process.getuid) {
  const directory = await mkdtemp(path.join(tmpdir(), "affine-operation-test-"));
  const rejected = code => error => error.code === code;
  try {
    const operations = registry(directory);
    const missingDirectory = path.join(directory, "never-created");
    assert.equal((await registry(missingDirectory).status("unsubmitted")).state, "unknown");
    let calls = 0;
    const wrapped = operations.wrap(fixtureTool, {}, async inputs => {
      calls += 1;
      assert.ok(!Object.hasOwn(inputs, "operationId"));
      return text({
        ok: true, docId: "doc-result", revision: "a".repeat(64), title: secret,
        blockIds: ["block-a", "block-b"], warning: secret,
      });
    });
    assert.ok(wrapped.inputSchema.operationId, "selected writes advertise the optional ID");
    assert.equal(operations.wrap("read_doc", {}, () => {}).inputSchema.operationId, undefined);
    await wrapped.handler({ markdown: secret }, {});
    assert.equal(calls, 1);
    assert.deepEqual(await readdir(directory), []);

    const inputs = { operationId: "create-one", markdown: secret, nested: { a: 1, b: [2, 3] } };
    const one = await wrapped.handler(inputs, {});
    assert.equal(calls, 2);
    assert.equal(one.structuredContent.title, secret, "the original receipt remains unchanged");
    assert.deepEqual(one.structuredContent.operation.receipt, {
      docId: "doc-result", blockIds: ["block-a", "block-b"], revision: "a".repeat(64),
    });
    assert.equal(one.structuredContent.operation.state, "applied");
    const [record] = await readdir(directory);
    assert.equal((await stat(path.join(directory, record))).mode & 0o777, 0o600);
    const raw = await readFile(path.join(directory, record), "utf8");
    for (const unretained of [secret, inputs.operationId, fixtureScope, "markdown", "title", "warning"]) {
      if (unretained === "markdown") {
        assert.ok(!raw.includes('"markdown"'));
      } else {
        assert.ok(!raw.includes(unretained));
      }
    }
    const reopened = registry(directory);
    const repeat = wrap(reopened, () => assert.fail("duplicate applied operation ran its handler"));
    const replayed = await repeat({ nested: { b: [2, 3], a: 1 }, markdown: secret, operationId: "create-one" }, {});
    assert.equal(replayed.structuredContent.code, "operation_already_applied");
    assert.equal(replayed.structuredContent.operation.receipt.docId, "doc-result");
    await assert.rejects(repeat({ ...inputs, markdown: "another body" }, {}), rejected("operation_id_conflict"));
    await assert.rejects(reopened.wrap("append_markdown", {}, () => assert.fail()).handler(inputs, {}),
      rejected("operation_id_conflict"));
    await assert.rejects(wrap(registry(directory, fixtureScope, ["different-default-workspace"]), () => assert.fail())(inputs, {}),
      rejected("operation_id_conflict"));
    await assert.rejects(repeat({ ...inputs, operationId: "../outside" }, {}));
    await assert.rejects(repeat({ operationId: "large", markdown: "x".repeat(4 * 1024 * 1024) }, {}),
      rejected("invalid_arguments"));
    await assert.rejects(repeat({ operationId: "nonfinite", value: Infinity }, {}), rejected("invalid_arguments"));
    assert.equal((await reopened.status(inputs.operationId)).state, "applied");
    assert.equal((await registry(directory, "different-actor").status(inputs.operationId)).state, "unknown");
    assert.equal((await registry(directory, (_extra) => "different-upstream-and-actor").status(inputs.operationId)).state, "unknown");
    const actorB = await wrap(registry(directory, () => "actor-b"), () => text({ ok: true, docId: "actor-b-result" }))(inputs, {});
    assert.equal(actorB.structuredContent.operation.receipt.docId, "actor-b-result");
    assert.equal((await reopened.status(inputs.operationId)).receipt.docId, "doc-result");
    await assert.rejects(registry(directory, () => undefined).status(inputs.operationId), rejected("operation_scope_unavailable"));

    // An exception or partial acknowledgement leaves a durable reconciliation state.
    const uncertain = await wrap(operations, () => { throw new Error(secret); })({ operationId: "throws" }, {});
    assert.equal(uncertain.structuredContent.operation.state, "uncertain");
    assert.equal((await reopened.status("throws")).state, "uncertain");
    const retried = await repeat({ operationId: "throws" }, {});
    assert.equal(retried.structuredContent.code, "operation_outcome_uncertain");
    const partial = await wrap(operations, () => text({
      status: "partial", docId: "partial-doc-id", failedStage: secret,
    }))({ operationId: "partial" }, {});
    assert.equal(partial.structuredContent.operation.state, "uncertain");
    assert.equal((await reopened.status("partial")).receipt.docId, "partial-doc-id");
    const verified = await wrap(operations, () => text({ ok: true, verified: false }))({ operationId: "unverified" }, {});
    assert.equal(verified.structuredContent.operation.state, "uncertain");
    const unconfirmed = await wrap(operations, () => text({ status: "unconfirmed" }))({ operationId: "unconfirmed" }, {});
    assert.equal(unconfirmed.structuredContent.operation.state, "uncertain");
    const untrustedFailure = await wrap(operations, () => text({
      ok: false, code: "STALE_DOCUMENT_REVISION", error: "A backend returned a stale revision.",
    }))({ operationId: "unverified-error-code" }, {});
    assert.equal(untrustedFailure.structuredContent.operation.state, "uncertain");
    for (const [operationId, payload] of [
      ["empty-result", {}],
      ["text-only-result", "done"],
      ["returned-preview", { ok: true, dryRun: true }],
    ]) {
      const receipt = await wrap(operations, () => text(payload))({ operationId }, {});
      assert.equal(receipt.structuredContent.operation.state, "uncertain");
      assert.equal((await reopened.status(operationId)).state, "uncertain");
    }
    const retryableError = await wrap(operations, () => toolError("The write timed out.", {
      retryable: true,
    }))({ operationId: "uncertain-with-retry-hint" }, {});
    assert.equal(retryableError.structuredContent.operation.state, "uncertain");
    assert.equal(retryableError.structuredContent.retryable, false);
    const preview = operations.wrap("upsert_database_rows", { dryRun: z.boolean().optional() }, () => assert.fail());
    const previewId = "reject-preview";
    await assert.rejects(preview.handler({ operationId: previewId }, {}), rejected("invalid_arguments"));
    await assert.rejects(preview.handler({ operationId: previewId, dryRun: true }, {}), rejected("invalid_arguments"));
    await assert.rejects(operations.wrap("mermaid_to_canvas", {}, () => assert.fail()).handler({
      operationId: previewId, mode: "preview",
    }, {}), rejected("invalid_arguments"));
    assert.equal((await operations.status(previewId)).state, "unknown");
    await assert.rejects(registry("").status(previewId), rejected("operation_store_disabled"));
    assert.ok(!(await Promise.all((await readdir(directory)).map(file => readFile(path.join(directory, file), "utf8")))).join("").includes(secret));

    // Invalid apply requests never reserve an ID. A corrected request can
    // reuse that ID, and the reservation already exists on handler dispatch.
    const revisionDoc = new Y.Doc();
    const expectedRevision = documentRevision(revisionDoc);
    const snapshot = Buffer.from(Y.encodeStateAsUpdate(revisionDoc)).toString("base64");
    revisionDoc.destroy();
    for (const [tool, apply] of [
      ["upsert_database_rows", { dryRun: false }],
      ["import_database_csv", { dryRun: false }],
      ["mermaid_to_canvas", { mode: "apply" }],
      ["auto_layout_canvas", { mode: "apply" }],
    ]) {
      const operationId = `revision-required-${tool}`;
      const docId = `doc-${tool}`;
      const workspaceId = "test-workspace";
      let dispatched = 0;
      const inputSchema = "dryRun" in apply
        ? { docId: z.string(), dryRun: z.boolean().optional() }
        : { docId: z.string(), mode: z.enum(["preview", "apply"]).default("preview") };
      const coordinated = coordinateTool(tool, inputSchema, async () => {
        dispatched += 1;
        assert.equal((await reopened.status(operationId)).state, "in_progress");
        activeDocumentMutation(workspaceId)?.observeSnapshot(snapshot);
        return text({ ok: true, docId });
      }, { endpoint: "https://affine.example/graphql", workspaceId });
      const tracked = operations.wrap(tool, coordinated.inputSchema, coordinated.handler);
      const { structuredContent: rejectedApply } = await tracked.handler({ ...apply, docId, operationId }, {});
      assert.equal(rejectedApply.code, "invalid_arguments");
      assert.equal(rejectedApply.operation, undefined);
      assert.match(rejectedApply.error, /expectedRevision/);
      assert.equal((await reopened.status(operationId)).state, "unknown");
      assert.equal(dispatched, 0);
      const { structuredContent: corrected } = await tracked.handler({ ...apply, docId, operationId, expectedRevision }, {});
      assert.equal(corrected.operation.state, "applied");
      assert.equal(corrected.operation.receipt.docId, docId);
      assert.equal(dispatched, 1);
    }

    const context = { endpoint: "https://affine.example/graphql", workspaceId: "test-workspace" };
    const stale = coordinateTool("append_markdown", { docId: z.string() }, async () => {
      activeDocumentMutation(context.workspaceId).observeSnapshot(snapshot);
      assert.fail("An outdated revision reached dispatch.");
    }, context);
    const staleOperation = "stale-before-dispatch";
    const staleArgs = { operationId: staleOperation, docId: "stale-doc", expectedRevision: "f".repeat(64) };
    const staleTracked = operations.wrap("append_markdown", stale.inputSchema, stale.handler);
    const staleResult = await staleTracked.handler(staleArgs, {});
    assert.equal(staleResult.structuredContent.code, "STALE_DOCUMENT_REVISION");
    assert.equal(staleResult.structuredContent.operation.state, "not_applied");
    assert.equal((await reopened.status(staleOperation)).state, "not_applied");
    const staleRetry = await staleTracked.handler(staleArgs, {});
    assert.equal(staleRetry.structuredContent.code, "operation_not_applied");

    const cancelled = coordinateTool(fixtureTool, {}, () => assert.fail("A cancelled write reached dispatch."), context);
    const cancelledOperation = "queue-cancelled-before-dispatch";
    const cancelledTracked = operations.wrap(fixtureTool, cancelled.inputSchema, cancelled.handler);
    const cancelledResult = await cancelledTracked.handler({ operationId: cancelledOperation }, {
      signal: AbortSignal.abort(),
    });
    assert.equal(cancelledResult.structuredContent.code, "WRITE_QUEUE_ABORTED");
    assert.equal((await reopened.status(cancelledOperation)).state, "not_applied");

    const cancellation = new AbortController();
    const cancelledDuringScope = registry(directory, async () => {
      await Promise.resolve();
      cancellation.abort();
      return fixtureScope;
    });
    const beforeDispatch = await wrap(cancelledDuringScope, () => assert.fail("The cancelled handler was called."))({
      operationId: "cancelled-during-scope-lookup",
    }, { signal: cancellation.signal });
    assert.equal(beforeDispatch.structuredContent.code, "WRITE_QUEUE_ABORTED");
    assert.equal((await reopened.status("cancelled-during-scope-lookup")).state, "not_applied");

    const coordinator = new WriteCoordinator();
    let releaseQueue;
    const held = coordinator.run("pending-write", () => new Promise(resolve => { releaseQueue = resolve; }));
    const queuedCancellation = new AbortController();
    queuedCancellation.signal.addEventListener("abort", event => event.stopImmediatePropagation());
    const queued = coordinator.run("pending-write", () => assert.fail("The aborted queued write was dispatched."),
      queuedCancellation.signal);
    const rejectedQueue = assert.rejects(queued, rejected("WRITE_QUEUE_ABORTED"));
    queuedCancellation.abort();
    releaseQueue();
    await Promise.all([held, rejectedQueue]);

    const originalProtocol = process.env.AFFINE_WS_PROTOCOL_VERSION;
    const originalProtocol2Writes = process.env.AFFINE_WS_PROTOCOL_2_WRITES;
    process.env.AFFINE_WS_PROTOCOL_VERSION = "2";
    delete process.env.AFFINE_WS_PROTOCOL_2_WRITES;
    try {
      await assert.rejects(cancelled.handler({}, {}), rejected("sync_protocol_unsupported"));
      const operationId = "read-only-protocol";
      const blockedByProtocol = await cancelledTracked.handler({ operationId }, {});
      assert.equal(blockedByProtocol.structuredContent.code, "sync_protocol_unsupported");
      assert.equal((await reopened.status(operationId)).state, "not_applied");
    } finally {
      if (originalProtocol === undefined) delete process.env.AFFINE_WS_PROTOCOL_VERSION;
      else process.env.AFFINE_WS_PROTOCOL_VERSION = originalProtocol;
      if (originalProtocol2Writes === undefined) delete process.env.AFFINE_WS_PROTOCOL_2_WRITES;
      else process.env.AFFINE_WS_PROTOCOL_2_WRITES = originalProtocol2Writes;
    }

    // The server and SDK client must both accept the actual tracked minimal
    // receipt. The same schema keeps rejecting undeclared minimal fields.
    const server = new McpServer({ name: "operation-schema-test", version: "1.0.0" });
    for (const [tool, id] of [["append_block", { blockId: "one" }], ["append_markdown", { blockIds: ["one"] }]]) {
      const schema = toolOutputSchemaFor(tool);
      const tracked = operations.wrap(tool, {}, () => text({ ok: true, ...id, revision: expectedRevision }), payload => {
        assert.equal(payload.operation.state, "applied", "the validator sees the combined confirmation");
        return schema.safeParse(payload).success;
      });
      server.registerTool(tool, {
        inputSchema: tracked.inputSchema, outputSchema: schema,
      }, tracked.handler);
    }
    const malformedSchema = toolOutputSchemaFor("append_block");
    const malformed = operations.wrap("append_block", {}, () => text({ ok: true, revision: expectedRevision }),
      payload => malformedSchema.safeParse(payload).success);
    const failedConfirmation = await malformed.handler({ operationId: "malformed-success-receipt" }, {});
    assert.equal(failedConfirmation.structuredContent.code, "operation_outcome_uncertain");
    assert.equal(failedConfirmation.structuredContent.operation.state, "uncertain");
    assert.equal(malformedSchema.safeParse(failedConfirmation.structuredContent).success, true);
    assert.equal((await reopened.status("malformed-success-receipt")).state, "uncertain");
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "operation-test-client", version: "1.0.0" });
    await Promise.all([client.connect(clientSide), server.connect(serverSide)]);
    try {
      for (const tool of ["append_block", "append_markdown"]) {
        const operationId = `minimal-${tool}`;
        const result = await client.callTool({ name: tool, arguments: { operationId } });
        assert.notEqual(result.isError, true);
        assert.equal(result.structuredContent.operation.state, "applied");
        assert.equal(result.structuredContent.operation.operationId, operationId);
        assert.equal(toolOutputSchemaFor(tool).safeParse({ ...result.structuredContent, unwanted: "text" }).success, false);
      }
    } finally {
      await Promise.all([client.close(), server.close()]);
    }

    // A running operation is visible to the owning process and cannot be repeated.
    let started;
    const entered = new Promise(resolve => { started = resolve; });
    let finish;
    const complete = new Promise(resolve => { finish = resolve; });
    const slow = wrap(operations, async () => {
      started();
      await complete;
      return text({ ok: true, docId: "slow-doc" });
    });
    const pending = slow({ operationId: "same-process" }, {});
    await entered;
    try {
      assert.equal((await reopened.status("same-process")).state, "in_progress");
      const pendingDupe = await repeat({ operationId: "same-process" }, {});
      assert.equal(pendingDupe.structuredContent.code, "operation_in_progress");
    } finally {
      finish();
      await pending;
    }

    // Race two fresh processes for one ID. Only one reaches the write callback.
    const runChild = promisify(execFile);
    const args = ["--import", "tsx", filename, "--child", directory, "cross-process", "normal"];
    const outcomes = await Promise.all([1, 2].map(async () => {
      const result = await runChild(process.execPath, args, { timeout: 10_000 });
      return JSON.parse(result.stdout);
    }));
    assert.equal(outcomes.filter(result => result.docId === "from-child").length, 1);
    const duplicate = outcomes.find(result => result.code);
    assert.ok(["operation_already_applied", "operation_outcome_uncertain"].includes(duplicate?.code));
    assert.equal((await reopened.status("cross-process")).receipt.docId, "from-child");

    // Interrupt a process after its durable reservation. Even a new process
    // cannot replay an operation whose upstream outcome is unknown.
    const child = fork(filename, ["--child", directory, "interrupted", "crash"], {
      execArgv: ["--import", "tsx"],
      stdio: ["ignore", "ignore", "inherit", "ipc"],
    });
    const exited = once(child, "exit", { signal: AbortSignal.timeout(10_000) });
    try {
      assert.equal((await once(child, "message", { signal: AbortSignal.timeout(10_000) }))[0], "started");
    } finally {
      child.kill("SIGKILL");
      await exited;
    }
    const interrupted = await reopened.status("interrupted");
    assert.equal(interrupted.state, "uncertain");
    assert.equal(interrupted.finishedAt, undefined);
    const blocked = await repeat({ operationId: "interrupted" }, {});
    assert.equal(blocked.structuredContent.code, "operation_outcome_uncertain");

    // Losing one receipt in a restored/partially copied store cannot forget
    // other existing IDs that occupy later slots in the same bucket.
    const gaps = path.join(directory, "gapped-store");
    const gapRegistry = registry(gaps);
    const bucket = operationId => createHash("sha256").update(
      JSON.stringify(["affine-mcp-operation", fixtureScope, operationId]),
    ).digest("hex").slice(0, 2);
    const idsByBucket = new Map();
    for (let index = 0; index < 257; index += 1) {
      const id = `bucket-fixture-${index}`;
      const key = bucket(id);
      if (idsByBucket.has(key)) {
        const earlier = idsByBucket.get(key);
        const runGap = wrap(gapRegistry, () => text({ ok: true, docId: "fixture-gap-doc" }));
        await runGap({ operationId: earlier }, {});
        const [earlierFile] = await readdir(gaps);
        await runGap({ operationId: id }, {});
        await rm(path.join(gaps, earlierFile));
        assert.equal((await gapRegistry.status(id)).state, "applied");
        const stillBlocked = await wrap(gapRegistry, () => assert.fail("A later record was overlooked."))({
          operationId: id,
        }, {});
        assert.equal(stillBlocked.structuredContent.code, "operation_already_applied");
        break;
      }
      idsByBucket.set(key, id);
    }

    const insecure = path.join(directory, "insecure");
    await mkdir(insecure, { mode: 0o755 });
    await assert.rejects(wrap(registry(insecure), () => assert.fail())({ operationId: "no-write" }, {}),
      rejected("operation_store_unavailable"));
    const symlinkPath = path.join(directory, "redirect");
    await symlink(directory, symlinkPath, "dir");
    await assert.rejects(registry(symlinkPath).status(inputs.operationId), rejected("operation_store_unavailable"));
    await chmod(path.join(directory, record), 0o644);
    await assert.rejects(reopened.status(inputs.operationId), rejected("operation_store_unavailable"));
    console.log("Persistent operation IDs, recovery, actor isolation, and file permissions passed");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
