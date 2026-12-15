#!/usr/bin/env node
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

import { validateBaseUrl } from '../dist/config.js';
import { parseBooleanFlag } from '../dist/networkSecurity.js';
import { destructiveTestTarget, testResourceName, testTempPath } from './require-destructive-test-safety.mjs';
import { acquireCredentials } from './acquire-credentials.mjs';

const allowInsecureHttp = parseBooleanFlag('AFFINE_ALLOW_INSECURE_HTTP', process.env.AFFINE_ALLOW_INSECURE_HTTP);
const baseUrl = validateBaseUrl(destructiveTestTarget.target, {
  allowInsecureHttp,
  insecureHttpOptInName: 'AFFINE_ALLOW_INSECURE_HTTP',
  label: 'AFFINE_BASE_URL',
});
const email = process.env.AFFINE_ADMIN_EMAIL || process.env.AFFINE_EMAIL || 'test@affine.local';
const password = process.env.AFFINE_ADMIN_PASSWORD || process.env.AFFINE_PASSWORD;
assert.ok(password, 'Set AFFINE_ADMIN_PASSWORD for the isolated AFFiNE automation fixture');

const projectRoot = fileURLToPath(new URL('../', import.meta.url));
const mcpServerPath = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const { cookie } = await acquireCredentials(baseUrl, email, password, { signal: AbortSignal.timeout(30_000) });
const operationDir = testTempPath('automation-live-operations');
const configDir = testTempPath('automation-live-config');
const timeout = Number(process.env.MCP_TOOL_TIMEOUT_MS || 60_000);

async function connect() {
  const client = new Client({ name: 'automation-authoring-live', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [mcpServerPath],
    cwd: projectRoot,
    env: {
      AFFINE_BASE_URL: baseUrl,
      ...(allowInsecureHttp ? { AFFINE_ALLOW_INSECURE_HTTP: 'true' } : {}),
      AFFINE_COOKIE: cookie,
      AFFINE_MCP_MODE: 'extended',
      AFFINE_OPERATION_DIR: operationDir,
      XDG_CONFIG_HOME: configDir,
    },
    stderr: 'pipe',
  });
  // Drain stderr without echoing user/session data as CI output.
  transport.stderr?.resume();
  try {
    await client.connect(transport, { timeout });
  } catch (error) {
    await transport.close();
    throw error;
  }
  return { client, transport };
}

let connection;
async function call(name, args, expectedCode) {
  const result = await connection.client.callTool({ name, arguments: args }, undefined, { timeout });
  const text = result.content?.find(entry => entry.type === 'text')?.text ?? '';
  let value = result.structuredContent;
  if (value === undefined) {
    try { value = JSON.parse(text); }
    catch { value = text; }
  }
  if (expectedCode !== undefined) {
    assert.equal(result.isError, true, name + ' must return a tool error');
    if (typeof expectedCode === 'string') assert.equal(value.code, expectedCode, name + ': ' + value.error);
    else assert.match(value.error ?? text, expectedCode, name + ' returned an unexpected error');
  } else {
    assert.notEqual(result.isError, true, name + ' failed: ' + text);
    assert.notEqual(value?.ok, false, name + ' did not confirm success: ' + text);
  }
  return value;
}

const readDoc = args => call('read_doc', { ...args, includeMarkdown: true });
const readRevision = async args => (await call('get_doc_revision', args)).revision;
const rowValues = async args => (await call('read_database_cells', args)).rows;

