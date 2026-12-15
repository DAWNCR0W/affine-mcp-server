#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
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
assert.ok(password, 'Set AFFINE_ADMIN_PASSWORD for the isolated AFFiNE portability fixture');
const timeout = Number(process.env.MCP_TOOL_TIMEOUT_MS || 60_000);
const projectRoot = fileURLToPath(new URL('../', import.meta.url));
const { cookie } = await acquireCredentials(baseUrl, email, password, { signal: AbortSignal.timeout(30_000) });

const client = new Client({ name: 'automation-portability-live', version: '1.0.0' });
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [fileURLToPath(new URL('../dist/index.js', import.meta.url))],
  cwd: projectRoot,
  env: {
    AFFINE_BASE_URL: baseUrl,
    ...(allowInsecureHttp ? { AFFINE_ALLOW_INSECURE_HTTP: 'true' } : {}),
    AFFINE_COOKIE: cookie,
    AFFINE_MCP_MODE: 'extended',
    XDG_CONFIG_HOME: testTempPath('portability-live-config'),
  },
  stderr: 'pipe',
});
transport.stderr?.resume();

async function call(name, args, expectedError) {
  const result = await client.callTool({ name, arguments: args }, undefined, { timeout });
  const text = result.content?.find(entry => entry.type === 'text')?.text ?? '';
  let value = result.structuredContent;
  if (value === undefined) {
    try { value = JSON.parse(text); }
    catch { value = text; }
  }
  if (!expectedError && value?.status === 'partial') {
    // Emit the phase and verification state without dumping any backup bytes.
    console.error('Restore verification details', JSON.stringify({
      stage: value.stage, reasonCode: value.reasonCode,
      documents: value.documents?.map(({ status, error }) => ({ status, error })),
      blobs: value.blobs?.map(({ status }) => status),
    }));
  }
  if (expectedError) {
    assert.equal(result.isError, true, name + ' must return a tool error');
    if (typeof expectedError === 'string') assert.equal(value.code, expectedError, name + ': ' + value.error);
    else assert.match(value.error ?? text, expectedError);
  } else {
    assert.notEqual(result.isError, true, name + ' failed: ' + (value?.error || text));
    assert.notEqual(value?.ok, false, name + ' did not confirm success');
  }
  return { result, value };
}

const read = async (name, args, expectedError) => (await call(name, args, expectedError)).value;
const sha256 = data => createHash('sha256').update(data).digest('hex');
// Use the committed native hierarchy, including linked children, without
// waiting for GraphQL pagination to incorporate newly restored pages.
async function listDocIds(workspaceId) {
  const snapshot = await read('list_workspace_tree', { workspaceId, depth: 20 });
  assert.ok(!snapshot.truncated);
  const ids = new Set();
  const visit = node => {
    ids.add(node.docId);
    for (const child of node.children || []) visit(child);
  };
  snapshot.tree.forEach(visit);
  assert.equal(ids.size, snapshot.totalDocs);
  return [...ids].sort();
}

const fixtureBytes = Buffer.from('Portable AFFiNE attachment.\r\n네이티브 첨부 파일 검증\n');
const fixtureFilename = 'portable-attachment.txt';
const fixtureMime = 'text/plain';
const fixtureTable = [['Item', 'State'], ['Checklist', 'Reviewed']];

