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

async function requestGraphql(query, variables, authCookie = cookie) {
  const response = await fetch(baseUrl + '/graphql', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: authCookie },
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
  const timeout = name === 'search_workspace' ? 65_000 : 30_000;
  const result = await client.callTool({ name, arguments: args }, undefined, { timeout });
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

async function verifyWorkspaceSearch(client, workspaceId, docId, { providerless }) {
  const query = 'orchids thrive';
  const { docId: decoyId } = await call(client, 'create_doc', {
    workspaceId,
    title: 'Unrelated search fixture',
    content: '배포 도구는 야간에 준비됩니다.',
  });
  assert.ok(decoyId && decoyId !== docId, 'The workspace must contain multiple distinct pages');

  await verifyScan(client, workspaceId, decoyId, '배포 도구');
  if (providerless) {
    const indexed = await call(client, 'search_workspace', { workspaceId, query, mode: 'indexed' }, { allowError: true });
    assert.equal(indexed.isError, true, 'The isolated test must run without a search provider');
    assert.equal(indexed.value.code, 'workspace_search_index_unavailable', indexed.value.message);
  }

  for (const mode of [undefined, 'local', 'hybrid']) {
    const search = await waitForValue(
      () => call(client, 'search_workspace', { workspaceId, query, ...(mode && { mode }) }),
      result => result?.results?.some(hit => hit.docId === docId),
      'Unscoped workspace search in ' + (mode ?? 'default mode'),
    );
    assert.equal(search.workspaceId, workspaceId);
    if (mode || providerless) assert.equal(search.mode, mode ?? 'local');
    if (mode) assert.equal(search.indexStatus, 'not_requested');
    else if (providerless) assert.equal(search.indexStatus, 'unavailable');
    assert.equal(search.results[0]?.docId, docId, 'The exact body match should rank first');
    assert.ok(search.results.every(hit => hit.docId === docId), 'The unrelated document must not match');
    const hit = search.results[0];
    assert.match(hit.snippet, /orchids thrive/i);
    assert.ok(hit.locator.blockId, 'Expected a locator for the body match');
    if (search.mode !== 'indexed') {
      assert.equal(hit.kind, 'block');
      assert.ok(search.coverage.scannedDocuments >= 2, 'Provider-independent search must discover and read both pages');
      assert.equal(search.coverage.corpusTruncated, false);
    }
  }

  const korean = await call(client, 'search_workspace', { workspaceId, mode: 'local', query: '포도구' });
  assert.deepEqual(korean.results.map(hit => hit.docId), [decoyId], JSON.stringify(korean.coverage));
  assert.equal(korean.results[0].match, 'spacing');
  assert.match(korean.results[0].snippet, /배포 도구/);

  for (const mode of providerless ? [undefined, 'local', 'hybrid'] : ['local', 'hybrid']) {
    const absent = await call(client, 'search_workspace', {
      workspaceId, ...(mode && { mode }), query: 'qzjvnonexistentpin',
    });
    assert.equal(absent.mode, mode ?? 'local');
    assert.deepEqual(absent.results, []);
    assert.equal(absent.status, 'no_matches');
    assert.ok(absent.coverage.scannedDocuments >= 2, 'A zero-hit result must still record the documents searched');
    assert.equal(absent.coverage.corpusTruncated, false);
  }

  const trashArgs = { workspaceId, docId: decoyId };
  const trashed = await call(client, 'trash_doc', trashArgs);
  assert.equal(trashed.inTrash, true);
  try {
    const search = await call(client, 'search_workspace', { workspaceId, mode: 'local', query: '포도구' });
    assert.deepEqual(search.results, [], 'Trashed pages must be removed from local search');
  } finally {
    const restored = await call(client, 'restore_doc', trashArgs);
    assert.equal(restored.inTrash, false);
  }
  const restoredSearch = await call(client, 'search_workspace', { workspaceId, mode: 'local', query: '포도구' });
  assert.deepEqual(restoredSearch.results.map(hit => hit.docId), [decoyId]);

  const blockId = restoredSearch.results[0].locator.blockId;
  assert.ok(blockId, 'The restored page must expose the matching block');
  await call(client, 'update_block', {
    ...trashArgs, blockId, text: 'The revised workspace search marker is obsidianquest.',
  });
  const stale = await call(client, 'search_workspace', { workspaceId, mode: 'local', query: '포도구' });
  assert.deepEqual(stale.results, [], 'The previous contents of an edited block must disappear');
  const updated = await call(client, 'search_workspace', { workspaceId, mode: 'local', query: 'obsidianquest' });
  assert.deepEqual(updated.results.map(hit => hit.docId), [decoyId]);
  assert.equal(updated.results[0].locator.blockId, blockId);
  console.log('Workspace search without document IDs, Korean partial matching, trash, restore, and edit verified.');
}

async function verifySearchPermissionBoundary(client, workspaceId, readableDocId) {
  const { docId } = await call(client, 'create_doc', {
    workspaceId,
    title: 'Scoped reader fixture',
    content: 'Orchids thrive beside the private fixture marker.',
  });
  assert.ok(docId && docId !== readableDocId);
  const page = { workspaceId, docId };
  const { updateDocDefaultRole } = await requestGraphql(`
    mutation RestrictSearchPage($input: UpdateDocDefaultRoleInput!) {
      updateDocDefaultRole(input: $input)
    }`, { input: { ...page, role: 'None' } });
  assert.equal(updateDocDefaultRole, true);

  const readerEmail = testResourceName('workspace-search-reader', 50) + '@affine.local';
  const { createUser } = await requestGraphql(`
    mutation CreateSearchReader($input: CreateUserInput!) {
      createUser(input: $input) { id }
    }`, { input: { email: readerEmail, name: 'Workspace Search Fixture Reader', password } });
  readerId = createUser?.id;
  assert.ok(readerId, 'Expected the disposable fixture user ID');
  const { inviteMembers } = await requestGraphql(`
    mutation InviteSearchReader($workspaceId: String!, $emails: [String!]!) {
      inviteMembers(workspaceId: $workspaceId, emails: $emails) { email inviteId error }
    }`, { workspaceId, emails: [readerEmail] });
  const invite = inviteMembers?.find(member => member.email === readerEmail);
  assert.ok(invite?.inviteId, invite?.error || 'The fixture reader must be invited');
  const { cookie: readerCookie } = await acquireCredentials(baseUrl, readerEmail, password, { signal: AbortSignal.timeout(30_000) });
  const { acceptInviteById } = await requestGraphql(`
    mutation AcceptSearchReader($inviteId: String!) { acceptInviteById(inviteId: $inviteId) }
  `, { inviteId: invite.inviteId }, readerCookie);
  assert.equal(acceptInviteById, true);
  for (const allowedDocId of [docId, readableDocId]) {
    const { grantDocUserRoles } = await requestGraphql(`
      mutation GrantSearchReader($input: GrantDocUserRolesInput!) { grantDocUserRoles(input: $input) }
    `, { input: { workspaceId, docId: allowedDocId, role: 'Reader', userIds: [readerId] } });
    assert.equal(grantDocUserRoles, true);
  }

  reader = stdio('extended', { AFFINE_COOKIE: readerCookie }, 'workspace-search-reader');
  await connect(reader);
  const search = (paging = {}, options) => call(reader.client, 'search_workspace', {
    workspaceId, mode: 'local', query: 'orchids thrive', ...paging,
  }, options);
  const warm = await waitForValue(
    search,
    result => [readableDocId, docId].every(id => result?.results?.some(hit => hit.docId === id)),
    'Workspace search while both content matches are readable',
  );
  assert.deepEqual(new Set(warm.results.map(hit => hit.docId)), new Set([readableDocId, docId]));
  assert.ok(warm.results.some(hit => hit.snippet.includes('private fixture marker')));
  const first = await search({ limit: 1 });
  assert.equal(first.status, 'partial');
  assert.equal(first.results.length, 1);
  assert.ok(first.coverage.nextCursor, 'A limited first page must offer a continuation');
  const second = await search({ limit: 1, cursor: first.coverage.nextCursor });
  assert.equal(second.results.length, 1);
  assert.deepEqual(new Set([first.results[0].docId, second.results[0].docId]), new Set([readableDocId, docId]));
  assert.equal(second.coverage.nextCursor, undefined);

  const { revokeDocUserRoles } = await requestGraphql(`
    mutation RevokeSearchReader($input: RevokeDocUserRoleInput!) { revokeDocUserRoles(input: $input) }
  `, { input: { ...page, userId: readerId } });
  assert.equal(revokeDocUserRoles, true);
  const afterRevoke = await search();
  assert.deepEqual(afterRevoke.results.map(hit => hit.docId), [readableDocId]);
  assert.ok(!JSON.stringify(afterRevoke).includes('private fixture marker'), 'A revoked excerpt must disappear from a warm search');
  const stalePage = await search({ limit: 1, cursor: first.coverage.nextCursor }, { allowError: true });
  assert.equal(stalePage.isError, true);
  assert.equal(stalePage.value.code, 'workspace_search_cursor_invalid');
  console.log('Workspace search with a second user verified result paging and immediate permission revocation.');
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
  const search = query => call(client, 'search_workspace', { workspaceId, query, mode: 'local' });
  const liveMatch = await search('marigolds bloomed');
  assert.deepEqual(liveMatch.results.map(hit => hit.docId), [docId]);
  assert.equal(liveMatch.results[0].locator.blockId, blockId);

  const trash = await call(client, 'trash_doc', ids);
  assert.equal(trash.status, 'trashed');
  assert.equal(trash.inTrash, true);
  assert.equal(trash.readBackVerified, true);
  assert.deepEqual((await search('marigolds bloomed')).results, []);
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
  assert.deepEqual((await search('Revised after lifecycle restore')).results, []);
  console.log('Protocol 2 live create, append, workspace search, trash, restore, and permanent delete passed.');
}

const fixture = stdio('extended', { AFFINE_COOKIE: cookie });
const connect = ({ client, transport }) => client.connect(transport, { timeout: 30_000 });
const errors = [];
let workspaceId;
let credentialId;
let native;
let lifecycle;
let reader;
let readerId;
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
    const isolatedCompose = process.env.AFFINE_E2E_OFFICIAL_MCP === '1'
      && resolveIsolatedComposeGateway(destructiveTestTarget, testRunId);
    await verifyWorkspaceSearch(fixture.client, workspaceId, docId, { providerless: !!isolatedCompose });
    if (isolatedCompose) await verifySearchPermissionBoundary(fixture.client, workspaceId, docId);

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

      const upstreamSearch = await waitForValue(
        () => call(native.client, 'native_search', { query: 'orchids', docIds: [docId], limit: 2 }),
        result => result?.hits?.some(hit => hit.docId === docId),
        'Official MCP search',
      );
      assert.equal(upstreamSearch.workspaceId, workspaceId);
      const hit = upstreamSearch.hits.find(candidate => candidate.docId === docId);
      assert.match(hit.excerpt, /orchids/i);
      if (isolatedCompose) {
        assert.equal(upstreamSearch.retrievalMode, 'scoped');
        assert.equal(upstreamSearch.degradedReason, 'SEARCH_UNAVAILABLE');
        assert.equal(upstreamSearch.coverage.scannedDocuments, 1);
        const absent = await call(native.client, 'native_search', { query: 'qzjvnonexistentpin', docIds: [docId] });
        assert.deepEqual(absent.hits, [], 'The native scoped fallback must check whether the query occurs');
        const unscoped = await call(native.client, 'native_search', { query: 'orchids' }, { allowError: true });
        assert.equal(unscoped.isError, true);
        assert.equal(unscoped.value.code, 'native_mcp_search_unavailable');
      }
      console.log('Official MCP live discovery, Markdown read, and explicit document search verified.');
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
  if (reader) {
    try { await reader.transport.close(); }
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
  if (readerId) {
    try {
      const { deleteUser } = await requestGraphql('mutation CleanupSearchReader($id: String!) { deleteUser(id: $id) { success } }', { id: readerId });
      assert.equal(deleteUser?.success, true, 'Expected deletion of the isolated search reader fixture');
    } catch (error) { errors.push(error); }
  }
  try { await fixture.transport.close(); }
  catch (error) { errors.push(error); }
}
if (errors.length) throw new AggregateError(errors, 'Official MCP live verification or cleanup failed');
