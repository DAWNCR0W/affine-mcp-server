#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

import {
  destructiveTestTarget,
  testResourceName,
  testRunId,
  testTempPath,
} from './require-destructive-test-safety.mjs';
import { acquireCredentials, waitForHealthy } from './acquire-credentials.mjs';
import { resolveIsolatedComposeGateway } from './compose-gateway.mjs';

const lifecycleRequested = process.env.AFFINE_E2E_PROTOCOL_2 === '1';
function requireIsolatedLifecycleGateway() {
  const compose = process.env.AFFINE_E2E_OFFICIAL_MCP === '1'
    && resolveIsolatedComposeGateway(destructiveTestTarget, testRunId);
  assert.ok(compose, 'Lifecycle activation requires the isolated Compose gateway for this run');
  return compose;
}
if (lifecycleRequested) requireIsolatedLifecycleGateway();

if (!destructiveTestTarget.loopback) {
  console.log('The official MCP fixture requires a loopback AFFiNE instance.');
  process.exit(0);
}
const baseUrl = destructiveTestTarget.target;
const email = process.env.AFFINE_ADMIN_EMAIL || process.env.AFFINE_EMAIL || 'test@affine.local';
const password = process.env.AFFINE_ADMIN_PASSWORD || process.env.AFFINE_PASSWORD;
assert.ok(password, 'Set AFFINE_ADMIN_PASSWORD for the isolated AFFiNE test instance');

const projectRoot = fileURLToPath(new URL('../', import.meta.url));
const mcpServerPath = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const { cookie } = await acquireCredentials(baseUrl, email, password, { signal: AbortSignal.timeout(30_000) });
const execute = promisify(execFile);

function stdio(mode, env, label = mode) {
  return {
    client: new Client({ name: 'official-mcp-live-' + mode, version: '1.0.0' }),
    transport: new StdioClientTransport({
      command: process.execPath,
      args: [mcpServerPath],
      cwd: projectRoot,
      env: {
        AFFINE_BASE_URL: baseUrl,
        AFFINE_MCP_MODE: mode,
        XDG_CONFIG_HOME: testTempPath('official-live-' + label),
        ...env,
      },
      stderr: 'pipe',
    }),
  };
}

async function requestGraphql(query, variables) {
  const response = await fetch(baseUrl + '/graphql', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ query, variables }),
    redirect: 'error',
    signal: AbortSignal.timeout(20_000),
  });
  const body = await response.json().catch(() => null);
  const detail = body?.errors?.map(error => error.message).join(', ') ?? 'invalid response';
  assert.ok(response.ok && body?.data && !body?.errors?.length,
    'Official MCP fixture GraphQL failed with HTTP ' + response.status + ': ' + detail);
  return body.data;
}

async function call(client, name, args, { allowError = false } = {}) {
  const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 30_000 });
  const text = result.content?.find(item => item.type === 'text')?.text ?? '';
  let value = result.structuredContent;
  if (value === undefined) {
    try { value = JSON.parse(text); }
    catch { value = text; }
  }
  if (allowError) return { isError: result.isError === true, value };
  assert.notEqual(result.isError, true, name + ' failed: ' + text);
  return value;
}

async function waitForValue(tryValue, predicate, label) {
  let outcome;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    outcome = await tryValue();
    if (predicate(outcome)) return outcome;
    if (attempt < 7) await delay(1_000);
  }
  throw new Error(label + ' was not visible after the document was saved: ' + JSON.stringify(outcome));
}

async function verifyScan(client, workspaceId, docId, query) {
  const scan = await waitForValue(
    () => call(client, 'search_workspace', { workspaceId, mode: 'scan', docIds: [docId], query, kinds: ['block'] }),
    result => result?.results?.some(hit => hit.docId === docId),
    'Explicit Yjs content scan',
  );
  assert.equal(scan.workspaceId, workspaceId);
  assert.equal(scan.mode, 'scan');
  assert.equal(scan.coverage.scope, 'selected_documents');
  assert.equal(scan.coverage.scannedDocuments, 1);
  const hit = scan.results.find(candidate => candidate.docId === docId);
  assert.equal(hit.kind, 'block');
  assert.ok(hit.locator.blockId, 'Expected a usable block locator');
  assert.ok(hit.snippet.toLowerCase().includes(query), 'Expected the literal content in the snippet');
}