async function verifyBackup(sourceWorkspaceId, targetWorkspaceId, sourceDocId, linkedDocId, sourceKey) {
  const { manifestSha256, documentCount, blobCount, bundle } = await read('backup_workspace', {
    workspaceId: sourceWorkspaceId,
    docIds: [sourceDocId, linkedDocId],
  });
  assert.equal(documentCount, 2);
  assert.equal(blobCount, 1);
  assert.equal(bundle.sourceWorkspaceId, sourceWorkspaceId);
  assert.equal(bundle.manifestSha256, manifestSha256);
  assert.match(manifestSha256, /^[a-f0-9]{64}$/);
  const bundledDoc = bundle.documents.find(doc => doc.sourceDocId === sourceDocId);
  const [bundledBlob] = bundle.blobs;
  assert.ok(bundledDoc);
  assert.ok(bundle.documents.some(doc => doc.sourceDocId === linkedDocId));
  assert.equal(sha256(Buffer.from(bundledDoc.nativeBase64, 'base64')), bundledDoc.nativeSha256);
  assert.equal(sha256(bundledDoc.markdown), bundledDoc.markdownSha256);
  assert.ok(bundledDoc.markdown.includes('| Checklist | Reviewed |'));
  assert.match(bundledDoc.markdown, /네이티브 배포를/);
  assert.equal(bundledBlob.key, sourceKey);
  assert.equal(bundledBlob.mimeType, fixtureMime);
  assert.equal(bundledBlob.sizeBytes, fixtureBytes.length);
  assert.equal(bundledBlob.sha256, sha256(fixtureBytes));
  assert.deepEqual(Buffer.from(bundledBlob.bytes, 'base64'), fixtureBytes);

  const validated = await read('validate_workspace_backup', { bundle });
  assert.equal(validated.ok, true);
  assert.equal(validated.manifestSha256, manifestSha256);
  assert.equal(validated.sourceWorkspaceId, sourceWorkspaceId);
  assert.equal(validated.documentCount, 2);
  assert.equal(validated.blobCount, 1);
  const corrupted = structuredClone(bundle);
  corrupted.blobs[0].bytes = Buffer.alloc(fixtureBytes.length).toString('base64');
  await read('validate_workspace_backup', { bundle: corrupted }, 'invalid_backup_blob');
  await read('validate_workspace_backup', {
    bundle: { ...bundle, manifestSha256: manifestSha256.startsWith('a') ? 'b'.repeat(64) : 'a'.repeat(64) },
  }, 'workspace_backup_integrity');

  const restore = { workspaceId: targetWorkspaceId, bundle };
  const before = await listDocIds(targetWorkspaceId);
  const preview = await read('restore_workspace_backup', restore);
  assert.equal(preview.status, 'preview');
  assert.equal(preview.manifestSha256, manifestSha256);
  assert.equal(preview.documents.length, 2);
  assert.ok(preview.documents.every(doc => doc.status === 'planned'));
  assert.deepEqual(await listDocIds(targetWorkspaceId), before, 'Restore preview must not create documents');

  await read('restore_workspace_backup', {
    ...restore, dryRun: false, confirmWorkspaceId: sourceWorkspaceId,
  }, /confirmWorkspaceId|must match|confirmation/i);
  assert.deepEqual(await listDocIds(targetWorkspaceId), before, 'A mismatched confirmation must leave the target untouched');

  const restored = await read('restore_workspace_backup', {
    ...restore, dryRun: false, confirmWorkspaceId: targetWorkspaceId,
  });
  assert.equal(restored.ok, true);
  assert.equal(restored.status, 'restored');
  assert.equal(restored.workspaceId, targetWorkspaceId);
  assert.equal(restored.manifestSha256, manifestSha256);
  assert.ok(restored.documents.every(doc => doc.status === 'restored'));
  const restoredDocId = restored.documents.find(doc => doc.sourceDocId === sourceDocId)?.docId;
  const restoredLinkedId = restored.documents.find(doc => doc.sourceDocId === linkedDocId)?.docId;
  assert.ok(restoredDocId && restoredDocId !== sourceDocId && !before.includes(restoredDocId));
  assert.ok(restoredLinkedId && restoredLinkedId !== linkedDocId
    && restoredLinkedId !== restoredDocId && !before.includes(restoredLinkedId));
  const ids = { workspaceId: targetWorkspaceId, docId: restoredDocId };
  const document = await read('read_doc', { ...ids, includeMarkdown: true });
  assert.deepEqual(document.blocks.find(block => block.flavour === 'affine:table')?.tableData, fixtureTable);
  assert.match(document.markdown, /\*\*네이티브 배포를\*\*/);
  assert.match(document.markdown, /- \[x\] 검토 완료/);
  const links = document.blocks.flatMap(block =>
    (block.deltas ?? []).map(delta => delta.attributes?.reference).filter(Boolean),
  );
  assert.deepEqual(links.filter(link => link.type === 'LinkedPage').map(link => link.pageId), [restoredLinkedId],
    'Restore must remap internal links to the new native document IDs');
  const attachment = document.blocks.find(block => block.flavour === 'affine:attachment');
  assert.ok(attachment?.sourceId, 'The restored document must contain a native attachment block');
  assert.equal(attachment.name, fixtureFilename);
  assert.equal(attachment.mimeType, fixtureMime);
  assert.equal(attachment.size, fixtureBytes.length);

  const downloaded = await call('get_blob', { ...ids, key: attachment.sourceId });
  assert.equal(downloaded.value.sha256, sha256(fixtureBytes));
  assert.equal(downloaded.value.contentType, fixtureMime);
  const resource = downloaded.result.content.find(item => item.type === 'resource');
  assert.ok(resource, 'The restored attachment must be downloadable as an MCP resource');
  assert.deepEqual(Buffer.from(resource.resource.blob, 'base64'), fixtureBytes);
  assert.deepEqual(await listDocIds(targetWorkspaceId), [...before, restoredDocId, restoredLinkedId].sort());
  console.log('PASS backup hashes, corrupt blob rejection, restore preview and confirmation, native text and blob round trip');
  return restoredDocId;
}