async function verifyPersistedOperations(workspaceId) {
  const request = {
    workspaceId,
    title: testResourceName('exactly-once-creation'),
    content: 'One authoring request can be checked after reconnecting.',
    operationId: randomUUID(),
  };
  const created = await call('create_doc', request);
  assert.ok(created.docId);
  assert.equal(created.operation.state, 'applied');

  await connection.transport.close();
  connection = await connect();

  const saved = await call('get_operation_status', { operationId: request.operationId });
  assert.equal(saved.state, 'applied');
  assert.equal(saved.tool, 'create_doc');
  assert.equal(saved.receipt.docId, created.docId);
  const replayed = await call('create_doc', request, 'operation_already_applied');
  assert.equal(replayed.operation.receipt.docId, created.docId);
  await call('create_doc', { ...request, content: 'Conflicting request' }, 'operation_id_conflict');
  // Inspect the committed workspace metadata directly. The GraphQL list can
  // still be indexing this page immediately after the socket acknowledgement.
  const documents = await call('search_docs', { workspaceId, query: request.title, matchMode: 'exact' });
  assert.equal(documents.totalCount, 1);
  assert.deepEqual(documents.results.map(page => page.docId), [created.docId],
    'Repeated requests must preserve the one native document');
  assert.match((await readDoc({ workspaceId, docId: created.docId })).markdown, /One authoring request/);
  console.log('PASS operation status survives reconnect and prevents repeated or conflicting writes');
}

async function verifyTextAuthoring(workspaceId) {
  const { docId } = await call('create_doc_from_markdown', {
    workspaceId,
    title: 'Text authoring automation fixture',
    markdown: [
      '## Plan', '', 'Original **plan**.', '',
      '| Status | Owner |', '| --- | --- |', '| Ready | Research |', '',
      '## Boundaries', '', 'Preserve this paragraph.', '',
    ].join('\n'),
  });
  assert.ok(docId);
  const ids = { workspaceId, docId };
  const initial = await readDoc(ids);
  const heading = initial.blocks.find(block => block.text === 'Plan');
  const editable = initial.blocks.find(block => block.text === 'Original plan.');
  const preserved = initial.blocks.find(block => block.text === 'Preserve this paragraph.');
  const table = initial.blocks.find(block => block.flavour === 'affine:table');
  for (const block of [heading, editable, preserved, table]) assert.ok(block?.id, 'Initial native fixture blocks must exist');

  const edits = [{ blockId: editable.id, markdown: 'Updated **plan**.' }];
  const preview = await call('preview_doc_changes', { ...ids, edits });
  assert.equal(preview.revision, initial.revision);
  assert.equal(preview.changedCount, 1);
  assert.equal(preview.changes[0].blockId, editable.id);
  assert.equal((await readDoc(ids)).markdown, initial.markdown, 'Preview must leave native content unchanged');

  const patched = await call('patch_doc_markdown', { ...ids, edits, expectedRevision: preview.revision });
  assert.equal(patched.verified, true);
  assert.equal(patched.changedCount, 1);
  assert.notEqual(patched.revision, initial.revision);
  const checks = patched.changes.map(({ blockId, hash }) => ({ blockId, hash }));
  const verification = await call('verify_doc_changes', { ...ids, revision: patched.revision, checks });
  assert.equal(verification.revisionMatches, true);
  assert.equal(verification.verified, true);
  assert.equal(verification.checks[0].matches, true);

  await call('patch_doc_markdown', {
    ...ids, expectedRevision: preview.revision,
    edits: [{ blockId: editable.id, markdown: 'A stale edit that must not persist.' }],
  }, 'STALE_DOCUMENT_REVISION');
  const afterStale = await readDoc(ids);
  assert.match(afterStale.markdown, /Updated \*\*plan\*\*/);
  assert.doesNotMatch(afterStale.markdown, /A stale edit/);

  const section = { headingBlockId: heading.id, markdown: 'Section *rewritten*.' };
  const sectionPreview = await call('preview_doc_changes', { ...ids, section });
  assert.equal(sectionPreview.revision, afterStale.revision);
  assert.equal(sectionPreview.changedCount, 1);
  const replaced = await call('replace_section', { ...ids, ...section, expectedRevision: sectionPreview.revision });
  assert.equal(replaced.verified, true);
  const after = await readDoc(ids);
  assert.match(after.markdown, /Section \*rewritten\*/);
  assert.deepEqual(after.blocks.map(block => block.id), initial.blocks.map(block => block.id),
    'Scoped edits must preserve native IDs and order');
  assert.deepEqual(after.blocks.find(block => block.id === table.id), table, 'The foreign table must remain intact');
  assert.deepEqual(after.blocks.find(block => block.id === preserved.id), preserved, 'The next section must remain intact');
  const superseded = await call('verify_doc_changes', { ...ids, revision: patched.revision, checks });
  assert.equal(superseded.revisionMatches, false);
  assert.equal(superseded.verified, false, 'An older receipt must not verify newer content');
  console.log('PASS scoped authoring previews, stale guard, revision verification, and native table preservation');
}

