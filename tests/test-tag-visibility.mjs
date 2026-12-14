#!/usr/bin/env node
import { destructiveTestTarget, testResourceName, testRunId, testTempPath } from './require-destructive-test-safety.mjs';

/**
 * E2E regression test: tag visibility data path.
 *
 * Creates workspace + document, then:
 *   create_tag -> add_tag_to_doc -> read_doc -> list_docs_by_tag
 *
 * Writes tests/test-tag-visibility-state.json for Playwright verification.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { acquireCredentials } from './acquire-credentials.mjs';
import { resolveIsolatedComposeGateway } from './compose-gateway.mjs';
import { connectWorkspaceSocket, joinWorkspace, loadDoc, wsUrlFromGraphQLEndpoint } from '../dist/ws.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MCP_SERVER_PATH = path.resolve(__dirname, '..', 'dist', 'index.js');
const STATE_OUTPUT_PATH = path.resolve(__dirname, 'test-tag-visibility-state.json');

const BASE_URL = process.env.AFFINE_BASE_URL || 'http://localhost:3010';
const EMAIL = process.env.AFFINE_ADMIN_EMAIL || process.env.AFFINE_EMAIL || 'test@affine.local';
const PASSWORD = process.env.AFFINE_ADMIN_PASSWORD || process.env.AFFINE_PASSWORD;
if (!PASSWORD) throw new Error('AFFINE_ADMIN_PASSWORD env var required — run: . tests/generate-test-env.sh');
const TOOL_TIMEOUT_MS = Number(process.env.MCP_TOOL_TIMEOUT_MS || '60000');

function parseContent(result) {
  const text = result?.content?.[0]?.text;
  if (!text) return null;
  try { return JSON.parse(text); } catch { return text; }
}

async function archiveFixtureVersion(compose, { workspaceId, docId }) {
  if (!/^[0-9a-f-]{36}$/i.test(workspaceId) || !/^[\w-]{10}$/.test(docId)) {
    throw new Error('Invalid generated history fixture IDs');
  }
  const { cookie } = await acquireCredentials(BASE_URL, EMAIL, PASSWORD, { signal: AbortSignal.timeout(10_000) });
  const endpoint = new URL('/graphql', destructiveTestTarget.target).href;
  const socket = await connectWorkspaceSocket(wsUrlFromGraphQLEndpoint(endpoint), cookie);
  let version;
  try {
    await joinWorkspace(socket, workspaceId);
    version = await loadDoc(socket, workspaceId, docId);
  } finally {
    socket.disconnect();
  }
  const { missing, timestamp } = version;
  if (typeof missing !== 'string' || missing.length > 32_768 || !Number.isSafeInteger(timestamp) || timestamp <= 0) {
    throw new Error('AFFiNE did not return the original fixture version');
  }
  const snapshot = Buffer.from(missing, 'base64');
  if (snapshot.length <= 2) throw new Error('AFFiNE returned an empty original fixture version');
  const snapshotTime = new Date(timestamp).toISOString();
  // The newer native reader merges pending updates without saving history.
  // Archive the real original snapshot in the per-run database before editing.
  // The browser still exercises AFFiNE's history list, preview and recover APIs.
  const sql = `
    INSERT INTO snapshot_histories (workspace_id, guid, timestamp, blob, expired_at)
    SELECT :'workspace_id', :'doc_id', :'snapshot_time'::timestamptz,
           decode(:'snapshot_hex', 'hex'), now() + interval '1 day'
      WHERE EXISTS (SELECT 1 FROM snapshots WHERE workspace_id = :'workspace_id' AND guid = :'doc_id'
                    UNION ALL SELECT 1 FROM updates WHERE workspace_id = :'workspace_id' AND guid = :'doc_id')
    ON CONFLICT (workspace_id, guid, timestamp) DO NOTHING;
    SELECT EXISTS (
      SELECT 1 FROM snapshot_histories WHERE workspace_id = :'workspace_id' AND guid = :'doc_id'
        AND timestamp = :'snapshot_time'::timestamptz AND blob = decode(:'snapshot_hex', 'hex')
    );
  `;
  let persisted;
  try {
    persisted = execFileSync('docker', [
      ...compose, 'exec', '-T', 'postgres', 'sh', '-c',
      'exec psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -X -qAt -v ON_ERROR_STOP=1 ' +
        '-v workspace_id="$1" -v doc_id="$2" -v snapshot_time="$3" -v snapshot_hex="$4"',
      'archive-fixture', workspaceId, docId, snapshotTime, snapshot.toString('hex'),
    ], { input: sql, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 12_000 });
  } catch {
    throw new Error('The isolated database did not accept the original history fixture version');
  }
  if (persisted.trim() !== 't') throw new Error('The isolated database did not preserve the original fixture version');
  return snapshotTime;
}

async function main() {
  console.log('=== MCP Tag Visibility Regression Test ===');
  console.log(`Base URL: ${BASE_URL}`);
  console.log(`Email: ${EMAIL}`);
  console.log();

  const client = new Client({ name: 'affine-mcp-tag-visibility', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: 'node',
    args: [MCP_SERVER_PATH],
    cwd: path.resolve(__dirname, '..'),
    env: {
      AFFINE_BASE_URL: BASE_URL,
      AFFINE_EMAIL: EMAIL,
      AFFINE_PASSWORD: PASSWORD,
      AFFINE_LOGIN_AT_START: 'sync',
      XDG_CONFIG_HOME: testTempPath('tag-visibility-config'),
    },
    stderr: 'pipe',
  });

  transport.stderr?.on('data', chunk => {
    process.stderr.write(`[mcp-server] ${chunk}`);
  });

  await client.connect(transport);
  console.log('Connected to MCP server');

  const state = {
    baseUrl: BASE_URL,
    email: EMAIL,
    workspaceId: null,
    workspaceName: null,
    firstDocId: null,
    docId: null,
    docTitle: null,
    tag: null,
    historyBefore: 'Tag visibility regression verification',
    historyAfter: 'Text added after the original document version',
    createTagResult: null,
    addTagResult: null,
    readDocResult: null,
    listDocsByTagResult: null,
  };

  async function call(toolName, args = {}, timeout = TOOL_TIMEOUT_MS) {
    console.log(`  → ${toolName}(${JSON.stringify(args)})`);
    const result = await client.callTool(
      { name: toolName, arguments: args },
      undefined,
      { timeout },
    );

    if (result?.isError) {
      const errText = result?.content?.[0]?.text || 'Unknown MCP error';
      throw new Error(`${toolName} MCP error: ${errText}`);
    }

    const parsed = parseContent(result);
    if (parsed && typeof parsed === 'object' && parsed.error) {
      throw new Error(`${toolName} failed: ${parsed.error}`);
    }
    if (typeof parsed === 'string' && /^(GraphQL error:|Error:|MCP error)/i.test(parsed)) {
      throw new Error(`${toolName} failed: ${parsed}`);
    }
    console.log('    ✓ OK');
    return parsed;
  }

  try {
    const timestamp = testResourceName('run');
    state.workspaceName = `mcp-tag-visibility-${timestamp}`;
    state.docTitle = `MCP TAG VISIBILITY ${timestamp}`;
    state.tag = `guide-${timestamp}`;

    const ws = await call('create_workspace', { name: state.workspaceName });
    state.workspaceId = ws?.id;
    if (!state.workspaceId) throw new Error('create_workspace did not return workspace id');
    state.firstDocId = ws?.firstDocId;
    if (!state.firstDocId) throw new Error('create_workspace did not return firstDocId');

    const doc = await call('create_doc', {
      workspaceId: state.workspaceId,
      title: state.docTitle,
      content: state.historyBefore,
    });
    state.docId = doc?.docId;
    if (!state.docId) throw new Error('create_doc did not return docId');

    state.createTagResult = await call('create_tag', {
      workspaceId: state.workspaceId,
      tag: state.tag,
    });

    state.addTagResult = await call('add_tag_to_doc', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      tag: state.tag,
    });

    state.readDocResult = await call('read_doc', {
      workspaceId: state.workspaceId,
      docId: state.docId,
    });

    state.listDocsByTagResult = await call('list_docs_by_tag', {
      workspaceId: state.workspaceId,
      tag: state.tag,
    });

    const readTags = Array.isArray(state.readDocResult?.tags) ? state.readDocResult.tags : [];
    if (!readTags.includes(state.tag)) {
      throw new Error(`read_doc tags did not include expected tag "${state.tag}". got: ${JSON.stringify(readTags)}`);
    }
    const totalDocs = Number(state.listDocsByTagResult?.totalDocs || 0);
    if (totalDocs < 1) {
      throw new Error(`list_docs_by_tag totalDocs expected >= 1, got ${totalDocs}`);
    }

    const docScope = { workspaceId: state.workspaceId, docId: state.docId };
    const archive = process.env.AFFINE_REVISION !== '0.27.4' && process.env.AFFINE_E2E_OFFICIAL_MCP === '1'
      && resolveIsolatedComposeGateway(destructiveTestTarget, testRunId);
    const archivedAt = archive && await archiveFixtureVersion(archive, docScope);
    const { blockId } = await call('append_block', { ...docScope, type: 'paragraph', text: state.historyAfter });
    if (!blockId) throw new Error('append_block did not return the history fixture block ID');
    const updated = await call('read_doc', { ...docScope, blockIds: [blockId] });
    if (!JSON.stringify(updated?.blocks ?? []).includes(state.historyAfter)) {
      throw new Error('The current document did not contain the appended history fixture text');
    }
    let historyReady = false;
    const attempts = archivedAt ? 1 : 8;
    for (let attempt = 0; attempt < attempts; attempt++) {
      const histories = await call('list_histories', {
        workspaceId: state.workspaceId, guid: state.docId, take: 1,
      }, Math.min(5_000, TOOL_TIMEOUT_MS));
      if (Array.isArray(histories) && Number.isFinite(Date.parse(histories[0]?.timestamp))
        && (!archivedAt || Date.parse(histories[0].timestamp) === Date.parse(archivedAt))) {
        historyReady = true;
        break;
      }
      if (attempt + 1 < attempts) await delay(500);
    }
    if (!historyReady) throw new Error('AFFiNE did not persist a restorable history entry for the fixture document');

    fs.writeFileSync(STATE_OUTPUT_PATH, JSON.stringify(state, null, 2));
    console.log();
    console.log(`State written to: ${STATE_OUTPUT_PATH}`);
    console.log();
    console.log('=== Tag visibility MCP setup passed ===');
  } catch (err) {
    console.error();
    console.error(`FAILED: ${err.message}`);
    fs.writeFileSync(STATE_OUTPUT_PATH, JSON.stringify({ ...state, error: err.message }, null, 2));
    process.exit(1);
  } finally {
    await transport.close();
  }
}

main().catch(err => {
  console.error('Test runner error:', err);
  process.exit(1);
});