async function activateIsolatedLifecycle() {
  const compose = requireIsolatedLifecycleGateway();
  const target = new URL(baseUrl);
  const revision = process.env.AFFINE_REVISION;
  assert.ok(['0.27.5-beta.6', '2026.12.12-canary.905'].includes(revision),
    'Lifecycle activation requires a pinned and verified AFFiNE revision');
  const info = await fetch(new URL('/info', target), {
    redirect: 'error', signal: AbortSignal.timeout(5_000),
  });
  assert.ok(info.ok, 'AFFiNE compatibility discovery failed before lifecycle activation');
  const { compatibility } = await info.json();
  assert.equal(compatibility, revision, 'Only the exact verified AFFiNE build can activate lifecycle writes');
  let activation;
  try {
    activation = await execute('docker', [
      ...compose, 'exec', '-T', '-e', 'SERVER_FLAVOR=script', 'affine',
      'node', './dist/main.js', 'activate-workspace-lifecycle',
    ], { cwd: projectRoot, timeout: 90_000 });
  } catch {
    throw new Error('AFFiNE did not complete lifecycle activation in the isolated Compose project');
  }
  assert.ok(/Workspace lifecycle synchronization (?:activated|is already active)\./.test(activation.stdout),
    'AFFiNE did not acknowledge lifecycle activation');
  try {
    await execute('docker', [...compose, 'restart', 'affine'], { cwd: projectRoot, timeout: 60_000 });
  } catch {
    throw new Error('AFFiNE did not restart after lifecycle activation');
  }
  await waitForHealthy(baseUrl, 30, 2_000);
}

// On the pinned builds the gateway checks Doc.Read before reporting a missing
// document. Independently verify the server transaction in our disposable DB.
// Only presence flags for this fixture are returned, never the stored content.
async function checkLifecycleStorage(workspaceId, docId, deleted) {
  const compose = requireIsolatedLifecycleGateway();
  assert.match(workspaceId, /^[a-zA-Z0-9_-]+$/);
  assert.match(docId, /^[a-zA-Z0-9_-]{10}$/);
  const condition = `workspace_id = '${workspaceId}' AND guid = '${docId}'`;
  const query = `SELECT
    EXISTS (SELECT 1 FROM workspace_pages WHERE workspace_id = '${workspaceId}'
      AND page_id = '${docId}' AND lifecycle_state = 'deleted'),
    (EXISTS (SELECT 1 FROM snapshots WHERE ${condition})
      OR EXISTS (SELECT 1 FROM updates WHERE ${condition})),
    EXISTS (SELECT 1 FROM snapshot_histories WHERE ${condition})`;
  const { stdout } = await execute('docker', [
    ...compose, 'exec', '-T', 'postgres', 'sh', '-c',
    'exec psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -X -qAt -v ON_ERROR_STOP=1 -c "$1"',
    'lifecycle-check', query,
  ], { cwd: projectRoot, timeout: 15_000 });
  if (deleted) assert.equal(stdout.trim(), 't|f|f', 'Expected a tombstone with no snapshot, updates or history');
  else assert.match(stdout.trim(), /^f\|t\|[tf]$/, 'Expected a readable live document before deletion');
}

