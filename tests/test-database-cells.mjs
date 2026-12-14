#!/usr/bin/env node
import { testResourceName, testTempPath } from './require-destructive-test-safety.mjs';

/**
 * Comprehensive live integration test for issues #50 and #304.
 *
 * Covers:
 * - `Title`-based row creation writing the built-in Kanban title
 * - `read_database_cells` for all supported column types
 * - row and column filtering by name / ID
 * - `update_database_row` across all supported column types
 * - `update_database_row` batch updates
 * - `delete_database_row` removes rows cleanly from the database block
 * - select / multi-select option auto-create behavior and strict failure mode
 * - rich-text delta attributes survive add, update, read, and row-title writes
 *
 * Outputs tests/test-database-cells-state.json for UI verification.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MCP_SERVER_PATH = path.resolve(__dirname, '..', 'dist', 'index.js');
const STATE_OUTPUT_PATH = path.resolve(__dirname, 'test-database-cells-state.json');

const BASE_URL = process.env.AFFINE_BASE_URL || 'http://localhost:3010';
const EMAIL = process.env.AFFINE_ADMIN_EMAIL || process.env.AFFINE_EMAIL || 'test@affine.local';
const PASSWORD = process.env.AFFINE_ADMIN_PASSWORD || process.env.AFFINE_PASSWORD;
if (!PASSWORD) throw new Error('AFFINE_ADMIN_PASSWORD env var required — run: . tests/generate-test-env.sh');
const TOOL_TIMEOUT_MS = Number(process.env.MCP_TOOL_TIMEOUT_MS || '60000');

function parseContent(result) {
  const text = result?.content?.[0]?.text;
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function assertResult(toolName, result) {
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
  return parsed;
}

function expectEqual(actual, expected, message) {
  if (actual !== expected) {
    throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

function expectArrayEqual(actual, expected, message) {
  assert.deepEqual(actual, expected, message);
}

function expectTruthy(value, message) {
  if (!value) {
    throw new Error(`${message}: expected truthy value, got ${JSON.stringify(value)}`);
  }
}

async function main() {
  console.log('=== Database Cell Integration Test ===');
  console.log(`Base URL: ${BASE_URL}`);
  console.log(`Server: ${MCP_SERVER_PATH}`);
  console.log();

  const client = new Client({ name: 'affine-mcp-db-cells-test', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: 'node',
    args: [MCP_SERVER_PATH],
    cwd: path.resolve(__dirname, '..'),
    env: {
      AFFINE_BASE_URL: BASE_URL,
      AFFINE_EMAIL: EMAIL,
      AFFINE_PASSWORD: PASSWORD,
      AFFINE_LOGIN_AT_START: 'sync',
      XDG_CONFIG_HOME: testTempPath('database-cells-config'),
    },
    stderr: 'pipe',
  });

  transport.stderr?.on('data', chunk => {
    process.stderr.write(`[mcp-server] ${chunk}`);
  });

  const settle = (ms = 800) => new Promise(resolve => setTimeout(resolve, ms));

  async function call(toolName, args = {}) {
    console.log(`  → ${toolName}(${JSON.stringify(args)})`);
    const result = await client.callTool(
      { name: toolName, arguments: args },
      undefined,
      { timeout: TOOL_TIMEOUT_MS },
    );
    const parsed = assertResult(toolName, result);
    console.log('    ✓ OK');
    return parsed;
  }

  async function expectToolFailure(toolName, args, expectedMessagePart) {
    console.log(`  → ${toolName}(${JSON.stringify(args)}) [expect failure]`);
    const result = await client.callTool(
      { name: toolName, arguments: args },
      undefined,
      { timeout: TOOL_TIMEOUT_MS },
    );
    const text = result?.structuredContent?.error || result?.content?.[0]?.text || '';
    if (!result?.isError) {
      throw new Error(`${toolName} was expected to fail but succeeded`);
    }
    if (!text.includes(expectedMessagePart)) {
      throw new Error(`${toolName} failure mismatch: expected message containing ${JSON.stringify(expectedMessagePart)}, got ${JSON.stringify(text)}`);
    }
    console.log('    ✓ Failed as expected');
  }

  const state = {
    baseUrl: BASE_URL,
    email: EMAIL,
    workspaceId: null,
    workspaceName: null,
    docId: null,
    docTitle: null,
    databaseBlockId: null,
    rowBlockIds: [],
    columnIds: {},
    finalRows: [],
    richTextLinks: [],
  };

  const initialDates = {
    row1: Date.UTC(2026, 2, 10, 9, 0, 0),
    row2: Date.UTC(2026, 2, 11, 15, 30, 0),
  };

  const updatedDates = {
    row1: Date.UTC(2026, 2, 12, 10, 15, 0),
    row2: Date.UTC(2026, 2, 13, 11, 45, 0),
  };

  const richTextCases = {
    initialTitle: [
      { insert: 'Card ' },
      { insert: 'Alpha', attributes: { link: 'https://example.com/cards/alpha' } },
    ],
    initialNotes: [
      { insert: 'README', attributes: { link: 'https://example.com/readme' } },
      { insert: ' is required', attributes: { italic: true } },
    ],
    updatedRow1Title: [
      { insert: 'Card Alpha ' },
      { insert: 'Prime', attributes: { bold: true } },
    ],
    updatedRow1Notes: [
      { insert: 'Migration guide', attributes: { link: 'https://example.com/migration' } },
    ],
    finalTitle: [
      { insert: 'Card Beta ' },
      { insert: 'Final', attributes: { link: 'https://example.com/cards/beta-final' } },
    ],
    finalNotes: [
      { insert: 'Release runbook', attributes: { bold: true, link: 'https://example.com/release-runbook' } },
    ],
  };
  const rowTitles = ['Card Alpha', 'Card Beta'];

  await client.connect(transport);

  try {
    const tools = await client.listTools();
    const requiredTools = ['add_database_row', 'delete_database_row', 'read_database_cells', 'update_database_row'];
    for (const toolName of requiredTools) {
      if (!tools.tools.some(tool => tool.name === toolName)) {
        throw new Error(`Expected tool "${toolName}" to be registered`);
      }
    }

    const timestamp = testResourceName('run');
    state.workspaceName = `db-cells-test-${timestamp}`;
    state.docTitle = 'Database Cell Test';

    const workspace = await call('create_workspace', { name: state.workspaceName });
    state.workspaceId = workspace?.id;
    if (!state.workspaceId) throw new Error('create_workspace did not return workspace id');

    const doc = await call('create_doc', {
      workspaceId: state.workspaceId,
      title: state.docTitle,
      content: '',
    });
    state.docId = doc?.docId;
    if (!state.docId) throw new Error('create_doc did not return docId');

    const referenceTarget = await call('create_doc', {
      workspaceId: state.workspaceId,
      title: 'Database Linked Page Target',
      content: '',
    });
    if (!referenceTarget?.docId) throw new Error('create_doc did not return LinkedPage target docId');
    const linkedPageDeltas = [
      { insert: ' ', attributes: { reference: { type: 'LinkedPage', pageId: referenceTarget.docId } } },
    ];
    const malformedLinkedPageDeltas = [
      { insert: 'Component register', attributes: { reference: { type: 'LinkedPage', pageId: referenceTarget.docId } } },
    ];

    const dbBlock = await call('append_block', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      type: 'database',
    });
    state.databaseBlockId = dbBlock?.blockId;
    if (!state.databaseBlockId) throw new Error('append_block(database) did not return blockId');
    await settle();

    const columns = [
      { key: 'Title', name: 'Title', type: 'rich-text' },
      { key: 'Notes', name: 'Notes', type: 'rich-text' },
      { key: 'Owner', name: 'Owner', type: 'rich-text' },
      { key: 'Stage', name: 'Stage', type: 'select', options: ['Todo', 'In Progress', 'Done'] },
      { key: 'Labels', name: 'Labels', type: 'multi-select', options: ['Backend', 'Frontend', 'Urgent'] },
      { key: 'Estimate', name: 'Estimate', type: 'number' },
      { key: 'Done', name: 'Done', type: 'checkbox' },
      { key: 'Due', name: 'Due', type: 'date' },
      { key: 'Link', name: 'Link', type: 'link' },
      { key: 'Attachments', name: 'Attachments', type: 'attachment' },
    ];

    for (const column of columns) {
      const result = await call('add_database_column', {
        workspaceId: state.workspaceId,
        docId: state.docId,
        databaseBlockId: state.databaseBlockId,
        name: column.name,
        type: column.type,
        ...(column.options ? { options: column.options } : {}),
      });
      state.columnIds[column.key] = result?.columnId || null;
      await settle();
    }

    await expectToolFailure('add_database_row', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      databaseBlockId: state.databaseBlockId,
      cells: { title: 'Rejected row', Notes: malformedLinkedPageDeltas },
    }, 'native reference sentinel');
    const rowsAfterRejectedAdd = await call('read_database_cells', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      databaseBlockId: state.databaseBlockId,
    });
    expectEqual(rowsAfterRejectedAdd.rows.length, 0, 'rejected LinkedPage add_database_row does not add a row');

    const linkedRow = await call('add_database_row', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      databaseBlockId: state.databaseBlockId,
      cells: { title: linkedPageDeltas, Notes: linkedPageDeltas },
    });
    await settle();
    const linkedRowAfterAdd = await call('read_database_cells', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      databaseBlockId: state.databaseBlockId,
      rowBlockIds: [linkedRow.rowBlockId],
    });
    expectArrayEqual(linkedRowAfterAdd.rows[0]?.titleDeltas, linkedPageDeltas, 'add_database_row preserves native LinkedPage title delta');
    expectArrayEqual(linkedRowAfterAdd.rows[0]?.cells.Notes.deltas, linkedPageDeltas, 'add_database_row preserves native LinkedPage rich-text cell delta');
    expectEqual(linkedRowAfterAdd.rows[0]?.linkedDocId, referenceTarget.docId, 'LinkedPage row title exposes its pageId');

    await call('update_database_row', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      databaseBlockId: state.databaseBlockId,
      rowBlockId: linkedRow.rowBlockId,
      cells: { title: linkedPageDeltas, Notes: linkedPageDeltas },
    });
    await settle();
    await expectToolFailure('update_database_row', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      databaseBlockId: state.databaseBlockId,
      rowBlockId: linkedRow.rowBlockId,
      cells: { Notes: malformedLinkedPageDeltas },
    }, 'native reference sentinel');
    await expectToolFailure('update_database_row', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      databaseBlockId: state.databaseBlockId,
      rowBlockId: linkedRow.rowBlockId,
      cells: { title: malformedLinkedPageDeltas },
    }, 'native reference sentinel');
    const linkedRowAfterRejectedUpdates = await call('read_database_cells', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      databaseBlockId: state.databaseBlockId,
      rowBlockIds: [linkedRow.rowBlockId],
    });
    expectArrayEqual(linkedRowAfterRejectedUpdates.rows[0]?.titleDeltas, linkedPageDeltas, 'rejected LinkedPage title update preserves the row title');
    expectArrayEqual(linkedRowAfterRejectedUpdates.rows[0]?.cells.Notes.deltas, linkedPageDeltas, 'rejected LinkedPage cell update preserves the rich-text cell');

    await call('delete_database_row', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      databaseBlockId: state.databaseBlockId,
      rowBlockId: linkedRow.rowBlockId,
    });
    await settle();

    await expectToolFailure('add_database_row', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      databaseBlockId: state.databaseBlockId,
      cells: { Title: { insert: 'Invalid object input' } },
    }, 'Rich-text values must be strings or delta arrays');

    const primitiveRow = await call('add_database_row', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      databaseBlockId: state.databaseBlockId,
      cells: { Title: 404, Notes: true },
    });
    const primitiveRowBlockId = primitiveRow?.rowBlockId;
    if (!primitiveRowBlockId) throw new Error('Primitive compatibility row did not return rowBlockId');
    await settle(1200);

    const primitiveAfterAdd = await call('read_database_cells', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      databaseBlockId: state.databaseBlockId,
      rowBlockIds: [primitiveRowBlockId],
    });
    expectEqual(primitiveAfterAdd.rows[0]?.title, '404', 'numeric row title after add_database_row');
    expectEqual(primitiveAfterAdd.rows[0]?.cells.Title.value, '404', 'numeric rich-text cell after add_database_row');
    expectEqual(primitiveAfterAdd.rows[0]?.cells.Notes.value, 'true', 'boolean rich-text cell after add_database_row');

    await call('update_database_row', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      databaseBlockId: state.databaseBlockId,
      rowBlockId: primitiveRowBlockId,
      cells: { title: false, Notes: 0 },
    });
    await settle(1200);

    const primitiveAfterUpdate = await call('read_database_cells', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      databaseBlockId: state.databaseBlockId,
      rowBlockIds: [primitiveRowBlockId],
    });
    expectEqual(primitiveAfterUpdate.rows[0]?.title, 'false', 'boolean row title after update_database_row');
    expectEqual(primitiveAfterUpdate.rows[0]?.cells.Title.value, 'false', 'boolean rich-text cell after update_database_row');
    expectEqual(primitiveAfterUpdate.rows[0]?.cells.Notes.value, '0', 'numeric rich-text cell after update_database_row');

    await call('delete_database_row', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      databaseBlockId: state.databaseBlockId,
      rowBlockId: primitiveRowBlockId,
    });
    await settle(1200);

    await expectToolFailure('add_database_row', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      databaseBlockId: state.databaseBlockId,
      cells: {
        title: 'Rejected attachment row',
        Attachments: [{ sourceId: '\n', name: 'invalid.pdf', mimeType: 'application/pdf' }],
      },
    }, 'valid AFFiNE blob sourceId');
    const rowsAfterRejectedAttachment = await call('read_database_cells', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      databaseBlockId: state.databaseBlockId,
    });
    expectEqual(rowsAfterRejectedAttachment.rows.length, 0, 'rejected attachment row does not persist');

    const attachmentContents = ['Attachment one', 'Attachment two'];
    const uploads = [];
    for (const [index, content] of attachmentContents.entries()) {
      uploads.push(await call('upload_blob', {
        workspaceId: state.workspaceId,
        content,
        filename: `attachment-${index + 1}.txt`,
        contentType: 'text/plain',
      }));
    }
    const attachmentValues = uploads.map((upload, index) => ({
      sourceId: upload.key,
      name: `attachment-${index + 1}.txt`,
      mimeType: 'text/plain',
      size: Buffer.byteLength(attachmentContents[index]),
    }));
    const attachmentDatabase = {
      workspaceId: state.workspaceId,
      docId: state.docId,
      databaseBlockId: state.databaseBlockId,
    };
    const attachmentRowInput = {
      ...attachmentDatabase,
      cells: { title: 'Attachment cell test', Attachments: attachmentValues[0] },
    };
    const missingAttachmentBlock = 'attachment sourceId must reference an attachment or image block in the same document.';
    await expectToolFailure('add_database_row', attachmentRowInput, missingAttachmentBlock);
    const rowsAfterUnanchoredAdd = await call('read_database_cells', attachmentDatabase);
    expectEqual(rowsAfterUnanchoredAdd.rows.length, 0, 'unanchored attachment does not add a row');

    const firstAnchor = await call('append_block', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      type: 'attachment',
      ...attachmentValues[0],
    });
    const attachmentRow = await call('add_database_row', attachmentRowInput);
    await settle();
    const removeAnchor = {
      workspaceId: state.workspaceId,
      docId: state.docId,
      blockId: firstAnchor.blockId,
    };
    await expectToolFailure('delete_block', removeAnchor, 'last reachable attachment or image block');
    const attachmentAfterAdd = await call('read_database_cells', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      databaseBlockId: state.databaseBlockId,
      rowBlockIds: [attachmentRow.rowBlockId],
    });
    expectArrayEqual(attachmentAfterAdd.rows[0]?.cells.Attachments.value, [attachmentValues[0]], 'attachment cell after add_database_row');
    const attachmentBlobArgs = {
      workspaceId: state.workspaceId,
      docId: state.docId,
      key: attachmentAfterAdd.rows[0].cells.Attachments.value[0].sourceId,
    };
    const download = await client.callTool(
      { name: 'get_blob', arguments: attachmentBlobArgs },
      undefined,
      { timeout: TOOL_TIMEOUT_MS },
    );
    const attachmentBlob = assertResult('get_blob', download);
    expectEqual(attachmentBlob.size, attachmentValues[0].size, 'uploaded attachment blob size');
    const payload = download.content.find(item => item.type === 'resource');
    assert.ok(payload?.resource?.blob, 'attachment download returns an MCP binary resource');
    assert.deepEqual(Buffer.from(payload.resource.blob, 'base64'), Buffer.from(attachmentContents[0]));

    const attachmentUpdateInput = {
      ...attachmentDatabase,
      rowBlockId: attachmentRow.rowBlockId,
      cells: { Attachments: attachmentValues },
    };
    await expectToolFailure('update_database_row', attachmentUpdateInput, missingAttachmentBlock);
    const attachmentsAfterUnanchoredUpdate = await call('read_database_cells', {
      ...attachmentDatabase,
      rowBlockIds: [attachmentRow.rowBlockId],
    });
    expectArrayEqual(attachmentsAfterUnanchoredUpdate.rows[0]?.cells.Attachments.value,
      [attachmentValues[0]], 'unanchored attachment does not change the existing cell');

    await call('append_block', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      type: 'attachment',
      ...attachmentValues[1],
    });
    await call('update_database_row', attachmentUpdateInput);
    await settle();
    await expectToolFailure('update_database_row', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      databaseBlockId: state.databaseBlockId,
      rowBlockId: attachmentRow.rowBlockId,
      cells: { Attachments: [{ sourceId: 'test-blob-invalid', name: 'invalid.pdf', mimeType: '' }] },
    }, 'requires a valid MIME type');
    const attachmentsAfterRejectedUpdate = await call('read_database_cells', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      databaseBlockId: state.databaseBlockId,
      rowBlockIds: [attachmentRow.rowBlockId],
    });
    expectArrayEqual(attachmentsAfterRejectedUpdate.rows[0]?.cells.Attachments.value, attachmentValues, 'rejected attachment update preserves prior values');

    const attachmentAfterUpdate = await call('read_database_cells', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      databaseBlockId: state.databaseBlockId,
      rowBlockIds: [attachmentRow.rowBlockId],
      compact: true,
    });
    expectArrayEqual(attachmentAfterUpdate.rows[0]?.cells.Attachments, attachmentValues, 'compact attachment cell after update_database_row');

    await call('update_database_row', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      databaseBlockId: state.databaseBlockId,
      rowBlockId: attachmentRow.rowBlockId,
      cells: { Attachments: [] },
    });
    await settle();
    const clearedAttachment = await call('read_database_cells', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      databaseBlockId: state.databaseBlockId,
      rowBlockIds: [attachmentRow.rowBlockId],
    });
    expectArrayEqual(clearedAttachment.rows[0]?.cells.Attachments.value, [], 'cleared attachment cell');
    const removedAnchor = await call('delete_block', removeAnchor);
    expectEqual(removedAnchor.deleted, true, 'attachment block can be removed after clearing the cell');

    await call('delete_database_row', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      databaseBlockId: state.databaseBlockId,
      rowBlockId: attachmentRow.rowBlockId,
    });
    await settle();

    const rowInputs = [
      {
        Title: richTextCases.initialTitle,
        Notes: richTextCases.initialNotes,
        Owner: 'Alice',
        Stage: 'In Progress',
        Labels: ['Backend'],
        Estimate: 5,
        Done: false,
        Due: initialDates.row1,
        Link: 'https://example.com/alpha',
      },
      {
        Title: 'Card Beta',
        Notes: 'Draft',
        Owner: 'Bob',
        Stage: 'Todo',
        Labels: ['Frontend', 'Urgent'],
        Estimate: 3,
        Done: true,
        Due: initialDates.row2,
        Link: 'https://example.com/beta',
      },
    ];

    for (const rowInput of rowInputs) {
      const row = await call('add_database_row', {
        workspaceId: state.workspaceId,
        docId: state.docId,
        databaseBlockId: state.databaseBlockId,
        cells: rowInput,
      });
      state.rowBlockIds.push(row?.rowBlockId || null);
      await settle(1200);
    }

    const readAfterAdd = await call('read_doc', {
      workspaceId: state.workspaceId,
      docId: state.docId,
    });
    for (let i = 0; i < state.rowBlockIds.length; i++) {
      const rowBlock = readAfterAdd?.blocks?.find(block => block.id === state.rowBlockIds[i]);
      expectEqual(rowBlock?.text, rowTitles[i], `row title after add_database_row for row ${i + 1}`);
    }
    const readAllRows = await call('read_database_cells', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      databaseBlockId: state.databaseBlockId,
    });
    expectEqual(readAllRows?.rows?.length, 2, 'read_database_cells row count');

    const [row1, row2] = readAllRows.rows;
    expectEqual(row1.title, 'Card Alpha', 'row1 title after create');
    expectArrayEqual(row1.titleDeltas, richTextCases.initialTitle, 'row1 title deltas after create');
    expectEqual(row1.cells.Title.value, 'Card Alpha', 'row1 custom Title cell');
    expectArrayEqual(row1.cells.Title.deltas, richTextCases.initialTitle, 'row1 custom Title deltas after create');
    expectEqual(row1.cells.Notes.value, 'README is required', 'row1 Notes');
    expectArrayEqual(row1.cells.Notes.deltas, richTextCases.initialNotes, 'row1 Notes deltas after create');
    expectEqual(row1.cells.Owner.value, 'Alice', 'row1 Owner');
    expectEqual(row1.cells.Stage.value, 'In Progress', 'row1 Stage');
    expectTruthy(row1.cells.Stage.optionId, 'row1 Stage optionId');
    expectArrayEqual(row1.cells.Labels.value, ['Backend'], 'row1 Labels');
    expectArrayEqual(row1.cells.Labels.optionIds.length, 1, 'row1 Labels optionIds length');
    expectEqual(row1.cells.Estimate.value, 5, 'row1 Estimate');
    expectEqual(row1.cells.Done.value, false, 'row1 Done');
    expectEqual(row1.cells.Due.value, initialDates.row1, 'row1 Due');
    expectEqual(row1.cells.Link.value, 'https://example.com/alpha', 'row1 Link');

    expectEqual(row2.title, 'Card Beta', 'row2 title after create');
    expectArrayEqual(row2.titleDeltas, [{ insert: 'Card Beta' }], 'row2 plain title deltas after create');
    expectEqual(row2.cells.Title.value, 'Card Beta', 'row2 custom Title cell');
    expectArrayEqual(row2.cells.Title.deltas, [{ insert: 'Card Beta' }], 'row2 plain Title deltas after create');
    expectArrayEqual(row2.cells.Notes.deltas, [{ insert: 'Draft' }], 'row2 plain Notes deltas after create');
    expectEqual(row2.cells.Owner.value, 'Bob', 'row2 Owner');
    expectEqual(row2.cells.Stage.value, 'Todo', 'row2 Stage');
    expectArrayEqual(row2.cells.Labels.value, ['Frontend', 'Urgent'], 'row2 Labels');
    expectEqual(row2.cells.Estimate.value, 3, 'row2 Estimate');
    expectEqual(row2.cells.Done.value, true, 'row2 Done');
    expectEqual(row2.cells.Due.value, initialDates.row2, 'row2 Due');
    expectEqual(row2.cells.Link.value, 'https://example.com/beta', 'row2 Link');

    const filteredRead = await call('read_database_cells', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      databaseBlockId: state.databaseBlockId,
      columns: ['Stage', state.columnIds.Link],
    });
    expectEqual(filteredRead.rows.length, 2, 'filtered read row count');
    for (const row of filteredRead.rows) {
      expectArrayEqual(Object.keys(row.cells).sort(), ['Link', 'Stage'], 'filtered read column keys');
    }

    const rowFilteredRead = await call('read_database_cells', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      databaseBlockId: state.databaseBlockId,
      rowBlockIds: [state.rowBlockIds[1]],
      columns: [state.columnIds.Owner, 'Done'],
    });
    expectEqual(rowFilteredRead.rows.length, 1, 'rowBlockIds filter count');
    expectEqual(rowFilteredRead.rows[0].rowBlockId, state.rowBlockIds[1], 'rowBlockIds filter target');
    expectArrayEqual(Object.keys(rowFilteredRead.rows[0].cells).sort(), ['Done', 'Owner'], 'row filter column keys');

    await call('update_database_row', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      databaseBlockId: state.databaseBlockId,
      rowBlockId: state.rowBlockIds[0],
      cells: {
        Title: richTextCases.updatedRow1Title,
        Notes: richTextCases.updatedRow1Notes,
        [state.columnIds.Owner]: 'Carol',
        Stage: 'Blocked',
        [state.columnIds.Labels]: ['Backend', 'Urgent', 'Release'],
        Estimate: 8,
        [state.columnIds.Done]: true,
        Due: updatedDates.row1,
        [state.columnIds.Link]: 'https://example.com/alpha-prime',
      },
    });
    await settle(1200);

    const row1AfterSingleUpdates = await call('read_database_cells', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      databaseBlockId: state.databaseBlockId,
      rowBlockIds: [state.rowBlockIds[0]],
    });
    const updatedRow1 = row1AfterSingleUpdates.rows[0];
    expectEqual(updatedRow1.title, 'Card Alpha Prime', 'row1 title after single-cell updates');
    expectArrayEqual(updatedRow1.titleDeltas, richTextCases.updatedRow1Title, 'row1 title deltas after update_database_row');
    expectEqual(updatedRow1.cells.Title.value, 'Card Alpha Prime', 'row1 custom Title after update_database_row');
    expectArrayEqual(updatedRow1.cells.Title.deltas, richTextCases.updatedRow1Title, 'row1 custom Title deltas after update_database_row');
    expectArrayEqual(updatedRow1.cells.Notes.deltas, richTextCases.updatedRow1Notes, 'row1 Notes deltas after update_database_row');
    expectEqual(updatedRow1.cells.Owner.value, 'Carol', 'row1 Owner after update_database_row');
    expectEqual(updatedRow1.cells.Stage.value, 'Blocked', 'row1 Stage after auto-created option');
    expectArrayEqual(updatedRow1.cells.Labels.value, ['Backend', 'Urgent', 'Release'], 'row1 Labels after update_database_row');
    expectEqual(updatedRow1.cells.Estimate.value, 8, 'row1 Estimate after update_database_row');
    expectEqual(updatedRow1.cells.Done.value, true, 'row1 Done after update_database_row');
    expectEqual(updatedRow1.cells.Due.value, updatedDates.row1, 'row1 Due after update_database_row');
    expectEqual(updatedRow1.cells.Link.value, 'https://example.com/alpha-prime', 'row1 Link after update_database_row');

    await expectToolFailure('update_database_row', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      databaseBlockId: state.databaseBlockId,
      rowBlockId: state.rowBlockIds[1],
      cells: {
        Stage: 'Should Fail',
      },
      createOption: false,
    }, 'option "Should Fail" not found');

    await expectToolFailure('update_database_row', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      databaseBlockId: state.databaseBlockId,
      rowBlockId: state.rowBlockIds[1],
      cells: {
        Labels: ['Frontend', 'Nonexistent'],
      },
      createOption: false,
    }, 'option "Nonexistent" not found');

    await call('update_database_row', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      databaseBlockId: state.databaseBlockId,
      rowBlockId: state.rowBlockIds[1],
      cells: {
        title: richTextCases.finalTitle,
        Notes: richTextCases.finalNotes,
        Owner: 'Dana',
        Stage: 'Done',
        [state.columnIds.Labels]: ['Frontend', 'QA'],
        Estimate: 13,
        Done: false,
        [state.columnIds.Due]: updatedDates.row2,
        Link: 'https://example.com/beta-final',
      },
    });
    await settle(1200);

    const finalRead = await call('read_database_cells', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      databaseBlockId: state.databaseBlockId,
    });

    const finalRowsById = new Map(finalRead.rows.map(row => [row.rowBlockId, row]));
    const finalRow1 = finalRowsById.get(state.rowBlockIds[0]);
    const finalRow2 = finalRowsById.get(state.rowBlockIds[1]);
    if (!finalRow1 || !finalRow2) {
      throw new Error('Final row lookup failed');
    }

    expectEqual(finalRow1.title, 'Card Alpha Prime', 'final row1 title');
    expectEqual(finalRow2.title, 'Card Beta Final', 'final row2 title');
    expectArrayEqual(finalRow2.titleDeltas, richTextCases.finalTitle, 'final row2 title deltas');
    expectEqual(finalRow2.cells.Title.value, 'Card Beta Final', 'final row2 custom Title cell');
    expectArrayEqual(finalRow2.cells.Title.deltas, richTextCases.finalTitle, 'final row2 custom Title deltas');
    expectEqual(finalRow2.cells.Notes.value, 'Release runbook', 'final row2 Notes');
    expectArrayEqual(finalRow2.cells.Notes.deltas, richTextCases.finalNotes, 'final row2 Notes deltas');
    expectEqual(finalRow2.cells.Owner.value, 'Dana', 'final row2 Owner');
    expectEqual(finalRow2.cells.Stage.value, 'Done', 'final row2 Stage');
    expectArrayEqual(finalRow2.cells.Labels.value, ['Frontend', 'QA'], 'final row2 Labels');
    expectEqual(finalRow2.cells.Estimate.value, 13, 'final row2 Estimate');
    expectEqual(finalRow2.cells.Done.value, false, 'final row2 Done');
    expectEqual(finalRow2.cells.Due.value, updatedDates.row2, 'final row2 Due');
    expectEqual(finalRow2.cells.Link.value, 'https://example.com/beta-final', 'final row2 Link');

    await call('delete_database_row', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      databaseBlockId: state.databaseBlockId,
      rowBlockId: state.rowBlockIds[0],
    });
    await settle(1200);

    await expectToolFailure('delete_database_row', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      databaseBlockId: state.databaseBlockId,
      rowBlockId: state.rowBlockIds[0],
    }, `Row block '${state.rowBlockIds[0]}' not found`);

    const afterDelete = await call('read_database_cells', {
      workspaceId: state.workspaceId,
      docId: state.docId,
      databaseBlockId: state.databaseBlockId,
    });
    expectEqual(afterDelete.rows.length, 1, 'row count after delete_database_row');
    expectEqual(afterDelete.rows[0].rowBlockId, state.rowBlockIds[1], 'remaining row after delete_database_row');

    const readAfterDelete = await call('read_doc', {
      workspaceId: state.workspaceId,
      docId: state.docId,
    });
    if (readAfterDelete?.blocks?.some(block => block.id === state.rowBlockIds[0])) {
      throw new Error('deleted database row block still exists in read_doc output');
    }

    state.finalRows = afterDelete.rows;
    state.richTextLinks = [
      { text: 'Final', href: 'https://example.com/cards/beta-final' },
      { text: 'Release runbook', href: 'https://example.com/release-runbook' },
    ];

    fs.writeFileSync(STATE_OUTPUT_PATH, JSON.stringify(state, null, 2));
    console.log();
    console.log(`State written to: ${STATE_OUTPUT_PATH}`);
    console.log('=== Database cell integration test passed ===');
  } catch (err) {
    fs.writeFileSync(STATE_OUTPUT_PATH, JSON.stringify({ ...state, error: err.message }, null, 2));
    console.error();
    console.error(`FAILED: ${err.message}`);
    process.exitCode = 1;
  } finally {
    await transport.close();
  }
}

main().catch(err => {
  console.error('Test runner error:', err);
  process.exit(1);
});
