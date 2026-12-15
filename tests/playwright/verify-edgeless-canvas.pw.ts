import { test, expect, type Page } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { signInToAffine } from './sign-in.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

interface EdgelessState {
  baseUrl: string;
  email: string;
  workspaceId: string;
  docId: string;
  docUrl: string;
  expectations: {
    defaultNoteXywh: string;
    userNote: { blockId: string; heading: string; bullets: string[] };
    frame: { blockId: string; title: string; childElementIds: string[] };
    connector: { elementId: string; label: string; labelXYWH: number[] };
    shapeA: { id: string; text: string };
    shapeB: { id: string; text: string };
  };
}

const STATE_PATH = path.resolve(__dirname, '..', 'test-edgeless-state.json');

let state: EdgelessState;

test.beforeAll(() => {
  if (!fs.existsSync(STATE_PATH)) {
    throw new Error(
      `State file not found: ${STATE_PATH}\n` +
      'Run "npm run test:edgeless-seed" first to create the MCP-seeded doc.',
    );
  }
  state = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
  if (!state.workspaceId || !state.docId) {
    throw new Error('State file missing workspaceId or docId');
  }
});

const password = process.env.AFFINE_ADMIN_PASSWORD!;
if (!password) throw new Error('AFFINE_ADMIN_PASSWORD env var required');

async function openDocInEdgelessMode(page: Page) {
  // AFFiNE slides the dismissed card offscreen and keeps its button mounted.
  const appCard = page.locator('[data-testid="open-in-app-card"][data-hidden="false"]');
  await page.addLocatorHandler(
    appCard,
    card => card.getByRole('button', { name: 'Dismiss', exact: true }).click(),
    { times: 1 },
  );
  await page.goto(state.docUrl, { waitUntil: 'domcontentloaded' });

  // The header can mount before the document. Wait for an editor before switching.
  const root = page.locator('affine-edgeless-root:visible');
  await expect(page.locator('affine-page-root:visible').or(root).first()).toBeVisible();
  const edgeless = page.getByTestId('switch-edgeless-mode-button');
  await expect(edgeless).toBeVisible();
  if (await edgeless.getAttribute('aria-checked') !== 'true') {
    await edgeless.click({ timeout: 15_000 });
  }
  await expect(edgeless).toHaveAttribute('aria-checked', 'true');
  await expect(root, 'the Edgeless editor should be visible').toBeVisible();
  return root;
}

test.describe.serial('AFFiNE Edgeless Canvas Verification', () => {
  test('login to AFFiNE', async ({ page, context }) => {
    test.setTimeout(180_000);
    await signInToAffine(page, { baseUrl: state.baseUrl, email: state.email, password });

    for (let i = 0; i < 5; i++) {
      await page.waitForTimeout(1_000);
      const dismissBtn = page.locator(
        'button:has-text("Skip"), button:has-text("Got it"), button:has-text("Close"), ' +
        'button:has-text("Dismiss"), button:has-text("OK"), button:has-text("Later"), ' +
        '[data-testid="modal-close"], .modal-close, button[aria-label="Close"]',
      );
      if (await dismissBtn.count() > 0) {
        await dismissBtn.first().click({ timeout: 2_000 }).catch(() => {});
      } else {
        break;
      }
    }

    expect(page.url()).not.toContain('/sign-in');

    const storageStatePath = path.resolve(__dirname, '..', 'playwright-auth-state.json');
    await context.storageState({ path: storageStatePath });
  });

  test('edgeless mode paints a canvas with nonzero dimensions', async ({ browser }) => {
    const storageStatePath = path.resolve(__dirname, '..', 'playwright-auth-state.json');
    const context = await browser.newContext({ storageState: storageStatePath });
    const page = await context.newPage();
    try {
      const root = await openDocInEdgelessMode(page);
      const canvas = root.locator('canvas:visible').first();
      await expect(canvas, 'edgeless mode should paint at least one <canvas>').toBeVisible({ timeout: 15_000 });
      const box = await canvas.boundingBox();
      expect(box?.width ?? 0, 'canvas width should be > 0').toBeGreaterThan(0);
      expect(box?.height ?? 0, 'canvas height should be > 0').toBeGreaterThan(0);
    } finally {
      await context.close();
    }
  });

  test('user note renders markdown children as real DOM', async ({ browser }) => {
    const storageStatePath = path.resolve(__dirname, '..', 'playwright-auth-state.json');
    const context = await browser.newContext({ storageState: storageStatePath });
    const page = await context.newPage();
    try {
      const root = await openDocInEdgelessMode(page);
      // Markdown-seeded children (heading + bullet fragments) are real DOM;
      // shapes/connector text live on <canvas> and are checked via CRDT only.
      const { heading, bullets } = state.expectations.userNote;
      const note = root.locator('affine-edgeless-note').filter({ hasText: heading });
      await expect(
        note.getByText(heading, { exact: false }).first(),
        `user-note heading "${heading}" visible on edgeless canvas`,
      ).toBeVisible({ timeout: 15_000 });
      for (const fragment of bullets) {
        await expect(
          note.getByText(fragment, { exact: false }).first(),
          `user-note bullet fragment "${fragment}" visible`,
        ).toBeVisible({ timeout: 5_000 });
      }
    } finally {
      await context.close();
    }
  });

  // CRDT-level invariants (default-note xywh, connector labelXYWH, frame
  // childElementIds, user-note stacked below default) are asserted by the
  // seeder against get_edgeless_canvas before this Playwright run.
});