async function verifyLifecycle(client, workspaceId) {
  const { docId } = await call(client, 'create_doc', {
    workspaceId,
    title: 'Protocol 2 lifecycle fixture',
    content: 'Created after lifecycle activation',
  });
  assert.ok(docId, 'Expected protocol 2 to create a document');
  const ids = { workspaceId, docId };
  const assertRegistered = async () => {
    const inventory = await call(client, 'list_docs', { workspaceId });
    const matches = inventory.edges.filter(edge => edge.node?.id === docId);
    assert.equal(matches.length, 1, 'Expected one active lifecycle entry');
    assert.equal(matches[0].node.title, 'Protocol 2 lifecycle fixture');
    assert.equal(matches[0].node.inTrash, false);
  };
  await assertRegistered();
  const { blockId } = await call(client, 'append_block', {
    ...ids, type: 'paragraph', text: 'Marigolds bloomed after activation',
  });
  assert.ok(blockId, 'Expected protocol 2 to append a block');
  await verifyScan(client, workspaceId, docId, 'marigolds bloomed');

  const trash = await call(client, 'trash_doc', ids);
  assert.equal(trash.status, 'trashed');
  assert.equal(trash.inTrash, true);
  assert.equal(trash.readBackVerified, true);
  const restored = await call(client, 'restore_doc', ids);
  assert.equal(restored.status, 'restored');
  assert.equal(restored.inTrash, false);
  assert.equal(restored.readBackVerified, true);
  await assertRegistered();
  const read = await call(client, 'read_doc', { ...ids, blockIds: [blockId] });
  assert.ok(JSON.stringify(read.blocks).includes('Marigolds bloomed'), 'Restored content must remain readable');

  const edits = [{ blockId, markdown: 'Revised after lifecycle restore' }];
  const preview = await call(client, 'preview_doc_changes', { ...ids, edits });
  assert.equal(preview.changedCount, 1);
  const applied = await call(client, 'patch_doc_markdown', { ...ids, edits, expectedRevision: preview.revision });
  assert.equal(applied.verified, true);
  assert.notEqual(applied.revision, preview.revision);
  const stale = await call(client, 'patch_doc_markdown', {
    ...ids, edits: [{ blockId, markdown: 'Stale change' }], expectedRevision: preview.revision,
  }, { allowError: true });
  assert.equal(stale.isError, true);
  assert.equal(stale.value.code, 'STALE_DOCUMENT_REVISION');
  const verified = await call(client, 'verify_doc_changes', {
    ...ids, revision: applied.revision, checks: applied.changes.map(({ blockId, hash }) => ({ blockId, hash })),
  });
  assert.equal(verified.verified, true);
  assert.equal(verified.revisionMatches, true);
  console.log('Protocol 2 live preview, patch, stale revision rejection, and block hash verification passed.');

  await checkLifecycleStorage(workspaceId, docId, false);
  const removed = await call(client, 'delete_doc', { ...ids, confirmDocId: docId });
  await checkLifecycleStorage(workspaceId, docId, true);
  assert.ok(['doc_not_found', 'lifecycle_commit_and_inventory'].includes(removed.absenceEvidence));
  assert.equal(removed.contentDeleteAcknowledged, true);
  assert.equal(removed.metadataRemoved, true);
  console.log('Protocol 2 storage verified a committed tombstone and cleared content rows.');
  assert.equal(removed.status, 'deleted');
  assert.equal(removed.contentAbsenceVerified, true);
  const inventory = await call(client, 'list_docs', { workspaceId });
  assert.ok(Array.isArray(inventory.edges));
  assert.ok(!inventory.edges.some(edge => edge.node?.id === docId), 'Deleted document must be absent from inventory');
  console.log('Protocol 2 live create, append, search, trash, restore, and permanent delete passed.');
}

