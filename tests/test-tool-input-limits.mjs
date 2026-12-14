#!/usr/bin/env node
import { testTempPath } from './require-destructive-test-safety.mjs';

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const projectDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let backendRequests = 0;
const backend = createServer((_request, response) => {
  backendRequests++;
  response.writeHead(500).end('The input-limit test must not access AFFiNE.');
});
backend.on('upgrade', (_request, socket) => { backendRequests++; socket.destroy(); });
await new Promise((resolve, reject) => {
  backend.once('error', reject);
  backend.listen(0, '127.0.0.1', resolve);
});
const client = new Client({ name: 'production-input-limit-test', version: '1.0.0' });
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [path.join(projectDir, 'dist', 'index.js')],
  cwd: projectDir,
  env: {
    ...process.env,
    MCP_TRANSPORT: 'stdio',
    AFFINE_BASE_URL: `http://127.0.0.1:${backend.address().port}`,
    AFFINE_API_TOKEN: 'input-limit-test-token',
    AFFINE_COOKIE: '',
    AFFINE_EMAIL: '',
    AFFINE_PASSWORD: '',
    AFFINE_LOGIN_AT_START: '',
    AFFINE_WORKSPACE_ID: '',
    AFFINE_TOOL_PROFILE: 'full',
    AFFINE_DISABLED_GROUPS: '',
    AFFINE_DISABLED_TOOLS: '',
    AFFINE_MCP_AUTH_MODE: 'bearer',
    AFFINE_HEADERS_JSON: '',
    XDG_CONFIG_HOME: testTempPath('production-tool-input-limits'),
  },
  stderr: 'pipe',
});
let diagnostics = '';
transport.stderr?.on('data', chunk => { diagnostics += chunk; });
const textOf = result => result.content.filter(item => item.type === 'text').map(item => item.text).join('\n');
const call = (name, args = {}) => client.callTool({ name, arguments: args }, undefined, { timeout: 10_000 });
const ceilingMessage = /maximum of 20000 elements/;

async function checkEveryTool() {
  const manifest = JSON.parse(readFileSync(path.join(projectDir, 'tool-manifest.json'), 'utf8')).tools;
  for (const profile of ['full', 'read_only']) {
    const probe = new Client({ name: 'input-boundary-matrix', version: '1.0.0' });
    const connection = new StdioClientTransport({
      command: process.execPath, cwd: projectDir, args: ['dist/index.js'], stderr: 'pipe',
      env: {
        XDG_CONFIG_HOME: testTempPath('tool-boundary-' + profile),
        AFFINE_BASE_URL: `http://127.0.0.1:${backend.address().port}`,
        AFFINE_WORKSPACE_ID: 'fixture', AFFINE_MCP_MODE: 'hybrid', AFFINE_TOOL_PROFILE: profile,
        AFFINE_NATIVE_MCP_TOKEN: 'aff_mcp_v1.fixture.boundary', AFFINE_API_TOKEN: 'fixture.boundary',
      },
    });
    connection.stderr?.on('data', chunk => { diagnostics += chunk; });
    // Ask the server directly so client-side tool caching cannot mask a missing guard.
    const invoke = (name, args = {}) => probe.request({
      method: 'tools/call', params: { name, arguments: args },
    }, CallToolResultSchema, { timeout: 5000 });
    try {
      await probe.connect(connection);
      const { tools } = await probe.listTools();
      const visible = new Set(tools.map(tool => tool.name));
      if (profile === 'full') {
        assert.deepEqual([...visible].sort(), [...manifest].sort());
        const oversized = { unused: Array(20_000).fill(null) };
        let required = 0;
        for (const tool of tools) {
          const result = await invoke(tool.name, oversized);
          assert.equal(result.isError, true, tool.name);
          assert.match(textOf(result), ceilingMessage, tool.name);
          if (tool.inputSchema.required?.length) {
            const missing = await invoke(tool.name);
            assert.equal(missing.isError, true, tool.name);
            assert.match(textOf(missing), /invalid (arguments|params|input)/i, tool.name);
            required++;
          }
        }
        console.log(`Checked oversized input for ${tools.length} tools and omitted arguments for ${required}.`);
      } else {
        const hidden = manifest.filter(name => !visible.has(name));
        assert.ok(hidden.includes('delete_doc'));
        for (const name of hidden) {
          const result = await invoke(name).catch(error => ({ isError: true, content: [{ type: 'text', text: error.message }] }));
          assert.equal(result.isError, true, name);
          assert.match(textOf(result), /unknown tool|not found|not available|disabled|access_denied/i, name);
        }
        console.log(`Checked direct calls to ${hidden.length} hidden tools in read_only.`);
      }
      assert.ok(!(await invoke('get_capabilities')).isError);
      assert.equal(backendRequests, 0);
    } finally {
      await probe.close();
    }
  }
}