async function verifyDatabaseAutomation(workspaceId) {
  const { docId } = await call('create_doc', { workspaceId, title: 'Database automation fixture' });
  const ids = { workspaceId, docId };
  const { databaseBlockId } = await call('compose_database_from_intent', {
    ...ids, intent: 'table', title: 'Release tasks',
    columns: [{ name: 'External Key', type: 'rich-text' }, { name: 'Estimate', type: 'number' }],
    seedRows: [{ title: 'Original task', 'External Key': 'TASK-1', Estimate: 1 }],
  });
  const database = { ...ids, databaseBlockId };
  const original = await rowValues(database);
  assert.equal(original.length, 1);
  const keyColumn = 'External Key';
  const rows = [
    { title: 'Refined task', 'External Key': 'TASK-1', Estimate: 2 },
    { title: 'New task', 'External Key': 'TASK-2', Estimate: 5 },
  ];
  const plan = await call('upsert_database_rows', { ...database, keyColumn, rows });
  assert.equal(plan.dryRun, true);
  assert.deepEqual([plan.created, plan.updated, plan.unchanged], [1, 1, 0]);
  assert.equal(plan.revision, await readRevision(ids), 'The upsert preview must identify its source revision');
  assert.deepEqual(await rowValues(database), original, 'Database preview must not mutate rows');

  const applied = await call('upsert_database_rows', {
    ...database, keyColumn, rows, dryRun: false, expectedRevision: plan.revision,
  });
  assert.deepEqual([applied.created, applied.updated, applied.unchanged], [1, 1, 0]);
  const settled = await rowValues(database);
  await call('upsert_database_rows', {
    ...database, keyColumn, rows, dryRun: false, expectedRevision: plan.revision,
  }, 'STALE_DOCUMENT_REVISION');
  const repeatPlan = await call('upsert_database_rows', { ...database, keyColumn, rows });
  assert.deepEqual([repeatPlan.created, repeatPlan.updated, repeatPlan.unchanged], [0, 0, 2]);
  const repeated = await call('upsert_database_rows', {
    ...database, keyColumn, rows, dryRun: false, expectedRevision: repeatPlan.revision,
  });
  assert.deepEqual([repeated.created, repeated.updated, repeated.unchanged], [0, 0, 2]);
  assert.equal(repeated.revision, repeatPlan.revision, 'Unchanged rows must retain the revision');
  assert.deepEqual(await rowValues(database), settled);
  assert.equal(settled.find(row => row.title === 'Refined task').rowBlockId, original[0].rowBlockId,
    'An identity match must update the existing native row');

  await call('upsert_database_rows', {
    ...database, keyColumn, rows: [rows[0], rows[0]], dryRun: false, expectedRevision: repeated.revision,
  }, /duplicate|appears more than once/i);
  assert.deepEqual(await rowValues(database), settled, 'Ambiguous input must leave all native rows intact');

  const csv = '"Title","External Key","Estimate"\r\n"Follow-up, details","TASK-3","0"\r\n';
  const importPlan = await call('import_database_csv', { ...database, keyColumn, csv });
  assert.equal(importPlan.dryRun, true);
  assert.equal(importPlan.created, 1);
  assert.equal(importPlan.revision, repeated.revision);
  assert.deepEqual(await rowValues(database), settled, 'CSV preview must not mutate native rows');
  const imported = await call('import_database_csv', {
    ...database, keyColumn, csv, dryRun: false, expectedRevision: importPlan.revision,
  });
  assert.deepEqual([imported.created, imported.updated, imported.unchanged], [1, 0, 0]);
  const afterImport = await rowValues(database);
  const added = afterImport.find(row => row.title === 'Follow-up, details');
  assert.ok(added, 'CSV quoted values must produce a native row');
  assert.equal(added.cells.Estimate.value, 0, 'CSV numeric zero must survive conversion');
  const exported = await call('export_database_csv', database);
  assert.equal(exported.rowCount, 3);
  assert.match(exported.csv, /"Follow-up, details"/);
  assert.match(exported.csv, /TASK-3/);
  const first = await call('read_database_cells', { ...database, offset: 0, limit: 2 });
  assert.equal(first.totalCount, 3);
  assert.equal(first.nextOffset, 2);
  const last = await call('read_database_cells', {
    ...database, offset: first.nextOffset, limit: 2, pageRevision: first.pageRevision,
  });
  assert.equal(last.nextOffset, null);
  assert.deepEqual([...first.rows, ...last.rows], afterImport);
  const firstCsv = await call('export_database_csv', { ...database, offset: 0, limit: 2 });
  const lastCsv = await call('export_database_csv', {
    ...database, offset: firstCsv.nextOffset, limit: 2, pageRevision: firstCsv.pageRevision,
  });
  const header = firstCsv.csv.slice(0, firstCsv.csv.indexOf('\r\n') + 2);
  assert.ok(lastCsv.csv.startsWith(header));
  assert.equal(firstCsv.csv + lastCsv.csv.slice(header.length), exported.csv);
  assert.equal(lastCsv.nextOffset, null);
  const exportPlan = await call('import_database_csv', { ...database, keyColumn, csv: exported.csv, spreadsheetEscaped: true });
  assert.deepEqual([exportPlan.created, exportPlan.updated, exportPlan.unchanged], [0, 0, 3]);
  const roundTrip = await call('import_database_csv', {
    ...database, keyColumn, csv: exported.csv, spreadsheetEscaped: true, dryRun: false, expectedRevision: exportPlan.revision,
  });
  assert.deepEqual([roundTrip.created, roundTrip.updated, roundTrip.unchanged], [0, 0, 3]);
  assert.deepEqual(await rowValues(database), afterImport, 'CSV round trip must preserve native row identities and values');
  console.log('PASS database preview, upsert identity, duplicate guard, unchanged retries, and CSV round trip');
}

