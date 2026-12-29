#!/usr/bin/env node
import { testResourceName, testTempPath } from './require-destructive-test-safety.mjs';

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import * as Y from 'yjs';

import { acquireCredentials } from './acquire-credentials.mjs';
import { connectWorkspaceSocket, joinWorkspace, loadDoc, wsUrlFromGraphQLEndpoint } from '../dist/ws.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MCP_SERVER_PATH = path.resolve(__dirname, '..', 'dist', 'index.js');
const STATE_OUTPUT_PATH = path.resolve(__dirname, 'test-block-editing-state.json');

const BASE_URL = process.env.AFFINE_BASE_URL || 'http://localhost:3010';
const EMAIL = process.env.AFFINE_ADMIN_EMAIL || process.env.AFFINE_EMAIL || 'test@affine.local';
const PASSWORD = process.env.AFFINE_ADMIN_PASSWORD || process.env.AFFINE_PASSWORD;
if (!PASSWORD) throw new Error('AFFINE_ADMIN_PASSWORD env var required — run: . tests/generate-test-env.sh');
const TOOL_TIMEOUT_MS = Number(process.env.MCP_TOOL_TIMEOUT_MS || '60000');

function parseContent(result) {
  const value = result?.content?.[0]?.text;
  if (!value) return null;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function expectEqual(actual, expected, message) {
  if (actual !== expected) {
    throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

function expectTruthy(value, message) {
  if (!value) {
    throw new Error(`${message}: expected truthy value, got ${JSON.stringify(value)}`);
  }
}

async function readWorkspacePageUpdatedDate(workspaceId, docId, expectedCreator) {
  const { cookie } = await acquireCredentials(BASE_URL, EMAIL, PASSWORD);
  const socket = await connectWorkspaceSocket(
    wsUrlFromGraphQLEndpoint(`${BASE_URL.replace(/\/+$/, '')}/graphql`),
    cookie,
  );
  try {
    await joinWorkspace(socket, workspaceId);
    // Inspect the wire document before opening the UI, which can migrate properties.
    const propertiesSnapshot = await loadDoc(socket, workspaceId, `db$${workspaceId}$docProperties`);
    assert.equal(typeof propertiesSnapshot.missing, 'string', 'workspace-scoped docProperties exists');
    const properties = new Y.Doc();
    try {
      Y.applyUpdate(properties, Buffer.from(propertiesSnapshot.missing, 'base64'));
      const record = properties.getMap(docId);
      assert.equal(record.get('id'), docId, 'creator record uses the page id');
      assert.equal(record.get('createdBy'), expectedCreator, 'creator is the authenticated AFFiNE user');
    } finally {
      properties.destroy();
    }
    const snapshot = await loadDoc(socket, workspaceId, workspaceId);
    if (typeof snapshot.missing !== 'string') {
      throw new Error(`Workspace root metadata was not available for ${workspaceId}`);
    }

    const workspaceDoc = new Y.Doc();
    try {
      Y.applyUpdate(workspaceDoc, Buffer.from(snapshot.missing, 'base64'));
      const pages = workspaceDoc.getMap('meta').get('pages');
      if (!(pages instanceof Y.Array)) {
        throw new Error(`Workspace ${workspaceId} has no root meta.pages array`);
      }
      const page = pages.toArray().find(entry => entry instanceof Y.Map && entry.get('id') === docId);
      const updatedDate = page instanceof Y.Map ? page.get('updatedDate') : undefined;
      if (typeof updatedDate !== 'number' || !Number.isFinite(updatedDate) || updatedDate <= 0) {
        throw new Error(`Document ${docId} has no valid root meta.pages[].updatedDate`);
      }
      return updatedDate;
    } finally {
      workspaceDoc.destroy();
    }
  } finally {
    socket.disconnect();
  }
}

function assertDerivedParentIds(readDocPayload) {
  const blocks = Array.isArray(readDocPayload?.blocks) ? readDocPayload.blocks : [];
  const expectedParents = new Map();
  for (const parent of blocks) {
    for (const childId of parent?.childIds || []) {
      expectedParents.set(childId, parent.id);
    }
  }
  for (const block of blocks) {
    const expectedParentId = expectedParents.get(block.id) ?? null;
    expectEqual(block.parentId, expectedParentId, `read_doc parentId for ${block.id}`);
  }
}

async function main() {
  console.log('=== Block Editing Integration Test ===');
  console.log(`Base URL: ${BASE_URL}`);
  console.log();

  const state = {
    baseUrl: BASE_URL,
    email: EMAIL,
    workspaceId: null,
    docId: null,
    documentTitle: 'Block Editing E2E',
    updatedDate: null,
    creatorId: null,
    creatorName: null,
    inboxHeadingBlockId: null,
    taskBlockId: null,
    quoteBlockId: null,
    codeBlockId: null,
    htmlCodeBlockId: null,
    tableBlockId: null,
    calloutBlockId: null,
    calloutIcon: '🧪',
    referenceBlockId: null,
    referenceTableBlockId: null,
    referenceTargetTitle: 'Linked Page Reference Target',
    emptyTableBlockId: null,
    emptyOverrideTableBlockId: null,
    taskText: 'Ship the verified release',
    oldTaskText: 'Ship the draft release',
    inboxHeadingText: 'Inbox priority',
    quoteText: 'Review the highlighted contract',
    codeText: 'const status = "highlighted";',
    coloredSegment: 'priority',
    highlightedSegment: 'verified',
    doneHeadingText: 'Done',
    deletedText: 'Remove this temporary note',
    tableHeaderText: 'Updated Header',
    tableCellText: 'team.AI | GitLab',
    tableLinkUrl: 'https://gitlab.com',
    tableSiblingHeaderText: 'Keep header sibling',
    tableSiblingDataText: 'Keep data sibling',
    emptyTableFilledText: 'Filled after creation',
    tableCellDeltas: [
      { insert: 'team.AI', attributes: { code: true } },
      { insert: ' | ' },
      { insert: 'GitLab', attributes: { link: 'https://gitlab.com' } },
    ],
    inboxHeadingDeltas: [
      { insert: 'Inbox ' },
      { insert: 'priority', attributes: { color: 'var(--affine-text-highlight-foreground-blue)' } },
    ],
    oldTaskDeltas: [
      { insert: 'Ship the ' },
      { insert: 'draft', attributes: { background: 'var(--affine-text-highlight-yellow)' } },
      { insert: ' release' },
    ],
    taskDeltas: [
      { insert: 'Ship the ' },
      {
        insert: 'verified',
        attributes: {
          color: 'var(--affine-text-highlight-foreground-blue)',
          background: 'var(--affine-text-highlight-purple)',
        },
      },
      { insert: ' release' },
    ],
    quoteDeltas: [
      { insert: 'Review the ' },
      { insert: 'highlighted', attributes: { background: 'var(--affine-text-highlight-yellow)' } },
      { insert: ' contract' },
    ],
    codeDeltas: [
      { insert: 'const status = ' },
      { insert: '"highlighted"', attributes: { futureInlineAttribute: { version: 1 } } },
      { insert: ';' },
    ],
    deletedDeltas: [
      { insert: 'Remove this ' },
      { insert: 'temporary', attributes: { color: 'var(--affine-text-highlight-foreground-red)' } },
      { insert: ' note' },
    ],
  };
  const client = new Client({ name: 'affine-mcp-block-editing-test', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: 'node',
    args: [MCP_SERVER_PATH],
    cwd: path.resolve(__dirname, '..'),
    env: {
      AFFINE_BASE_URL: BASE_URL,
      AFFINE_EMAIL: EMAIL,
      AFFINE_PASSWORD: PASSWORD,
      AFFINE_LOGIN_AT_START: 'sync',
      XDG_CONFIG_HOME: testTempPath('block-editing-config'),
    },
    stderr: 'pipe',
  });
  transport.stderr?.on('data', chunk => process.stderr.write(`[mcp-server] ${chunk}`));

  async function call(toolName, args = {}) {
    console.log(`  → ${toolName}(${JSON.stringify(args)})`);
    const result = await client.callTool(
      { name: toolName, arguments: args },
      undefined,
      { timeout: TOOL_TIMEOUT_MS },
    );
    if (result?.isError) {
      throw new Error(`${toolName} MCP error: ${result?.content?.[0]?.text || 'unknown'}`);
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

  async function expectCallError(toolName, args, expectedMessage) {
    try {
      await call(toolName, args);
    } catch (error) {
      if (!expectedMessage.test(error.message)) {
        throw error;
      }
      console.log('    ✓ Rejected as expected');
      return;
    }
    throw new Error(`${toolName} unexpectedly succeeded`);
  }

  try {
    await client.connect(transport);

    const user = await call('current_user');
    state.creatorId = user.id;
    state.creatorName = user.name;
    expectTruthy(state.creatorId, 'authenticated user id');

    const workspace = await call('create_workspace', { name: testResourceName('block-editing') });
    state.workspaceId = workspace?.id || workspace?.workspaceId;
    expectTruthy(state.workspaceId, 'create_workspace id');
    await readWorkspacePageUpdatedDate(state.workspaceId, workspace.firstDocId, state.creatorId);

    const document = await call('create_doc', {
      workspaceId: state.workspaceId,
      title: state.documentTitle,
      content: '',
    });
    state.docId = document?.docId;
    expectTruthy(state.docId, 'create_doc docId');
    await readWorkspacePageUpdatedDate(state.workspaceId, state.docId, state.creatorId);

    // All creation paths must populate the same native creator record.
    for (const [tool, input] of [
      ['create_doc_from_markdown', { title: 'Creator Markdown', markdown: '# Authored through MCP' }],
      ['create_semantic_page', { title: 'Creator Semantic', sections: [{ title: 'Summary', paragraphs: ['Authored through MCP'] }] }],
      ['instantiate_template_native', { title: 'Creator Native Template', templateDocId: state.docId }],
    ]) {
      const created = await call(tool, { workspaceId: state.workspaceId, ...input });
      expectTruthy(created.docId, `${tool} docId`);
      await readWorkspacePageUpdatedDate(state.workspaceId, created.docId, state.creatorId);
    }

    const referenceTarget = await call('create_doc', {
      workspaceId: state.workspaceId,
      title: state.referenceTargetTitle,
      content: '',
    });
    expectTruthy(referenceTarget?.docId, 'LinkedPage reference target doc id');
    const referenceAttributes = { reference: { type: 'LinkedPage', pageId: referenceTarget.docId } };
    const appendedReferenceDeltas = [
      { insert: 'Mention ' },
      { insert: ' ', attributes: referenceAttributes },
      { insert: ' from append_block.' },
    ];
    const updatedReferenceDeltas = [
      { insert: 'See ' },
      { insert: ' ', attributes: referenceAttributes },
      { insert: ' in the editor.' },
    ];
    const appendedReferenceCellDeltas = [
      { insert: ' ', attributes: referenceAttributes },
      { insert: ' appended' },
    ];
    const updatedReferenceCellDeltas = [
      { insert: ' ', attributes: referenceAttributes },
      { insert: ' updated' },
    ];

    const referenceBlock = await call('append_block', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      type: 'paragraph',
      text: appendedReferenceDeltas,
    });
    state.referenceBlockId = referenceBlock?.blockId;
    expectTruthy(state.referenceBlockId, 'append_block LinkedPage paragraph id');
    await call('update_block', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      blockId: state.referenceBlockId,
      text: updatedReferenceDeltas,
    });
    const legacyReferenceUpdate = await call('update_block', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      blockId: state.referenceBlockId,
      text: [
        { insert: 'See ' },
        { insert: '\u200B', attributes: referenceAttributes },
        { insert: ' in the editor.' },
      ],
    });
    assert.deepEqual(
      legacyReferenceUpdate?.block?.deltas,
      updatedReferenceDeltas,
      'update_block normalizes the exact legacy zero-width LinkedPage sentinel',
    );

    const documentScope = { workspaceId: state.workspaceId, docId: state.docId };
    const textEditDeltas = [
      { insert: '유지되는 굵은 글자', attributes: { bold: true } },
      { insert: ' 초안 ' },
      { insert: ' ', attributes: referenceAttributes },
      { insert: ' and an italic ending.', attributes: { italic: true } },
    ];
    const editTarget = await call('append_block', {
      ...documentScope,
      type: 'paragraph',
      text: textEditDeltas,
    });
    expectTruthy(editTarget.blockId, 'editable rich-text paragraph ID');
    const editScope = { ...documentScope, blockIds: [editTarget.blockId] };
    const beforeTextEdit = await call('read_doc', editScope);
    assert.match(beforeTextEdit.revision, /^[a-f\d]{64}$/);
    assert.deepEqual(beforeTextEdit.blocks[0].deltas, textEditDeltas);

    const textEdit = await call('edit_block_text', {
      ...documentScope,
      blockId: editTarget.blockId,
      expectedRevision: beforeTextEdit.revision,
      edits: [{ old_str: '초안', new_str: '최종본' }],
    });
    assert.equal(textEdit.updated, true);
    assert.equal(textEdit.blockId, editTarget.blockId);
    assert.notEqual(textEdit.revision, beforeTextEdit.revision);

    const afterTextEdit = await call('read_doc', editScope);
    const expectedTextEditDeltas = textEditDeltas.with(1, { insert: ' 최종본 ' });
    assert.equal(afterTextEdit.revision, textEdit.revision);
    assert.deepEqual(afterTextEdit.blocks[0].deltas, expectedTextEditDeltas,
      'the saved text edit preserves surrounding formatting and the native page link');

    await expectCallError('edit_block_text', {
      ...documentScope,
      blockId: editTarget.blockId,
      expectedRevision: beforeTextEdit.revision,
      edits: [{ old_str: '최종본', new_str: 'stale write' }],
    }, /STALE_DOCUMENT_REVISION/);
    const afterStaleTextEdit = await call('read_doc', editScope);
    assert.equal(afterStaleTextEdit.revision, textEdit.revision);
    assert.deepEqual(afterStaleTextEdit.blocks[0].deltas, expectedTextEditDeltas);

    const searchScope = {
      workspaceId: state.workspaceId,
      mode: 'scan',
      docIds: [state.docId],
      kinds: ['block'],
    };
    const editedTextSearch = await call('search_workspace', { ...searchScope, query: '최종본' });
    assert.equal(editedTextSearch.coverage.scope, 'selected_documents');
    assert.equal(editedTextSearch.coverage.scannedDocuments, 1);
    assert.deepEqual(editedTextSearch.results.map(hit => [hit.docId, hit.locator.blockId]), [
      [state.docId, editTarget.blockId],
    ]);
    assert.match(editedTextSearch.results[0].snippet, /최종본/);
    const oldTextSearch = await call('search_workspace', { ...searchScope, query: '초안' });
    assert.equal(oldTextSearch.coverage.scannedDocuments, 1);
    assert.deepEqual(oldTextSearch.results, [], 'the replaced text is absent from a fresh selected-document scan');

    const referenceTable = await call('append_block', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      type: 'table',
      rows: 2,
      columns: 1,
      tableData: [['Reference'], ['fallback']],
      tableCellDeltas: [[[{ insert: 'Reference' }]], [appendedReferenceCellDeltas]],
    });
    state.referenceTableBlockId = referenceTable?.blockId;
    expectTruthy(state.referenceTableBlockId, 'append_block LinkedPage table id');
    await call('update_table_cell', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      blockId: state.referenceTableBlockId,
      row: 1,
      column: 0,
      text: updatedReferenceCellDeltas,
    });

    const beforeRejectedAppend = await call('read_doc', {
      workspaceId: state.workspaceId,
      docId: state.docId,
    });
    const blockIdsBeforeRejectedAppend = beforeRejectedAppend.blocks.map(block => block.id).sort();
    await expectCallError('append_block', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      type: 'paragraph',
      text: [{ insert: 'Component register', attributes: referenceAttributes }],
    }, /native reference sentinel/);
    await expectCallError('append_block', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      type: 'table',
      rows: 1,
      columns: 1,
      tableData: [['fallback']],
      tableCellDeltas: [[[{ insert: 'Component register', attributes: referenceAttributes }]]],
    }, /native reference sentinel/);
    const afterRejectedAppend = await call('read_doc', {
      workspaceId: state.workspaceId,
      docId: state.docId,
    });
    assert.deepEqual(
      afterRejectedAppend.blocks.map(block => block.id).sort(),
      blockIdsBeforeRejectedAppend,
      'rejected append_block text and tableCellDeltas do not add document blocks',
    );

    const inboxHeading = await call('append_block', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      type: 'heading',
      level: 2,
      text: state.inboxHeadingDeltas,
    });
    state.inboxHeadingBlockId = inboxHeading?.blockId;
    expectTruthy(state.inboxHeadingBlockId, 'append_block rich-text heading id');
    const task = await call('append_block', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      type: 'list',
      style: 'bulleted',
      text: state.oldTaskDeltas,
    });
    state.taskBlockId = task?.blockId;
    expectTruthy(state.taskBlockId, 'append_block task id');

    const quote = await call('append_block', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      type: 'quote',
      text: state.quoteDeltas,
    });
    state.quoteBlockId = quote?.blockId;
    expectTruthy(state.quoteBlockId, 'append_block rich-text quote id');

    const code = await call('append_block', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      type: 'code',
      text: state.codeDeltas,
    });
    state.codeBlockId = code?.blockId;
    expectTruthy(state.codeBlockId, 'append_block rich-text code id');

    const htmlCode = await call('append_block', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      type: 'code',
      language: 'html',
      preview: true,
      text: '<p>Rendered diagram</p>',
    });
    state.htmlCodeBlockId = htmlCode?.blockId;
    expectTruthy(state.htmlCodeBlockId, 'append_block html code id');
    await expectCallError('append_block', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      type: 'paragraph',
      preview: true,
      text: 'not code',
    }, /'preview' field can only be used with type='code'/);
    const codeBlocks = (await call('read_doc', {
      workspaceId: state.workspaceId,
      docId: state.docId,
    }))?.blocks ?? [];
    expectEqual(codeBlocks.find(block => block.id === state.htmlCodeBlockId)?.preview, true, 'read_doc returns code preview state');
    expectEqual(codeBlocks.find(block => block.id === state.codeBlockId)?.preview, null, 'append_block without preview leaves preview unset');

    const codeUpdate = await call('update_block', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      blockId: state.htmlCodeBlockId,
      language: 'SVG',
      preview: false,
    });
    assert.deepEqual(codeUpdate?.changed, ['language', 'preview'], 'update_block changes code language and preview');
    expectEqual(codeUpdate?.previous?.preview, true, 'update_block previous preview state');
    expectEqual(codeUpdate?.block?.language, 'svg', 'update_block normalizes code language');
    expectEqual(codeUpdate?.block?.preview, false, 'update_block code preview state');
    expectEqual(codeUpdate?.block?.text, '<p>Rendered diagram</p>', 'update_block preserves code text');
    const codeTextUpdate = await call('update_block', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      blockId: state.htmlCodeBlockId,
      text: '<p>Updated diagram</p>',
    });
    expectEqual(codeTextUpdate?.block?.language, 'svg', 'update_block preserves omitted code language');
    expectEqual(codeTextUpdate?.block?.preview, false, 'update_block preserves omitted code preview');
    await expectCallError('update_block', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      blockId: state.quoteBlockId,
      preview: true,
    }, /'preview' field can only be used with a code block/);
    await expectCallError('update_block', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      blockId: state.quoteBlockId,
      language: 'html',
    }, /'language' field can only be used with a code block/);

    const table = await call('append_block', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      type: 'table',
      rows: 2,
      columns: 2,
      tableData: [
        ['Original Header', state.tableSiblingHeaderText],
        ['Original data', state.tableSiblingDataText],
      ],
    });
    state.tableBlockId = table?.blockId;
    expectTruthy(state.tableBlockId, 'append_block 2x2 table id');

    const emptyTable = await call('append_block', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      type: 'table',
      rows: 2,
      columns: 2,
    });
    state.emptyTableBlockId = emptyTable?.blockId;
    expectTruthy(state.emptyTableBlockId, 'append_block empty table id');
    expectEqual(emptyTable?.appended, true, 'append_block empty table still succeeds');
    expectTruthy(
      emptyTable?.warnings?.some(warning => warning.includes(state.emptyTableBlockId)),
      'append_block empty table warns about the missing cell content',
    );
    expectTruthy(
      emptyTable?.warnings?.some(warning => warning.includes('update_table_cell')),
      'append_block empty table warning names update_table_cell',
    );
    expectTruthy(
      table?.warnings === undefined,
      'append_block does not warn when tableData is supplied',
    );

    const emptyOverrideTable = await call('append_block', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      type: 'table',
      rows: 1,
      columns: 1,
      tableData: [['fallback text']],
      tableCellDeltas: [[[]]],
    });
    state.emptyOverrideTableBlockId = emptyOverrideTable?.blockId;
    expectTruthy(state.emptyOverrideTableBlockId, 'append_block empty table delta override id');

    const emptyDivider = await call('append_block', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      type: 'divider',
      text: [{ insert: '' }],
    });
    expectTruthy(emptyDivider?.blockId, 'append_block empty rich-text divider id');
    await expectCallError('append_block', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      type: 'divider',
      text: [{ insert: 'not empty' }],
    }, /do not accept text/);

    const doneHeading = await call('append_block', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      type: 'heading',
      level: 2,
      text: state.doneHeadingText,
    });
    expectTruthy(doneHeading?.blockId, 'append_block done heading id');

    const temporary = await call('append_block', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      type: 'paragraph',
      text: state.deletedDeltas,
    });
    expectTruthy(temporary?.blockId, 'append_block temporary id');

    const destinationNote = await call('append_block', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      type: 'note',
    });
    expectTruthy(destinationNote?.blockId, 'append_block destination note id');
    const destinationAnchor = await call('append_block', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      type: 'paragraph',
      text: 'Destination anchor',
      placement: { parentId: destinationNote.blockId },
    });
    expectTruthy(destinationAnchor?.blockId, 'append_block destination anchor id');

    const checked = await call('update_block', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      blockId: state.taskBlockId,
      style: 'todo',
      checked: true,
    });
    expectEqual(checked?.blockId, state.taskBlockId, 'update_block checked id');
    expectEqual(checked?.block?.text, state.oldTaskText, 'update_block preserves omitted text');
    assert.deepEqual(checked?.block?.deltas, state.oldTaskDeltas, 'update_block preserves omitted text deltas');
    expectEqual(checked?.block?.type, 'todo', 'update_block list style');
    expectEqual(checked?.block?.checked, true, 'update_block checked state');

    const renamed = await call('update_block', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      blockId: state.taskBlockId,
      text: state.taskDeltas,
    });
    expectEqual(renamed?.blockId, state.taskBlockId, 'update_block text id');
    expectEqual(renamed?.block?.text, state.taskText, 'update_block text');
    assert.deepEqual(renamed?.previous?.deltas, state.oldTaskDeltas, 'update_block previous text deltas');
    assert.deepEqual(renamed?.block?.deltas, state.taskDeltas, 'update_block replacement text deltas');
    expectEqual(renamed?.block?.checked, true, 'update_block preserves omitted checked state');

    const unchangedDeltas = await call('update_block', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      blockId: state.taskBlockId,
      text: state.taskDeltas,
    });
    expectEqual(unchangedDeltas?.updated, false, 'update_block identical deltas no-op');
    assert.deepEqual(unchangedDeltas?.changed, [], 'update_block identical deltas changed fields');

    const unchangedPlainText = await call('update_block', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      blockId: state.taskBlockId,
      text: state.taskText,
    });
    expectEqual(unchangedPlainText?.updated, false, 'update_block identical plain text no-op');
    assert.deepEqual(unchangedPlainText?.block?.deltas, state.taskDeltas, 'plain-text no-op preserves existing attributes');

    const updatedHeader = await call('update_table_cell', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      blockId: state.tableBlockId,
      row: 0,
      column: 0,
      text: state.tableHeaderText,
    });
    expectEqual(updatedHeader?.updated, true, 'update_table_cell header changed');
    expectEqual(updatedHeader?.row, 0, 'update_table_cell header row');
    expectEqual(updatedHeader?.column, 0, 'update_table_cell header column');
    expectEqual(updatedHeader?.previous?.text, 'Original Header', 'update_table_cell header previous text');
    assert.deepEqual(
      updatedHeader?.previous?.deltas,
      [{ insert: 'Original Header', attributes: { bold: true } }],
      'update_table_cell header previous deltas',
    );
    expectEqual(updatedHeader?.cell?.text, state.tableHeaderText, 'update_table_cell header current text');
    assert.deepEqual(
      updatedHeader?.cell?.deltas,
      [{ insert: state.tableHeaderText, attributes: { bold: true } }],
      'update_table_cell header remains bold',
    );

    const updatedCell = await call('update_table_cell', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      blockId: state.tableBlockId,
      row: 1,
      column: 0,
      text: state.tableCellDeltas,
    });
    expectEqual(updatedCell?.updated, true, 'update_table_cell rich-text cell changed');
    expectEqual(updatedCell?.previous?.text, 'Original data', 'update_table_cell cell previous text');
    expectEqual(updatedCell?.cell?.text, state.tableCellText, 'update_table_cell cell current text');
    assert.deepEqual(updatedCell?.cell?.deltas, state.tableCellDeltas, 'update_table_cell cell deltas');

    const unchangedCellDeltas = await call('update_table_cell', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      blockId: state.tableBlockId,
      row: 1,
      column: 0,
      text: state.tableCellDeltas,
    });
    expectEqual(unchangedCellDeltas?.updated, false, 'update_table_cell identical deltas no-op');
    assert.deepEqual(unchangedCellDeltas?.cell?.deltas, state.tableCellDeltas, 'table delta no-op preserves attributes');

    const unchangedHeaderText = await call('update_table_cell', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      blockId: state.tableBlockId,
      row: 0,
      column: 0,
      text: state.tableHeaderText,
    });
    expectEqual(unchangedHeaderText?.updated, false, 'update_table_cell identical plain text no-op');
    assert.deepEqual(
      unchangedHeaderText?.cell?.deltas,
      [{ insert: state.tableHeaderText, attributes: { bold: true } }],
      'table plain-text no-op preserves header bold',
    );

    const growingTable = await call('append_block', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      type: 'table',
      rows: 2,
      columns: 2,
      tableData: [['Header A', 'Header B'], ['Original A', 'Original B']],
    });
    const growingTableParams = {
      workspaceId: state.workspaceId, docId: state.docId, blockId: growingTable.blockId,
    };
    await call('update_table_column_widths', { ...growingTableParams, widths: [240, null] });
    const beforeGrowth = await call('read_doc', { workspaceId: state.workspaceId, docId: state.docId });
    const originalTable = beforeGrowth.blocks.find(block => block.id === growingTable.blockId);
    const appendedRows = Array.from({ length: 23 }, (_, index) => [`Added ${index}`, `Value ${index}`]);
    const appended = await call('add_table_rows', { ...growingTableParams, rows: appendedRows });
    expectEqual(appended.added, 23, 'add_table_rows appends all rows');
    expectEqual(appended.blockId, growingTable.blockId, 'add_table_rows returns the table id');
    expectEqual(appended.index, 2, 'add_table_rows defaults to the end');
    expectEqual(appended.rowCount, 25, 'add_table_rows grows past 20 rows');
    expectEqual(appended.columnCount, 2, 'add_table_rows keeps the column count');
    expectEqual(appended.rowIds.length, 23, 'add_table_rows returns all new ids');
    expectEqual(new Set(appended.rowIds).size, 23, 'add_table_rows returns unique ids');
    expectEqual(typeof appended.revision, 'string', 'add_table_rows returns the document revision');

    const middleCellDeltas = [{ insert: 'Middle rich', attributes: { italic: true, color: '#123456' } }];
    const inserted = await call('add_table_rows', {
      ...growingTableParams,
      index: 12,
      rows: [[middleCellDeltas, 'Middle value'], ['', []]],
    });
    expectEqual(inserted.index, 12, 'add_table_rows returns the insertion index');
    expectEqual(inserted.added, 2, 'add_table_rows inserts both rows');
    expectEqual(inserted.rowCount, 27, 'add_table_rows returns the final count');
    expectEqual(inserted.columnCount, 2, 'add_table_rows insertion keeps columns');
    expectEqual(inserted.rowIds.length, 2, 'add_table_rows returns inserted ids');
    expectEqual(new Set([...appended.rowIds, ...inserted.rowIds]).size, 25, 'inserted ids are new');

    const expectedRows = [...originalTable.tableData, ...appendedRows];
    expectedRows.splice(12, 0, ['Middle rich', 'Middle value'], ['', '']);
    const afterGrowth = await call('read_doc', { workspaceId: state.workspaceId, docId: state.docId });
    const grownTable = afterGrowth.blocks.find(block => block.id === growingTable.blockId);
    assert.deepEqual(grownTable.tableData, expectedRows, 'add_table_rows preserves row order and existing cells');
    assert.deepEqual(grownTable.tableCellDeltas.slice(0, 2), originalTable.tableCellDeltas, 'add_table_rows preserves the header and existing deltas');
    assert.deepEqual(grownTable.tableCellDeltas[12][0], middleCellDeltas, 'add_table_rows preserves rich-text attributes without header bold');
    assert.deepEqual(grownTable.tableColumnWidths, originalTable.tableColumnWidths, 'add_table_rows preserves column widths');

    await expectCallError('add_table_rows', { ...growingTableParams, rows: [['valid', 'row'], ['wrong']] }, /row 1.*expected 2 columns/);
    await expectCallError('add_table_rows', { ...growingTableParams, rows: [['A', 'B']], index: 0 }, /greater than or equal to 1|out of range/);
    await expectCallError('add_table_rows', { ...growingTableParams, rows: [['A', 'B']], index: 28 }, /out of range/);
    await expectCallError('add_table_rows', { ...growingTableParams, blockId: state.taskBlockId, rows: [['A', 'B']] }, /only mutates affine:table/);
    const afterRejectedGrowth = await call('read_doc', { workspaceId: state.workspaceId, docId: state.docId });
    const unchangedGrowingTable = afterRejectedGrowth.blocks.find(block => block.id === growingTable.blockId);
    assert.deepEqual(unchangedGrowingTable.tableData, grownTable.tableData, 'rejected add_table_rows calls preserve all rows');
    assert.deepEqual(unchangedGrowingTable.tableCellDeltas, grownTable.tableCellDeltas, 'rejected add_table_rows calls preserve all cell deltas');
    assert.deepEqual(unchangedGrowingTable.tableColumnWidths, grownTable.tableColumnWidths, 'rejected add_table_rows calls preserve widths');

    const tableAfterAxisEdit = async () => {
      const saved = await call('read_doc', {
        workspaceId: state.workspaceId, docId: state.docId, blockIds: [growingTable.blockId],
      });
      return saved.blocks.find(block => block.id === growingTable.blockId);
    };
    const insertedColumn = await call('insert_table_column', {
      ...growingTableParams, index: 1, header: 'Temporary column', width: 280,
    });
    expectTruthy(insertedColumn.columnId, 'insert_table_column returns the new column id');
    const expandedTable = await tableAfterAxisEdit();
    assert.deepEqual(expandedTable.tableData[0], ['Header A', 'Temporary column', 'Header B']);
    assert.deepEqual(expandedTable.tableColumnWidths, [240, 280, null]);

    const droppedRow = await call('delete_table_row', { ...growingTableParams, index: 1 });
    expectTruthy(droppedRow.rowId, 'delete_table_row returns the removed row id');
    const droppedColumn = await call('delete_table_column', { ...growingTableParams, index: 1 });
    expectEqual(droppedColumn.columnId, insertedColumn.columnId, 'delete_table_column removes the inserted column');
    const reducedTable = await tableAfterAxisEdit();
    assert.deepEqual(reducedTable.tableData, [expectedRows[0], ...expectedRows.slice(2)]);
    assert.deepEqual(reducedTable.tableColumnWidths, grownTable.tableColumnWidths);

    // The warning on an empty table points at update_table_cell, so prove the
    // route it names actually works on a table created with no cell content.
    const filledEmptyTableCell = await call('update_table_cell', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      blockId: state.emptyTableBlockId,
      row: 1,
      column: 1,
      text: state.emptyTableFilledText,
    });
    expectEqual(filledEmptyTableCell?.updated, true, 'update_table_cell fills an empty table cell');
    expectEqual(filledEmptyTableCell?.previous?.text, '', 'empty table cell started empty');
    expectEqual(
      filledEmptyTableCell?.cell?.text,
      state.emptyTableFilledText,
      'empty table cell holds the new text',
    );

    await expectCallError('update_table_cell', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      blockId: state.taskBlockId,
      row: 0,
      column: 0,
      text: 'wrong flavour',
    }, /only mutates affine:table/);
    await expectCallError('update_table_cell', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      blockId: 'missing-table-block',
      row: 0,
      column: 0,
      text: 'missing',
    }, /Block 'missing-table-block' not found/);
    await expectCallError('update_table_cell', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      blockId: state.tableBlockId,
      row: 2,
      column: 0,
      text: 'out of range',
    }, /Table row 2 is out of range/);
    await expectCallError('update_table_cell', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      blockId: state.tableBlockId,
      row: 0,
      column: 2,
      text: 'out of range',
    }, /Table column 2 is out of range/);

    await expectCallError('update_block', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      blockId: state.taskBlockId,
      type: 'paragraph',
    }, /while preserving its id/);
    await expectCallError('update_block', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      blockId: state.referenceBlockId,
      text: [{ insert: 'Component register', attributes: referenceAttributes }],
    }, /native reference sentinel/);
    const afterRejectedReferenceUpdate = await call('read_doc', {
      workspaceId: state.workspaceId,
      docId: state.docId,
    });
    const unchangedReferenceBlock = afterRejectedReferenceUpdate.blocks.find(block => block.id === state.referenceBlockId);
    assert.deepEqual(
      unchangedReferenceBlock?.deltas,
      updatedReferenceDeltas,
      'rejected LinkedPage update_block preserves the previous reference delta',
    );
    await expectCallError('update_table_cell', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      blockId: state.referenceTableBlockId,
      row: 1,
      column: 0,
      text: [{ insert: 'Component register', attributes: referenceAttributes }],
    }, /native reference sentinel/);
    const afterRejectedReferenceCellUpdate = await call('read_doc', {
      workspaceId: state.workspaceId,
      docId: state.docId,
    });
    const unchangedReferenceTable = afterRejectedReferenceCellUpdate.blocks.find(block => block.id === state.referenceTableBlockId);
    assert.deepEqual(
      unchangedReferenceTable?.tableCellDeltas,
      [[[{ insert: 'Reference', attributes: { bold: true } }]], [updatedReferenceCellDeltas]],
      'rejected LinkedPage update_table_cell preserves the previous reference delta',
    );
    const afterRejectedUpdate = await call('read_doc', {
      workspaceId: state.workspaceId,
      docId: state.docId,
    });
    const unchangedTask = afterRejectedUpdate?.blocks?.find(block => block.id === state.taskBlockId);
    expectTruthy(unchangedTask, 'rejected update preserves block id');
    expectEqual(unchangedTask.text, state.taskText, 'rejected update preserves text');
    assert.deepEqual(unchangedTask.deltas, state.taskDeltas, 'rejected update preserves text deltas');
    expectEqual(unchangedTask.type, 'todo', 'rejected update preserves type');
    expectEqual(unchangedTask.checked, true, 'rejected update preserves checked state');

    const movedToParent = await call('move_block', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      blockId: temporary.blockId,
      placement: { parentId: destinationNote.blockId },
    });
    expectEqual(movedToParent?.toParentId, destinationNote.blockId, 'move_block explicit parent');
    const afterParentMove = await call('read_doc', {
      workspaceId: state.workspaceId,
      docId: state.docId,
    });
    const parentAfterMove = afterParentMove?.blocks?.find(block => block.id === destinationNote.blockId);
    expectTruthy(parentAfterMove, 'move_block destination parent');
    expectEqual(parentAfterMove.childIds.at(-1), temporary.blockId, 'move_block appends to explicit parent');

    const reordered = await call('move_block', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      blockId: temporary.blockId,
      placement: { index: 0 },
    });
    expectEqual(reordered?.toParentId, destinationNote.blockId, 'move_block index keeps current parent');
    expectEqual(reordered?.toIndex, 0, 'move_block index receipt');
    const afterIndexMove = await call('read_doc', {
      workspaceId: state.workspaceId,
      docId: state.docId,
    });
    const parentAfterReorder = afterIndexMove?.blocks?.find(block => block.id === destinationNote.blockId);
    expectTruthy(parentAfterReorder, 'move_block index parent');
    expectEqual(parentAfterReorder.childIds[0], temporary.blockId, 'move_block index order');
    expectEqual(parentAfterReorder.childIds[1], destinationAnchor.blockId, 'move_block retained sibling order');

    const converted = await call('update_block', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      blockId: temporary.blockId,
      type: 'heading',
      level: 3,
    });
    expectEqual(converted?.blockId, temporary.blockId, 'update_block type id');
    expectEqual(converted?.block?.type, 'h3', 'update_block heading level');
    expectEqual(converted?.block?.text, state.deletedText, 'update_block preserves text during type change');
    assert.deepEqual(converted?.block?.deltas, state.deletedDeltas, 'update_block preserves deltas during type change');

    const moved = await call('move_block', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      blockId: state.taskBlockId,
      placement: { afterBlockId: doneHeading.blockId },
    });
    expectEqual(moved?.blockId, state.taskBlockId, 'move_block id');
    expectEqual(moved?.moved, true, 'move_block moved');
    expectEqual(moved?.block?.parentId, moved?.toParentId, 'move_block parent receipt');
    assert.deepEqual(moved?.block?.deltas, state.taskDeltas, 'move_block snapshot preserves text deltas');

    const deleted = await call('delete_block', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      blockId: temporary.blockId,
    });
    expectEqual(deleted?.deleted, true, 'delete_block deleted');
    expectEqual(deleted?.deletedBlock?.id, temporary.blockId, 'delete_block snapshot id');
    expectEqual(deleted?.deletedBlock?.type, 'h3', 'delete_block snapshot type');
    expectEqual(deleted?.deletedBlock?.text, state.deletedText, 'delete_block snapshot text');
    assert.deepEqual(deleted?.deletedBlock?.deltas, state.deletedDeltas, 'delete_block snapshot deltas');
    expectEqual(deleted?.deletedBlocks?.length, 1, 'delete_block snapshot count');

    const read = await call('read_doc', {
      workspaceId: state.workspaceId,
      docId: state.docId,
    });
    assertDerivedParentIds(read);
    const blocks = Array.isArray(read?.blocks) ? read.blocks : [];
    const taskBlock = blocks.find(block => block.id === state.taskBlockId);
    expectTruthy(taskBlock, 'read_doc task block');
    expectEqual(taskBlock.text, state.taskText, 'read_doc updated text');
    assert.deepEqual(taskBlock.deltas, state.taskDeltas, 'read_doc updated text deltas');
    expectEqual(taskBlock.checked, true, 'read_doc updated checked state');
    expectEqual(taskBlock.type, 'todo', 'read_doc todo type');
    expectEqual(blocks.some(block => block.id === temporary.blockId), false, 'read_doc deleted block absence');

    const doneBlock = blocks.find(block => block.id === doneHeading.blockId);
    expectTruthy(doneBlock, 'read_doc done heading');
    const tableBlock = blocks.find(block => block.id === state.tableBlockId);
    expectTruthy(tableBlock, 'read_doc table block');
    assert.deepEqual(
      tableBlock.tableData,
      [[state.tableHeaderText, state.tableSiblingHeaderText], [state.tableCellText, state.tableSiblingDataText]],
      'read_doc table full matrix',
    );
    assert.deepEqual(
      tableBlock.tableCellDeltas,
      [
        [
          [{ insert: state.tableHeaderText, attributes: { bold: true } }],
          [{ insert: state.tableSiblingHeaderText, attributes: { bold: true } }],
        ],
        [state.tableCellDeltas, [{ insert: state.tableSiblingDataText }]],
      ],
      'read_doc table exact cell deltas',
    );
    expectEqual(tableBlock.tableData[0][1], state.tableSiblingHeaderText, 'table header sibling unchanged');
    expectEqual(tableBlock.tableData[1][1], state.tableSiblingDataText, 'table data sibling unchanged');
    const linkedReferenceBlock = blocks.find(block => block.id === state.referenceBlockId);
    assert.deepEqual(linkedReferenceBlock?.deltas, updatedReferenceDeltas, 'read_doc returns native LinkedPage reference deltas');
    const linkedReferenceTable = blocks.find(block => block.id === state.referenceTableBlockId);
    assert.deepEqual(
      linkedReferenceTable?.tableCellDeltas,
      [[[{ insert: 'Reference', attributes: { bold: true } }]], [updatedReferenceCellDeltas]],
      'read_doc returns native LinkedPage table-cell reference deltas',
    );
    const emptyOverrideTableBlock = blocks.find(block => block.id === state.emptyOverrideTableBlockId);
    expectTruthy(emptyOverrideTableBlock, 'read_doc empty table delta override block');
    assert.deepEqual(emptyOverrideTableBlock.tableData, [['']], 'empty table delta overrides fallback text');
    assert.deepEqual(emptyOverrideTableBlock.tableCellDeltas, [[[]]], 'empty table delta remains empty');
    assert.deepEqual(
      blocks.find(block => block.id === state.inboxHeadingBlockId)?.deltas,
      state.inboxHeadingDeltas,
      'read_doc heading deltas',
    );
    assert.deepEqual(
      blocks.find(block => block.id === state.quoteBlockId)?.deltas,
      state.quoteDeltas,
      'read_doc quote deltas',
    );
    assert.deepEqual(
      blocks.find(block => block.id === state.codeBlockId)?.deltas,
      state.codeDeltas,
      'read_doc code deltas with arbitrary future attributes',
    );
    expectEqual(taskBlock.parentId, doneBlock.parentId, 'moved task and heading parent');
    const parent = blocks.find(block => block.id === taskBlock.parentId);
    expectTruthy(parent, 'read_doc moved task parent');
    const doneIndex = parent.childIds.indexOf(doneHeading.blockId);
    const taskIndex = parent.childIds.indexOf(state.taskBlockId);
    if (doneIndex < 0 || taskIndex !== doneIndex + 1) {
      throw new Error(`move_block order mismatch: doneIndex=${doneIndex}, taskIndex=${taskIndex}`);
    }

    const markdown = await call('export_doc_markdown', {
      workspaceId: state.workspaceId,
      docId: state.docId,
    });
    expectEqual(
      markdown.warnings.some(warning => warning.includes(`Table block '${state.tableBlockId}'`)),
      false,
      'export_doc_markdown table warnings',
    );
    expectEqual(markdown.markdown.includes('`team.AI`'), true, 'export_doc_markdown inline code');
    expectEqual(markdown.markdown.includes('[GitLab](https://gitlab.com)'), true, 'export_doc_markdown link');
    expectEqual(markdown.markdown.includes('\\|'), true, 'export_doc_markdown escaped table pipe');

    const page = { workspaceId: state.workspaceId, docId: state.docId };
    const callout = await call('append_block', {
      ...page, type: 'callout', text: 'Original callout body', calloutIcon: state.calloutIcon, calloutColor: 'blue',
    });
    state.calloutBlockId = callout.blockId;
    const calloutBefore = await call('read_doc', { ...page, blockIds: [callout.blockId] });
    expectEqual(calloutBefore.blocks[0]?.calloutIcon, state.calloutIcon, 'callout initial emoji');
    expectEqual(calloutBefore.blocks[0]?.calloutColor, 'blue', 'callout initial background');
    const calloutBodyId = calloutBefore.blocks[0]?.childIds[0];
    expectTruthy(calloutBodyId, 'callout child paragraph id');
    const updatedCallout = await call('update_block', {
      ...page, blockId: callout.blockId, expectedRevision: calloutBefore.revision,
      text: 'Updated callout body', calloutColor: 'teal',
    });
    expectEqual(updatedCallout.previous?.text, 'Original callout body', 'callout previous body');
    expectEqual(updatedCallout.block?.text, 'Updated callout body', 'callout updated body');
    const calloutAfter = await call('read_doc', {
      ...page, blockIds: [callout.blockId, calloutBodyId], view: 'compact',
    });
    expectEqual(calloutAfter.revision, updatedCallout.revision, 'callout persisted revision');
    expectEqual(calloutAfter.blocks[0]?.calloutIcon, state.calloutIcon, 'callout preserves omitted emoji');
    expectEqual(calloutAfter.blocks[0]?.calloutColor, 'teal', 'callout persisted background');
    expectEqual(calloutAfter.blocks[1]?.text, 'Updated callout body', 'callout persisted child text');

    // Size and explicit page placement reproduce the image workflow in #590.
    const uploaded = await call('upload_blob', {
      workspaceId: state.workspaceId, filename: `alignment-${state.docId}.png`, contentType: 'image/png',
      encoding: 'base64', content: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    });
    const image = await call('append_block', {
      ...page, type: 'image', sourceId: uploaded.key, width: 160, height: 160,
      placement: { afterBlockId: callout.blockId }, textAlign: 'right',
    });
    state.alignedImageId = image.blockId;
    const aligned = await call('update_block', {
      ...page, blockId: image.blockId, expectedRevision: image.revision, textAlign: 'left',
    });
    expectEqual(aligned.previous?.textAlign, 'right', 'initial image alignment');
    const foundImages = await call('find_blocks', { ...page, flavour: 'affine:image' });
    expectEqual(foundImages.blocks.find(b => b.id === image.blockId)?.textAlign, 'left', 'found image alignment');
    const imageAfter = await call('read_doc', { ...page, blockIds: [image.blockId], view: 'compact' });
    expectEqual(imageAfter.blocks[0]?.textAlign, 'left', 'stored image alignment');
    expectEqual(imageAfter.blocks[0]?.sourceId, uploaded.key, 'preserved image source');
    expectEqual(imageAfter.revision, aligned.revision, 'persisted image revision');

    state.updatedDate = await readWorkspacePageUpdatedDate(state.workspaceId, state.docId, state.creatorId);
    fs.writeFileSync(STATE_OUTPUT_PATH, JSON.stringify(state, null, 2));
    console.log();
    console.log(`State written to: ${STATE_OUTPUT_PATH}`);
    console.log('=== Block editing integration test passed ===');
  } catch (error) {
    fs.writeFileSync(STATE_OUTPUT_PATH, JSON.stringify({ ...state, error: error.message }, null, 2));
    throw error;
  } finally {
    await client.close().catch(() => {});
    await transport.close?.().catch(() => {});
  }
}

main().catch(error => {
  console.error(`[block-editing] ERROR: ${error.message}`);
  process.exit(1);
});