async function verifySemanticSearch(workspaceId, docId) {
  const result = await read('semantic_search', {
    workspaceId,
    docIds: [docId],
    query: '배포 자동화',
    provider: 'local',
    kinds: ['block'],
    limit: 5,
  });
  assert.equal(result.workspaceId, workspaceId);
  assert.equal(result.model.provider, 'local');
  assert.equal(result.model.id, 'corpus-lsa-v1');
  assert.equal(result.coverage.scope, 'selected_documents');
  const hit = result.results.find(candidate => candidate.docId === docId && /배포를/.test(candidate.snippet));
  assert.ok(hit, 'The restored Korean document must be searchable with the local provider');
  assert.equal(hit.kind, 'block');
  assert.ok(Number.isFinite(hit.score) && hit.score > 0);
  assert.ok(hit.locator.blockId);
  assert.equal(new URL(hit.deepLink).origin, new URL(baseUrl).origin);
  console.log('PASS semantic search of restored text with explicit document scope and native locator');
}

async function verifyWorkspaceAudit(workspaceId) {
  const content = 'Shared checklist for the quarterly release.';
  const first = await read('create_doc', { workspaceId, title: 'Quarterly release checklist', content });
  const second = await read('create_doc', { workspaceId, title: 'Checklist copy', content });
  const linking = await read('create_doc', { workspaceId, title: 'Review notes', content: 'References to review.' });
  assert.ok(first.docId && second.docId && linking.docId);
  await read('append_block', {
    workspaceId,
    docId: linking.docId,
    type: 'paragraph',
    text: [{ insert: ' ', attributes: { reference: { type: 'LinkedPage', pageId: first.docId } } }],
  });
  await read('append_block', {
    workspaceId, docId: linking.docId, type: 'bookmark', url: 'affine://doc/' + second.docId,
  });
  const docIds = [first.docId, second.docId, linking.docId];
  const before = await listDocIds(workspaceId);
  const result = await read('audit_workspace', { workspaceId, docIds });
  assert.equal(result.workspaceId, workspaceId);
  assert.equal(result.coverage.requestedDocuments, docIds.length);
  assert.equal(result.coverage.scannedDocuments, docIds.length);
  assert.deepEqual(result.documents.map(document => document.docId).sort(), docIds.slice().sort());
  const duplicate = result.duplicateContent.find(group => group.docIds.includes(first.docId));
  assert.ok(duplicate, 'Audit must discover native pages with duplicate body content');
  assert.deepEqual(duplicate.docIds.slice().sort(), [first.docId, second.docId].sort());
  const incoming = result.incomingBacklinks.find(reference => reference.docId === first.docId);
  assert.ok(incoming?.sourceDocIds.includes(linking.docId), 'Audit must discover the native LinkedPage backlink');
  const bookmarked = result.incomingBacklinks.find(reference => reference.docId === second.docId);
  assert.deepEqual(bookmarked?.sourceDocIds, [linking.docId], 'A bookmark counts as an incoming link');
  assert.ok(!result.orphanCandidates.some(candidate => candidate.docId === second.docId));
  assert.ok(Array.isArray(result.cleanupPlan));
  assert.deepEqual(await listDocIds(workspaceId), before, 'Audit must leave workspace documents intact');
  console.log('PASS scoped workspace audit detects duplicate native content and a LinkedPage backlink');
}