try {
  // Launch the actual production entrypoint/buildServer. A separate dummy
  // McpServer would miss an omitted option in the shipped server factory.
  await client.connect(transport);
  const tools = (await client.listTools()).tools;
  assert.ok(tools.some(tool => tool.name === 'create_mindmap'));
  assert.ok(tools.some(tool => tool.name === 'add_database_rows'));

  // Two object members plus 19,998 array entries make exactly 20,000.
  // The capability schema strips this unknown field before the handler, so
  // its size exercises raw-input accounting.
  const boundary = await call('get_capabilities', { unused: { nested: Array(19_998).fill(null) } });
  assert.ok(!boundary.isError, textOf(boundary));
  const oversized = await call('get_capabilities', { unused: { nested: Array(19_999).fill(null) } });
  assert.equal(oversized.isError, true, 'oversized unknown nested input must reject before the local handler');
  assert.match(textOf(oversized), ceilingMessage, 'oversized unknown nested fields must not disappear during schema parsing');

  const invalidView = await call('get_capabilities', { view: 'brief' });
  assert.equal(invalidView.isError, true, 'get_capabilities rejects unknown views');
  assert.match(textOf(invalidView), /view/);

  // The same invalid known field normally reaches its text refinement. Adding
  // unknown oversized input must reject earlier, before that validation path.
  const invalid = await call('create_mindmap', { docId: 'doc', text: ' ' });
  assert.equal(invalid.isError, true);
  assert.match(textOf(invalid), /text must not be blank/);
  const costlyInvalid = await call('create_mindmap', {
    docId: 'doc', text: ' ', unused: { nested: Array(20_001).fill({ extra: true }) },
  });
  assert.equal(costlyInvalid.isError, true);
  assert.match(textOf(costlyInvalid), ceilingMessage);
  assert.doesNotMatch(textOf(costlyInvalid), /text must not be blank/);

  // These representative maximum-size payloads must pass the cost guard AND
  // their real tool schemas. Missing workspace is a deliberate handler-level
  // stop before authentication/socket work; it keeps this a no-AFFiNE test.
  const representativeCalls = [
    ['add_surface_elements', {
      docId: 'doc',
      elements: Array.from({ length: 200 }, (_, index) => ({
        type: 'shape', x: index * 100, y: 0, width: 100, height: 60,
        shapeType: 'rect', text: `Shape ${index}`, filled: true, strokeWidth: 2,
      })),
    }],
    ['add_database_rows', {
      docId: 'doc', databaseBlockId: 'database',
      rows: Array.from({ length: 200 }, (_, row) => ({
        cells: Object.fromEntries(Array.from({ length: 50 }, (_, column) => [`Column ${column}`, `Row ${row}`])),
      })),
    }],
    ['append_block', {
      docId: 'doc', type: 'table', rows: 20, columns: 20,
      tableCellDeltas: Array.from({ length: 20 }, () => Array.from({ length: 20 }, () =>
        Array.from({ length: 10 }, () => ({ insert: 'rich text', attributes: { bold: true } })))),
    }],
    ['create_mindmap', {
      docId: 'doc', text: 'Root', children: Array.from({ length: 499 }, (_, index) => ({ text: `Node ${index}` })),
    }],
  ];
  for (const [name, args] of representativeCalls) {
    const result = await call(name, args);
    assert.equal(result.isError, true, `${name} must stop at the missing-workspace handler guard`);
    assert.match(textOf(result), /workspaceId is required/, `${name}: ${textOf(result)}`);
    assert.doesNotMatch(textOf(result), ceilingMessage, `${name}: ordinary large requests must remain usable`);
  }

  await checkEveryTool();
  const recovered = await call('get_capabilities');
  assert.ok(!recovered.isError, 'the same production client must remain usable after rejected calls');
  await client.ping();
  assert.equal(backendRequests, 0, 'input checks must never query or open a socket to the AFFiNE backend');
  console.log('PASS: production MCP input ceiling before validation/handlers, inclusive boundary, large payload compatibility and client recovery');
} catch (error) {
  error.message += `\nProduction server diagnostics:\n${diagnostics}`;
  throw error;
} finally {
  await client.close();
  await transport.close();
  await new Promise(resolve => backend.close(resolve));
}
