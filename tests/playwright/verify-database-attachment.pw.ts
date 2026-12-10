import { test, expect } from '@playwright/test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { z } from 'zod/v3';
import { signInToAffine } from './sign-in.js';
import { testResourceName, testTempPath } from '../require-destructive-test-safety.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const baseUrl = process.env.AFFINE_BASE_URL || 'http://localhost:3010';
const email = process.env.AFFINE_ADMIN_EMAIL || process.env.AFFINE_EMAIL || 'test@affine.local';
const password = process.env.AFFINE_ADMIN_PASSWORD || process.env.AFFINE_PASSWORD;
if (!password) throw new Error('AFFINE_ADMIN_PASSWORD is required');

const id = z.object({ id: z.string() });
const doc = z.object({ docId: z.string() });
const database = z.object({
  databaseBlockId: z.string(),
  columns: z.array(z.object({ id: z.string(), name: z.string() })),
});
const row = z.object({ rowBlockId: z.string() });
const blob = z.object({ key: z.string() });
const cells = z.object({
  rows: z.array(z.object({
    cells: z.object({ Files: z.object({ value: z.array(z.object({ sourceId: z.string(), name: z.string() })) }) }),
  })),
});

test('attachment cells render and support native editor uploads and deletion', async ({ page }) => {
  test.setTimeout(240_000);
  const client = new Client({ name: 'database-attachment-browser', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(root, 'dist/index.js')],
    cwd: root,
    env: {
      AFFINE_BASE_URL: baseUrl, AFFINE_EMAIL: email, AFFINE_PASSWORD: password,
      AFFINE_LOGIN_AT_START: 'sync', XDG_CONFIG_HOME: testTempPath('database-attachment-browser'),
    },
    stderr: 'pipe',
  });
  transport.stderr?.on('data', chunk => process.stderr.write(`[database-attachment-browser] ${chunk}`));
  async function call(name: string, args: Record<string, unknown>) {
    const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 60_000 });
    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    return result.structuredContent;
  }

  let workspaceId: string | undefined;
  try {
    await client.connect(transport);
    workspaceId = id.parse(await call('create_workspace', { name: testResourceName('attachment-browser') })).id;
    const docId = doc.parse(await call('create_doc', { workspaceId, title: 'Attachment browser test' })).docId;
    const db = database.parse(await call('compose_database_from_intent', {
      workspaceId, docId, intent: 'table', title: 'Attachment table',
      columns: [{ name: 'Files', type: 'attachment' }], seedRows: [],
    }));
    const fileColumn = db.columns.find(column => column.name === 'Files');
    if (!fileColumn) throw new Error('Attachment column was not created');
    const sourceId = blob.parse(await call('upload_blob', {
      workspaceId, content: 'Uploaded by MCP', filename: 'from-mcp.txt', contentType: 'text/plain',
    })).key;
    const attachment = { sourceId, name: 'from-mcp.txt', mimeType: 'text/plain' };
    await call('append_block', { workspaceId, docId, type: 'attachment', ...attachment });
    const rowBlockId = row.parse(await call('add_database_row', {
      workspaceId, docId, databaseBlockId: db.databaseBlockId,
      cells: { title: 'Attachment row', Files: attachment },
    })).rowBlockId;
    const readFiles = async () => cells.parse(await call('read_database_cells', {
      workspaceId, docId, databaseBlockId: db.databaseBlockId, rowBlockIds: [rowBlockId],
    })).rows[0].cells.Files.value;

    await page.addInitScript(() => {
      Object.defineProperty(window, 'showOpenFilePicker', { value: undefined, configurable: true });
    });
    await signInToAffine(page, { baseUrl, email, password });
    await page.goto(`${baseUrl}/workspace/${workspaceId}/${docId}`, { waitUntil: 'domcontentloaded' });
    const cell = page.locator(`dv-table-view-cell-container[data-row-id="${rowBlockId}"][data-column-id="${fileColumn.id}"]`);
    await expect(cell).toContainText('from-mcp.txt', { timeout: 45_000 });
    await cell.click();
    await page.keyboard.press('Enter');
    await expect(cell).toHaveAttribute('data-editing', 'true');
    const fileList = page.getByRole('dialog');
    await expect(fileList.getByText('from-mcp.txt', { exact: true })).toBeVisible();
    const [chooser] = await Promise.all([
      page.waitForEvent('filechooser', { timeout: 15_000 }),
      fileList.getByText('Add a file or image', { exact: true }).click(),
    ]);
    await chooser.setFiles({
      name: 'from-editor.txt', mimeType: 'text/plain', buffer: Buffer.from('Uploaded by AFFiNE editor'),
    });
    await expect(fileList.getByText('from-editor.txt', { exact: true })).toBeVisible({ timeout: 45_000 });
    await expect.poll(async () => (await readFiles()).map(file => file.name), { timeout: 45_000 })
      .toEqual(['from-mcp.txt', 'from-editor.txt']);
    const originalFile = fileList.getByText('from-mcp.txt', { exact: true }).locator('../..');
    await originalFile.locator('svg').last().click();
    await page.getByRole('menuitem', { name: 'Delete' }).click();
    await expect.poll(async () => (await readFiles()).map(file => file.name), { timeout: 45_000 })
      .toEqual(['from-editor.txt']);
    await page.keyboard.press('Escape');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(cell).toContainText('from-editor.txt', { timeout: 45_000 });
    await expect(cell).not.toContainText('from-mcp.txt');
    // The native editor writes a cell-only reference. MCP can read and clear it.
    expect((await readFiles()).map(file => file.name)).toEqual(['from-editor.txt']);
    await call('update_database_row', {
      workspaceId, docId, databaseBlockId: db.databaseBlockId, rowBlockId,
      cells: { Files: [] },
    });
    await expect.poll(readFiles).toEqual([]);
  } finally {
    try {
      if (workspaceId) await call('delete_workspace', { id: workspaceId, confirmWorkspaceId: workspaceId });
    } finally {
      await transport.close();
    }
  }
});