async function verifyCanvasAutomation(workspaceId) {
  const { docId } = await call('create_doc', { workspaceId, title: 'Canvas automation fixture' });
  const ids = { workspaceId, docId };
  const inspect = () => call('get_edgeless_canvas', ids);
  const source = 'flowchart LR\n  A["Intake"] -->|Review| B["Planning"]\n  B --> C["Delivery"]';
  const preview = await call('mermaid_to_canvas', { ...ids, source });
  assert.equal(preview.mode, 'preview');
  assert.equal(preview.nodes.length, 3);
  assert.equal(preview.edges.length, 2);
  assert.equal((await inspect()).surfaceElements.length, 0, 'The canvas preview must not create elements');

  const inserted = await call('mermaid_to_canvas', { ...ids, source, mode: 'apply', expectedRevision: preview.revision });
  const shapes = inserted.nodes.map(node => node.elementId);
  const connectors = inserted.edges.map(edge => edge.elementId);
  assert.equal(new Set([...shapes, ...connectors]).size, 5);
  assert.ok([...shapes, ...connectors].every(Boolean));
  const before = await inspect();
  assert.equal(before.surfaceElements.filter(item => shapes.includes(item.id) && item.type === 'shape').length, 3);
  assert.equal(before.surfaceElements.filter(item => connectors.includes(item.id) && item.type === 'connector').length, 2);
  const shapeText = before.surfaceElements.filter(item => shapes.includes(item.id)).map(item => item.text).sort();
  assert.deepEqual(shapeText, ['Delivery', 'Intake', 'Planning']);
  for (const edge of inserted.edges) {
    const item = before.surfaceElements.find(element => element.id === edge.elementId);
    assert.equal(item.source.id, inserted.nodes.find(node => node.id === edge.source).elementId);
    assert.equal(item.target.id, inserted.nodes.find(node => node.id === edge.target).elementId);
    if (edge.label) assert.equal(item.text, edge.label);
  }

  const layout = { ...ids, elementIds: shapes, fixedElementIds: [shapes[0]], direction: 'TB', origin: { x: 900, y: 600 } };
  const relayout = await call('auto_layout_canvas', layout);
  assert.equal(relayout.mode, 'preview');
  assert.deepEqual((await inspect()).surfaceElements, before.surfaceElements);
  assert.equal(relayout.nodes.find(node => node.elementId === shapes[0]).fixed, true);
  await call('auto_layout_canvas', { ...layout, mode: 'apply', expectedRevision: relayout.revision });
  const after = await inspect();
  const nativeAt = (canvas, id) => canvas.surfaceElements.find(item => item.id === id);
  assert.equal(nativeAt(after, shapes[0]).xywh, nativeAt(before, shapes[0]).xywh);
  assert.ok(shapes.slice(1).some(id => nativeAt(after, id).xywh !== nativeAt(before, id).xywh), 'At least one unfixed shape must move');
  for (const id of connectors) {
    assert.equal(nativeAt(after, id).source.id, nativeAt(before, id).source.id);
    assert.equal(nativeAt(after, id).target.id, nativeAt(before, id).target.id);
    assert.equal(nativeAt(after, id).text, nativeAt(before, id).text);
  }
  await call('auto_layout_canvas', { ...layout, mode: 'apply', expectedRevision: relayout.revision }, 'STALE_DOCUMENT_REVISION');
  console.log('PASS Mermaid preview, native shape/connector persistence, fixed-node layout, and stale guard');
}