async function verifyExternalImport(workspaceId) {
  const before = await listDocIds(workspaceId);
  const documents = await read('prepare_external_import', {
    provider: 'obsidian',
    payload: { files: [{ path: 'Notes/Sample.md', markdown: '# Sample\n\nPortable AFFiNE note.' }] },
  });
  assert.equal(documents.kind, 'documents');
  assert.equal(documents.nextTool, 'create_doc_from_markdown');
  assert.equal(documents.documents.length, 1);
  assert.ok(documents.documents[0].sourceId);
  assert.equal(documents.documents[0].title, 'Sample');
  assert.match(documents.documents[0].markdown, /Portable AFFiNE note/);
  assert.equal(documents.documents[0].contentSha256,
    sha256(JSON.stringify([documents.documents[0].title, documents.documents[0].markdown])));
  assert.ok(Array.isArray(documents.warnings));

  const issues = await read('prepare_external_import', {
    provider: 'github_issues',
    payload: [{
      id: 107, number: 7, title: 'Restore a fixture', body: 'Make the round trip reproducible.', state: 'open',
      html_url: 'https://github.com/example/fixture/issues/7', labels: [{ name: 'check' }],
    }],
  });
  assert.equal(issues.kind, 'rows');
  assert.equal(issues.nextTool, 'upsert_database_rows');
  assert.equal(issues.rows.length, 1);
  assert.ok(issues.keyColumn);
  assert.ok(issues.rows[0][issues.keyColumn], 'The normalized issue needs an external identity for upsert');
  assert.ok(Object.values(issues.rows[0]).includes('Restore a fixture'));
  assert.ok(Array.isArray(issues.warnings));
  assert.deepEqual(await listDocIds(workspaceId), before, 'Import preparation is read-only');
  console.log('PASS local external import drafts for Obsidian documents and GitHub issue rows');
}

const workspaceIds = [];
const errors = [];
try {
  await client.connect(transport, { timeout });
  const source = await read('create_workspace', { name: testResourceName('portability-source') });
  assert.ok(source.id);
  workspaceIds.push(source.id);
  const target = await read('create_workspace', { name: testResourceName('portability-target') });
  assert.ok(target.id);
  workspaceIds.push(target.id);
  const { docId } = await read('create_doc_from_markdown', {
    workspaceId: source.id, title: 'Korean release notes',
    markdown: '# 배포 검증\n\n**네이티브 배포를** 자동화합니다.\n\n- [x] 검토 완료',
  });
  assert.ok(docId);
  const linked = await read('create_doc', {
    workspaceId: source.id, title: 'Linked release checklist', content: 'Review the portable release.',
  });
  assert.ok(linked.docId);
  await read('append_block', {
    workspaceId: source.id, docId, type: 'table', rows: 2, columns: 2, tableData: fixtureTable,
  });
  await read('append_block', {
    workspaceId: source.id, docId, type: 'paragraph',
    text: [{ insert: ' ', attributes: { reference: { type: 'LinkedPage', pageId: linked.docId } } }],
  });
  const uploaded = await read('upload_blob', {
    workspaceId: source.id,
    content: fixtureBytes.toString('base64'),
    encoding: 'base64',
    filename: fixtureFilename,
    contentType: fixtureMime,
  });
  assert.ok(uploaded.key);
  assert.equal(uploaded.contentType, fixtureMime, 'The source upload must carry its declared media type');
  assert.equal(uploaded.size, fixtureBytes.length);
  await read('append_block', {
    workspaceId: source.id, docId, type: 'attachment', sourceId: uploaded.key,
    name: fixtureFilename, size: fixtureBytes.length, mimeType: fixtureMime,
  });

  const restored = await verifyBackup(source.id, target.id, docId, linked.docId, uploaded.key);
  await verifySemanticSearch(target.id, restored);
  await verifyWorkspaceAudit(target.id);
  await verifyExternalImport(target.id);
} catch (error) {
  errors.push(error);
} finally {
  for (const workspaceId of workspaceIds.reverse()) {
    try { await read('delete_workspace', { id: workspaceId, confirmWorkspaceId: workspaceId }); }
    catch (error) { errors.push(error); }
  }
  try { await transport.close(); }
  catch (error) { errors.push(error); }
}
if (errors.length) throw new AggregateError(errors, 'Portability live verification or cleanup failed');