const fixture = stdio('extended', { AFFINE_COOKIE: cookie });
const connect = ({ client, transport }) => client.connect(transport, { timeout: 30_000 });
const errors = [];
let workspaceId;
let credentialId;
let native;
let lifecycle;
try {
  await connect(fixture);
  ({ id: workspaceId } = await call(fixture.client, 'create_workspace', { name: testResourceName('native-mcp') }));
  assert.ok(workspaceId, 'Expected an isolated workspace ID');
  if (!lifecycleRequested && process.env.AFFINE_REVISION === '2026.12.12-canary.905') {
    // The browser identifies itself with a date-based build, whereas the MCP
    // advertises its protocol compatibility. Verify both before the UI suite.
    const { connectWorkspaceSocket, joinWorkspace, wsUrlFromGraphQLEndpoint } = await import('../dist/ws.js');
    const ws = await connectWorkspaceSocket(wsUrlFromGraphQLEndpoint(baseUrl + '/graphql'), cookie);
    try {
      await joinWorkspace(ws, workspaceId, process.env.AFFINE_REVISION);
      console.log('Canary browser version accepted by the workspace synchronization gateway.');
    } finally {
      ws.disconnect();
    }
  }
  if (lifecycleRequested) {
    await fixture.transport.close();
    await activateIsolatedLifecycle();
    lifecycle = stdio('extended', {
      AFFINE_COOKIE: cookie,
      AFFINE_WS_PROTOCOL_VERSION: '2',
      AFFINE_WS_PROTOCOL_2_WRITES: 'true',
    }, 'protocol-2');
    await connect(lifecycle);
    await verifyLifecycle(lifecycle.client, workspaceId);
  } else {
    const bodyMarker = 'Aurora orchids thrive near the quiet window';
    const { docId } = await call(fixture.client, 'create_doc', {
      workspaceId,
      title: 'Official MCP fixture',
      content: bodyMarker,
    });
    assert.ok(docId, 'Expected a fixture document ID');
    await verifyScan(fixture.client, workspaceId, docId, 'orchids thrive');
    console.log('Explicit Yjs content scan verified.');

    const { appConfig } = await requestGraphql('query InspectOfficialMcpFixture { appConfig }');
    if (process.env.AFFINE_E2E_OFFICIAL_MCP === '1') {
      assert.equal(appConfig?.copilot?.enabled, true, 'Expected CI to enable official MCP on its isolated AFFiNE');
    }
    if (appConfig?.copilot?.enabled !== true) {
      console.log('Official workspace MCP is disabled by AFFiNE.');
    } else {
      const { createMcpCredential: created } = await requestGraphql(
        'mutation CreateFixtureCredential($input: CreateMcpCredentialInput!) {' +
        ' createMcpCredential(input: $input) { token credential { id workspaceId accessMode } } }',
        { input: { workspaceId, name: testResourceName('native-mcp-read-only', 80), accessMode: 'READ_ONLY', expirationDays: 30 } },
      );
      credentialId = created?.credential?.id;
      assert.ok(credentialId, 'Expected the official credential ID');
      assert.equal(created.credential.workspaceId, workspaceId);
      assert.equal(created.credential.accessMode, 'READ_ONLY');
      assert.ok(typeof created.token === 'string' && created.token.startsWith('aff_mcp_v1.'),
        'Expected an official workspace MCP token');
      native = stdio('native', {
        AFFINE_WORKSPACE_ID: workspaceId,
        AFFINE_NATIVE_MCP_TOKEN: created.token,
      });
      await connect(native);

      const { tools } = await native.client.listTools(undefined, { timeout: 30_000 });
      assert.ok(tools.some(tool => tool.name === 'native_capabilities'));
      assert.equal(tools.some(tool => tool.name === 'create_doc'), false, 'Native mode must not expose extended writes');
      const capabilities = await call(native.client, 'native_capabilities', {});
      assert.equal(capabilities.workspaceId, workspaceId);
      assert.deepEqual(
        capabilities.tools.map(tool => tool.upstreamName).sort(),
        ['doc_search', 'read_document'],
        'Expected live discovery of the two official read-only tools',
      );

      const read = await waitForValue(
        () => call(native.client, 'native_read_document', { docId }, { allowError: true }),
        result => !result.isError && typeof result.value?.markdown === 'string'
          && result.value.markdown.includes(bodyMarker),
        'Official MCP read',
      );
      assert.equal(read.value.workspaceId, workspaceId);
      assert.equal(read.value.docId, docId);

      const stable = process.env.AFFINE_REVISION === '0.27.4' || process.env.AFFINE_REVISION === 'stable';
      const upstreamSearch = await waitForValue(
        () => call(native.client, 'native_search', { query: 'orchids', docIds: [docId], limit: 2 }, { allowError: true }),
        result => result.value?.hits?.some(hit => hit.docId === docId)
          || (stable && result.isError && result.value?.code === 'native_mcp_search_unavailable'),
        'Official MCP search',
      );
      if (upstreamSearch.isError) {
        console.log('AFFiNE 0.27.4 reports SEARCH_UNAVAILABLE without a search provider.');
      } else {
        assert.equal(upstreamSearch.value.workspaceId, workspaceId);
        const hit = upstreamSearch.value.hits.find(candidate => candidate.docId === docId);
        assert.match(hit.excerpt, /orchids/i);
        if (upstreamSearch.value.retrievalMode === 'scoped') {
          assert.equal(upstreamSearch.value.degradedReason, 'SEARCH_UNAVAILABLE');
        }
        console.log('Official MCP search verified (' + upstreamSearch.value.retrievalMode + ').');
      }
      console.log('Official MCP live discovery and Markdown read passed.');
    }
  }
} catch (error) {
  errors.push(error);
} finally {
  if (lifecycle) {
    try { await lifecycle.transport.close(); }
    catch (error) { errors.push(error); }
  }
  if (native) {
    try { await native.transport.close(); }
    catch (error) { errors.push(error); }
  }
  if (credentialId) {
    try {
      const { revokeMcpCredential } = await requestGraphql(
        'mutation RevokeFixtureCredential($id: ID!, $workspaceId: String!) {' +
        ' revokeMcpCredential(id: $id, workspaceId: $workspaceId) }',
        { id: credentialId, workspaceId },
      );
      assert.equal(revokeMcpCredential, true, 'Expected upstream credential revocation');
    } catch (error) { errors.push(error); }
  }
  if (workspaceId) {
    try {
      const removed = await requestGraphql('mutation CleanupFixture($id: String!) { deleteWorkspace(id: $id) }', { id: workspaceId });
      assert.equal(removed.deleteWorkspace, true, 'Expected deletion of the isolated workspace fixture');
    }
    catch (error) { errors.push(error); }
  }
  try { await fixture.transport.close(); }
  catch (error) { errors.push(error); }
}
if (errors.length) throw new AggregateError(errors, 'Official MCP live verification or cleanup failed');