async function verifySnapshotAutomation(workspaceId) {
  const { docId } = await call('create_doc', {
    workspaceId, title: 'Snapshot automation fixture', content: 'Original snapshot paragraph.',
  });
  const ids = { workspaceId, docId };
  const original = await readDoc(ids);
  const snapshot = await call('create_doc_snapshot', ids);
  assert.equal(snapshot.revision, original.revision);
  assert.ok(snapshot.snapshotId);
  assert.match(snapshot.sha256, /^[a-f0-9]{64}$/);
  assert.ok(snapshot.sizeBytes > 0);

  await call('append_block', { ...ids, type: 'paragraph', text: 'A change after the snapshot.' });
  const changed = await readDoc(ids);
  assert.match(changed.markdown, /A change after the snapshot/);
  const request = { ...ids, snapshotId: snapshot.snapshotId };
  const preview = await call('revert_doc_snapshot', { ...request, expectedRevision: changed.revision });
  assert.equal(preview.status, 'preview');
  assert.equal(preview.changed, true);
  assert.equal((await readDoc(ids)).markdown, changed.markdown);
  await call('revert_doc_snapshot', {
    ...request, expectedRevision: original.revision, dryRun: false, confirmDocId: docId,
  }, 'STALE_DOCUMENT_REVISION');
  const reverted = await call('revert_doc_snapshot', {
    ...request, expectedRevision: changed.revision, dryRun: false, confirmDocId: docId,
  });
  assert.equal(reverted.status, 'reverted');
  const restored = await readDoc(ids);
  assert.equal(restored.markdown, original.markdown);
  assert.deepEqual(restored.blocks.map(block => block.id), original.blocks.map(block => block.id),
    'Restore must bring back the same native block IDs');
  console.log('PASS snapshot preview, stale guard, and native document restore');
}

let workspaceId;
const errors = [];
try {
  connection = await connect();
  ({ id: workspaceId } = await call('create_workspace', { name: testResourceName('automation-live') }));
  assert.ok(workspaceId, 'Expected an isolated automation workspace');
  for (const verify of [
    verifyPersistedOperations, verifyTextAuthoring, verifyDatabaseAutomation,
    verifyCanvasAutomation, verifySnapshotAutomation,
  ]) {
    try { await verify(workspaceId); }
    catch (error) { errors.push(error); }
  }
} catch (error) {
  errors.push(error);
} finally {
  if (workspaceId) {
    try { await call('delete_workspace', { id: workspaceId, confirmWorkspaceId: workspaceId }); }
    catch (error) { errors.push(error); }
  }
  if (connection) {
    try { await connection.transport.close(); }
    catch (error) { errors.push(error); }
  }
}
if (errors.length) throw new AggregateError(errors, 'Automation live verification or cleanup failed');
