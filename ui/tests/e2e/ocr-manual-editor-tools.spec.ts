/**
 * Feature 025 (T072; US6–US8, SC-002): Headless Playwright E2E journey for Manual OCR Editor
 * productivity tools, non-destructive preprocessing, Auto-Analyze Layout, Scan Cleanup,
 * mode-aware AI Assistant proofreading, and 200-page virtualization / timing budgets.
 *
 * Verifies:
 * - Templates Manager: save current page, direct area editing, fire-and-forget apply across Odd
 *   pages (skipping Ignored pages & full-page Cover), delete leaving applied pages intact.
 * - Scoped Clear Areas + single-step Undo.
 * - Preprocessing: Rotate CW + Undo, Manual Straighten, Manual Vertical Cut (Split L->R + Unsplit),
 *   Manual Horizontal Cut (Crop Top) + Reset Transforms, and Ignore/Unignore Page dimmed badge.
 * - Offline Auto-Analyze Layout (never sets Section Title) + Conflict Dialog (Replace default,
 *   Cancel, Skip) + Scan Cleanup popover + per-Image `applyPageCleanup` opt-in.
 * - AI Assistant `'ocr'` mode against loopback `standin`: strictly 7 tools, Description + active
 *   Text area proofreading in one atomic Undo step, zero image/PDF payloads, and complete absence
 *   of AI controls when `settings.ai.mode === 'disabled'`.
 * - 200-page generated PDF: virtualized thumbnail sidebar (`< 40` mounted rows), template apply
 *   `< 2 s`, and page-jump render `< 1 s` (SC-002).
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Page } from '@playwright/test';

import {
  ensureAssistantOn,
  expect,
  test,
  waitForStartupDocument,
  type CoreHandle,
} from './fixtures/core';

const OCR_PDFS = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../tests/fixtures/pdf/ocr',
);
const ocrPdf = (name: string): string => path.join(OCR_PDFS, name);

/** Generates a minimal, spec-compliant multi-page PDF with valid xref offsets for Poppler. */
function writeSyntheticMultiPagePdf(outPath: string, pageCount: number): void {
  const objects: string[] = [];
  // 1: Catalog, 2: Pages, 3: Font Helvetica
  const pageObjNums: number[] = [];
  for (let i = 0; i < pageCount; i++) {
    pageObjNums.push(4 + i * 2);
  }
  objects.push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
  objects.push(
    `2 0 obj\n<< /Type /Pages /Kids [${pageObjNums.map((n) => `${n} 0 R`).join(' ')}] /Count ${pageCount} >>\nendobj\n`,
  );
  objects.push('3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n');

  for (let i = 0; i < pageCount; i++) {
    const pageObj = 4 + i * 2;
    const contentObj = pageObj + 1;
    const stream = `BT /F1 18 Tf 72 720 Td (Synthetic OCR Page ${i + 1}) Tj ET\n`;
    objects.push(
      `${pageObj} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentObj} 0 R >>\nendobj\n`,
    );
    objects.push(
      `${contentObj} 0 obj\n<< /Length ${Buffer.byteLength(stream, 'utf8')} >>\nstream\n${stream}endstream\nendobj\n`,
    );
  }

  const chunks: Buffer[] = [];
  const header = Buffer.from('%PDF-1.4\n', 'utf8');
  chunks.push(header);
  let offset = header.length;
  const offsets: number[] = [0];

  for (const obj of objects) {
    offsets.push(offset);
    const buf = Buffer.from(obj, 'utf8');
    chunks.push(buf);
    offset += buf.length;
  }

  const xrefStart = offset;
  const xrefLines = [`xref\n0 ${objects.length + 1}\n`, '0000000000 65535 f \n'];
  for (let i = 1; i <= objects.length; i++) {
    xrefLines.push(`${String(offsets[i]!).padStart(10, '0')} 00000 n \n`);
  }
  const trailer =
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\n` + `startxref\n${xrefStart}\n%%EOF\n`;
  chunks.push(Buffer.from(xrefLines.join('') + trailer, 'utf8'));

  writeFileSync(outPath, Buffer.concat(chunks));
}

async function waitForPageImageLoaded(page: Page): Promise<void> {
  await expect
    .poll(
      async () =>
        page.getByTestId('ocr-page-image').evaluate((el) => {
          const img = el as unknown as { complete: boolean; naturalWidth: number };
          return img.complete && img.naturalWidth > 0;
        }),
      { timeout: 20_000 },
    )
    .toBe(true);
}

async function openPdfInManualOcr(
  core: CoreHandle,
  page: Page,
  filePath: string,
  timeoutMs = 30_000,
): Promise<void> {
  await core.enqueueDialog('dialog.openFile', { paths: [filePath] });
  await page.getByTestId('menu-file').click({ timeout: 15_000 });
  await page.getByTestId('menu-file-import').hover({ timeout: 15_000 });
  await page.getByTestId('menu-file-import-importPdfManualOcr').click({ timeout: 15_000 });

  const saveDialog = page.getByRole('dialog').filter({ hasText: 'Save changes to' });
  const asked = await saveDialog
    .waitFor({ state: 'visible', timeout: 1500 })
    .then(() => true)
    .catch(() => false);
  if (asked) {
    await saveDialog.getByRole('button', { name: 'No' }).click({ timeout: 10_000 });
  }

  await expect(page.getByTestId('app-root')).toHaveAttribute('data-editor-mode', 'ocr', {
    timeout: timeoutMs,
  });
  await expect(page.getByTestId('ocr-page-canvas')).toBeVisible({ timeout: 20_000 });
  await waitForPageImageLoaded(page);
}

async function drawArea(
  page: Page,
  toolTestId: string,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
): Promise<string> {
  await page.getByTestId('ocr-tb-fit-page').click();
  await page.getByTestId(toolTestId).click();
  await waitForPageImageLoaded(page);

  const existingIds = new Set(
    await page
      .locator('[data-testid^="ocr-area-"][data-area-id]')
      .evaluateAll((els) => els.map((e) => e.getAttribute('data-area-id') ?? '')),
  );

  const box = await page.getByTestId('ocr-page-canvas').boundingBox();
  if (!box || box.width < 20 || box.height < 20) {
    throw new Error(`OCR page canvas has invalid box: ${JSON.stringify(box)}`);
  }

  await page.mouse.move(box.x + box.width * x1, box.y + box.height * y1);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * x2, box.y + box.height * y2, { steps: 6 });
  await page.mouse.up();

  let newId = '';
  await expect
    .poll(
      async () => {
        const ids = await page
          .locator('[data-testid^="ocr-area-"][data-area-id]')
          .evaluateAll((els) => els.map((e) => e.getAttribute('data-area-id') ?? ''));
        const created = ids.find((id) => id && !existingIds.has(id)) ?? '';
        newId = created;
        return created;
      },
      { timeout: 10_000 },
    )
    .not.toBe('');

  return newId;
}

async function cleanupAllTemplates(core: CoreHandle): Promise<void> {
  try {
    const res = await core.rpc<{ templates?: Array<{ id: string }> }>('ocrTemplates.list', {});
    for (const tpl of res.templates ?? []) {
      await core.rpc('ocrTemplates.delete', { id: tpl.id }).catch(() => {});
    }
  } catch {
    // Ignore cleanup errors if core is unavailable.
  }
}

test.describe('Feature 025 (US6–US8, SC-002): Templates, preprocessing, Auto-Analyze, Scan Cleanup, AI & 200-page perf', () => {
  test.beforeEach(async ({ core }) => {
    test.skip(!core.hasCore, 'needs mfbe-core (MFBE_CORE_BIN)');
  });

  test('US6 & US7: Templates fire-and-forget apply, scoped Clear + Undo, Rotate, Straighten, Manual Cut/Split/Unsplit/Crop, and Ignore Page', async ({
    core,
    page,
  }) => {
    test.setTimeout(180_000);
    await cleanupAllTemplates(core);
    await core.openApp(page);
    await waitForStartupDocument(page);

    try {
      await openPdfInManualOcr(core, page, ocrPdf('scan-en-10p.pdf'));
      await expect(page.getByTestId('ocr-pages-count')).toContainText('10');

      const pageRow = (num: number) => page.locator(`[data-page-index="${num}"]`);
      const pageIdOf = async (num: number): Promise<string> => {
        const id = await pageRow(num).getAttribute('data-page-id');
        if (!id) throw new Error(`Missing data-page-id for page ${num}`);
        return id;
      };
      const id1 = await pageIdOf(1);
      const id2 = await pageIdOf(2);
      const id3 = await pageIdOf(3);
      const id4 = await pageIdOf(4);
      const id5 = await pageIdOf(5);

      // 1. Mark Page 2 Ignored (dimmed) and Page 3 as full-page Cover.
      await pageRow(2).click({ button: 'right' });
      await expect(page.getByTestId('ocr-page-context-menu')).toBeVisible();
      await page.getByTestId('ocr-page-context-menu-ignore').click();
      await expect(pageRow(2)).toHaveAttribute('data-ignored', 'true');
      await expect(page.getByTestId(`ocr-page-ignored-badge-${id2}`)).toBeVisible();

      await pageRow(3).click({ button: 'right' });
      await page.getByTestId('ocr-page-context-menu-cover').click();
      await expect(pageRow(3)).toHaveAttribute('data-cover', 'true');

      // 2. Return to Page 1, draw 2 areas, save as a reusable template, edit bounds, apply to Odd pages.
      await pageRow(1).click();
      await drawArea(page, 'ocr-tb-tool-text', 0.1, 0.1, 0.9, 0.75);
      await drawArea(page, 'ocr-tb-tool-ignored', 0.1, 0.85, 0.9, 0.95);

      await page.getByTestId('ocr-tb-templates').click();
      await expect(page.getByTestId('ocr-templates-dialog')).toBeVisible();
      await page.getByTestId('ocr-template-save-current').click();

      const nameDialog = page.getByTestId('ocr-save-template-input');
      await expect(nameDialog).toBeVisible();
      await page.getByTestId('ocr-save-template-input-input').fill('Two-Zone Layout');
      await page.getByTestId('ocr-save-template-input-button-ok').click();

      const tplRow = page.locator('[data-template-name="Two-Zone Layout"]');
      await expect(tplRow).toBeVisible();

      // Edit first area width directly inside Templates Manager and save changes.
      await page.getByTestId('ocr-tpl-area-w-0').fill('75');
      await page.getByTestId('ocr-tpl-save-changes').click();
      await expect(page.getByTestId('ocr-tpl-save-changes')).toBeDisabled({ timeout: 10_000 });

      // Apply template to Odd pages (1, 3, 5, 7, 9): Page 3 (full-page cover) & even/ignored skipped.
      await page.getByTestId('ocr-template-apply').click();
      await expect(page.getByTestId('ocr-scope-dialog')).toBeVisible();
      await page.getByTestId('ocr-scope-odd').check();
      await page.getByTestId('ocr-scope-apply').click();
      await expect(page.getByTestId('ocr-templates-dialog')).toHaveCount(0);

      await expect(page.getByTestId(`ocr-page-areas-badge-${id5}`)).toContainText('2');
      await expect(page.getByTestId(`ocr-page-areas-badge-${id2}`)).toHaveCount(0);
      // Page 3 is a unified full-page Cover image (1 area) and MUST be skipped by template apply.
      await expect(page.getByTestId(`ocr-page-areas-badge-${id3}`)).toContainText('1');
      await expect(page.getByTestId(`ocr-page-areas-badge-${id4}`)).toHaveCount(0);

      // Delete the template -> applied Page 5 areas remain untouched (fire-and-forget!).
      await page.getByTestId('ocr-tb-templates').click();
      await expect(page.locator('[data-template-name="Two-Zone Layout"]')).toBeVisible();
      await page.getByTestId('ocr-template-delete').click();
      await expect(page.getByTestId('ocr-templates-empty')).toBeVisible();
      await page.getByTestId('ocr-templates-close').click();
      await expect(page.getByTestId(`ocr-page-areas-badge-${id5}`)).toContainText('2');

      // 3. Scoped Clear Areas (All pages) + single-step Undo restores every cleared page!
      await page.getByTestId('ocr-tb-clear').click();
      await expect(page.getByTestId('ocr-scope-dialog')).toBeVisible();
      await page.getByTestId('ocr-scope-all').check();
      await page.getByTestId('ocr-scope-apply').click();

      await expect(page.getByTestId(`ocr-page-areas-badge-${id1}`)).toHaveCount(0);
      await expect(page.getByTestId(`ocr-page-areas-badge-${id5}`)).toHaveCount(0);

      await page.getByTestId('menu-edit').click();
      await page.getByTestId('menu-edit-undo').click();
      await expect(page.getByTestId(`ocr-page-areas-badge-${id1}`)).toContainText('2');
      await expect(page.getByTestId(`ocr-page-areas-badge-${id5}`)).toContainText('2');

      // 4. Non-destructive Preprocessing: Rotate CW, Manual Straighten, Manual Cut (Split/Unsplit/Crop), Reset.
      await pageRow(1).click();
      await page.getByTestId('ocr-tb-rotate-cw').click();
      await expect(pageRow(1)).toContainText('90°');

      await page.getByTestId('ocr-straighten-input').fill('2.5');
      await page.getByTestId('ocr-straighten-input').blur();
      await expect(page.getByTestId('ocr-straighten-input')).toHaveValue('2.5');

      // Manual Vertical Cut on Page 1 (which HAS 2 areas): Split buttons are disabled to disallow
      // splitting over existing areas, and the exit button is clearly labeled "Cancel".
      await page.getByTestId('ocr-tb-tool-cut-v').click();
      await expect(page.getByTestId('ocr-cut-guideline')).toBeVisible();
      await expect(page.getByTestId('ocr-cut-action-bar')).toBeVisible();
      await expect(page.getByTestId('ocr-cut-cancel')).toHaveText('Cancel');
      await expect(page.getByTestId('ocr-cut-split-lr')).toBeDisabled();
      await expect(page.getByTestId('ocr-cut-split-rl')).toBeDisabled();
      await page.getByTestId('ocr-cut-cancel').click();
      await expect(page.getByTestId('ocr-cut-action-bar')).toHaveCount(0);
      await expect(page.getByTestId('ocr-pages-count')).toContainText('10');

      // Switch to Page 4 (which has 0 areas) -> physical Split L->R increases page count 10 -> 11
      // with two brand-new UUID pages, and single-step Undo restores 10 pages.
      await pageRow(4).click();
      await page.getByTestId('ocr-tb-tool-cut-v').click();
      await expect(page.getByTestId('ocr-cut-split-lr')).toBeEnabled();
      await page.getByTestId('ocr-cut-split-lr').click();
      await expect(page.getByTestId('ocr-pages-count')).toContainText('11', { timeout: 15_000 });
      expect(await pageIdOf(4)).not.toBe(id4);

      await page.getByTestId('menu-edit').click();
      await page.getByTestId('menu-edit-undo').click();
      await expect(page.getByTestId('ocr-pages-count')).toContainText('10');
      expect(await pageIdOf(4)).toBe(id4);

      // Return to Page 1: Manual Horizontal Cut -> Crop Top, then Reset Page Transforms clears rotation/skew/crop.
      await pageRow(1).click();
      await page.getByTestId('ocr-tb-tool-cut-h').click();
      await expect(page.getByTestId('ocr-cut-guideline')).toHaveAttribute(
        'data-orientation',
        'horizontal',
      );
      await page.getByTestId('ocr-cut-crop-top').click();
      await page.getByTestId('ocr-cut-cancel').click();

      await pageRow(1).click({ button: 'right' });
      await page.getByTestId('ocr-page-context-menu-resetTransforms').click();
      await expect(page.getByTestId('ocr-straighten-input')).toHaveValue('0');
      await expect(pageRow(1)).not.toContainText('90°');

      // 5. Unignore Page 2 removes dimmed state & badge.
      await pageRow(2).click({ button: 'right' });
      await page.getByTestId('ocr-page-context-menu-ignore').click();
      await expect(pageRow(2)).toHaveAttribute('data-ignored', 'false');
      await expect(page.getByTestId(`ocr-page-ignored-badge-${id2}`)).toHaveCount(0);

      // 6. Page spine operations: Reorder (Move After Page), Extract to PNG, Insert PNG & PDF (with
      // page-count confirmation), Replace Page Image (with area-clear confirmation), and Delete + Undo.
      const spineWork = mkdtempSync(path.join(tmpdir(), 'mfbe-e2e-ocr-spine-'));
      try {
        // Reorder Page 1 -> Move After Page 3, then Undo back.
        await pageRow(1).click({ button: 'right' });
        await page.getByTestId('ocr-page-context-menu-reorderSubmenu').hover();
        await page.getByTestId('ocr-page-context-menu-reorderSubmenu-moveAfterPage').click();
        await expect(page.getByTestId('ocr-move-page-number-dialog')).toBeVisible();
        await page.getByTestId('ocr-move-page-number-dialog-input').fill('3');
        await page.getByTestId('ocr-move-page-number-dialog-button-ok').click();
        expect(await pageIdOf(3)).toBe(id1);
        await page.getByTestId('menu-edit').click();
        await page.getByTestId('menu-edit-undo').click();
        expect(await pageIdOf(1)).toBe(id1);

        // Extract Page 1 to standalone PNG file.
        const extractedPng = path.join(spineWork, 'extracted-p1.png');
        await core.enqueueDialog('dialog.saveFile', { path: extractedPng });
        await pageRow(1).click({ button: 'right' });
        await page.getByTestId('ocr-page-context-menu-extractPage').click();
        await expect.poll(() => existsSync(extractedPng), { timeout: 15_000 }).toBe(true);
        const pngHead = readFileSync(extractedPng).subarray(0, 8);
        expect(pngHead.equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(
          true,
        );

        // Insert a 2-page PDF after Page 1 via the unified Add Pages dialog (pre-set to After page 1);
        // inline PDF inspection shows "2 pages" and imports directly on Add without a redundant popup.
        const twoPagePdf = path.join(spineWork, 'insert-two.pdf');
        writeSyntheticMultiPagePdf(twoPagePdf, 2);
        await pageRow(1).click({ button: 'right' });
        await page.getByTestId('ocr-page-context-menu-insertSubmenu').hover();
        await page.getByTestId('ocr-page-context-menu-insertSubmenu-insertAfter').click();
        await expect(page.getByTestId('ocr-add-pages-dialog')).toBeVisible({ timeout: 10_000 });
        await expect(page.getByTestId('ocr-add-pages-placement')).toHaveValue('after');
        await expect(page.getByTestId('ocr-add-pages-placement-page')).toHaveValue('1');
        await core.enqueueDialog('dialog.openFile', { paths: [twoPagePdf] });
        await page.getByTestId('ocr-add-pages-choose-files').click();
        await expect(page.getByTestId('ocr-add-pages-row-0')).toContainText('2', {
          timeout: 15_000,
        });
        await expect(page.getByTestId('ocr-add-pages-confirm')).toContainText('2');
        await page.getByTestId('ocr-add-pages-confirm').click();
        await expect(page.getByTestId('ocr-add-pages-dialog')).toHaveCount(0);
        await expect(page.getByTestId('ocr-pages-count')).toContainText('12', { timeout: 20_000 });

        // Replace Page 1 image (which has 2 areas) -> confirms whether to clear areas -> click Yes.
        await core.enqueueDialog('dialog.openFile', { paths: [extractedPng] });
        await pageRow(1).click({ button: 'right' });
        await page.getByTestId('ocr-page-context-menu-replacePage').click();
        await expect(page.getByTestId('ocr-confirm-replace-page')).toBeVisible({ timeout: 10_000 });
        await page.getByTestId('ocr-confirm-replace-page-button-yes').click();
        await expect(page.getByTestId(`ocr-page-areas-badge-${id1}`)).toHaveCount(0, {
          timeout: 15_000,
        });

        // Delete Page 2 -> confirmation cites page number -> Yes deletes -> Undo restores!
        await pageRow(2).click();
        await pageRow(2).click({ button: 'right' });
        await page.getByTestId('ocr-page-context-menu-deletePages').click();
        await expect(page.getByTestId('ocr-confirm-delete-pages')).toBeVisible();
        await expect(page.getByTestId('ocr-confirm-delete-pages')).toContainText('2');
        await page.getByTestId('ocr-confirm-delete-pages-button-yes').click();
        await expect(page.getByTestId('ocr-pages-count')).toContainText('11');

        await page.getByTestId('menu-edit').click();
        await page.getByTestId('menu-edit-undo').click();
        await expect(page.getByTestId('ocr-pages-count')).toContainText('12');

        // Save project, navigate to Page 5 without dirtying (Save stays disabled), close and reopen ->
        // restores Page 5 automatically while Save stays disabled.
        const multiProjectPath = path.join(spineWork, 'multi-page-view.fb2ocr');
        await core.enqueueDialog('dialog.saveFile', { path: multiProjectPath });
        await page.getByTestId('ocr-tb-save').click();
        await expect.poll(() => existsSync(multiProjectPath), { timeout: 30_000 }).toBe(true);
        await expect(page.getByTestId('ocr-tb-save')).toBeDisabled();

        const id5Now = await pageIdOf(5);
        await pageRow(5).click();
        await expect(page.getByTestId('ocr-tb-page-of')).toHaveText('5 / 12');
        await expect(page.getByTestId('ocr-tb-save')).toBeDisabled();

        await page.getByTestId('menu-file').click();
        await page.getByTestId('menu-file-newMenu').hover();
        await page.getByTestId('menu-file-newMenu-new').click();
        await expect(page.getByTestId('app-root')).toHaveAttribute('data-editor-mode', 'fb2', {
          timeout: 15_000,
        });

        await core.enqueueDialog('dialog.openFile', { paths: [multiProjectPath] });
        await page.getByTestId('menu-file').click();
        await page.getByTestId('menu-file-openOcrProject').click();
        await expect(page.getByTestId('app-root')).toHaveAttribute('data-editor-mode', 'ocr', {
          timeout: 30_000,
        });
        await waitForPageImageLoaded(page);
        await expect(page.getByTestId('ocr-page-canvas')).toHaveAttribute('data-page-id', id5Now);
        await expect(page.getByTestId('ocr-tb-page-of')).toHaveText('5 / 12');
        await expect(page.getByTestId('ocr-tb-save')).toBeDisabled();
      } finally {
        rmSync(spineWork, { recursive: true, force: true });
      }
    } finally {
      await cleanupAllTemplates(core);
    }
  });

  test('US8: Auto-Analyze Layout conflict dialog, Scan Cleanup + per-image opt-in, AI 7-tool proofreading + Undo, and AI disabled silence', async ({
    core,
    page,
    standin,
  }) => {
    test.setTimeout(180_000);
    await standin.reset();
    await core.rpc('settings.set', {
      patch: {
        ocr: { folder: '', autoDetect: true, enabledLanguages: ['eng', 'rus'] },
        ai: {
          mode: 'custom',
          custom: { address: `${standin.url}/v1`, key: '', model: 'standin-chat' },
        },
        session: { aiPanelVisible: false },
      },
    });

    try {
      await core.openApp(page);
      await waitForStartupDocument(page);
      await openPdfInManualOcr(core, page, ocrPdf('scan-bilingual-ru-en.pdf'));

      // 1. Offline Auto-Analyze Layout defaults to All pages (session-sticky!) and NEVER sets Section Title.
      await page.getByTestId('ocr-tb-analyze').click();
      await expect(page.getByTestId('ocr-scope-dialog')).toBeVisible();
      await expect(page.getByTestId('ocr-scope-all')).toBeChecked();
      await page.getByTestId('ocr-scope-current').check();
      await page.getByTestId('ocr-scope-apply').click();

      await expect
        .poll(async () => page.locator('[data-testid^="ocr-area-"][data-area-id]').count(), {
          timeout: 30_000,
        })
        .toBeGreaterThan(0);
      await expect(page.getByTestId('ocr-tb-tool-select')).toBeEnabled();
      await expect(page.getByTestId('ocr-tb-tool-select')).toHaveAttribute('aria-checked', 'true');
      await expect(page.locator('[data-testid^="ocr-area-section-title-"]')).toHaveCount(0);
      const analyzedCount = await page.locator('[data-testid^="ocr-area-"][data-area-id]').count();

      // 2. Re-running Auto-Analyze remembers the session-sticky 'current' choice and shows Conflict Dialog (Replace default).
      await page.getByTestId('ocr-tb-analyze').click();
      await expect(page.getByTestId('ocr-scope-current')).toBeChecked();
      await page.getByTestId('ocr-scope-apply').click();
      await expect(page.getByTestId('ocr-analyze-conflict-dialog')).toBeVisible();
      await expect(page.getByTestId('ocr-analyze-conflict-replace')).toBeChecked();
      await page.getByTestId('ocr-analyze-conflict-cancel').click();
      await expect(page.locator('[data-testid^="ocr-area-"][data-area-id]')).toHaveCount(
        analyzedCount,
      );

      // Re-run and pick Skip -> leaves existing areas intact.
      await page.getByTestId('ocr-tb-analyze').click();
      await page.getByTestId('ocr-scope-current').check();
      await page.getByTestId('ocr-scope-apply').click();
      await expect(page.getByTestId('ocr-analyze-conflict-dialog')).toBeVisible();
      await page.getByTestId('ocr-analyze-conflict-skip').check();
      await page.getByTestId('ocr-analyze-conflict-proceed').click();
      await expect(page.locator('[data-testid^="ocr-area-"][data-area-id]')).toHaveCount(
        analyzedCount,
      );

      // 3. Scan Cleanup popover + per-image `applyPageCleanup` opt-in.
      await page.getByTestId('ocr-tb-cleanup').click();
      await expect(page.getByTestId('ocr-scan-cleanup-popover')).toBeVisible();
      await page.getByTestId('ocr-cleanup-bg-norm').check();
      await page.getByTestId('ocr-cleanup-invert').check();
      await expect(page.getByTestId('ocr-cleanup-bg-norm')).toBeChecked();
      await expect(page.getByTestId('ocr-cleanup-invert')).toBeChecked();
      await expect(page.getByTestId('ocr-tb-cleanup')).toHaveAttribute(
        'data-cleanup-active',
        'true',
      );
      await page.getByTestId('ocr-cleanup-close').click();

      const imgAreaId = await drawArea(page, 'ocr-tb-tool-image', 0.72, 0.72, 0.94, 0.92);
      await page.getByTestId('ocr-tb-tool-select').click();
      await page.getByTestId(`ocr-area-${imgAreaId}`).click({ force: true });
      await expect(page.getByTestId('ocr-tb-area-cleanup')).toHaveAttribute(
        'aria-pressed',
        'false',
      );
      await page.getByTestId('ocr-tb-area-cleanup').click();
      await expect(page.getByTestId('ocr-tb-area-cleanup')).toHaveAttribute('aria-pressed', 'true');

      // Reset Scan Cleanup before OCR recognition so text reads cleanly.
      await page.getByTestId('ocr-tb-cleanup').click();
      await page.getByTestId('ocr-cleanup-reset').click();
      await page.getByTestId('ocr-cleanup-close').click();
      await expect(page.getByTestId('ocr-tb-cleanup')).toHaveAttribute(
        'data-cleanup-active',
        'false',
      );

      // 4. Recognize the first Text area so AI Assistant can read & proofread it.
      const firstTextArea = page
        .locator('[data-testid^="ocr-area-"][data-area-type="text"]')
        .first();
      const textAreaId = await firstTextArea.getAttribute('data-area-id');
      expect(textAreaId).toBeTruthy();

      await page.getByTestId(`ocr-verify-recognize-${textAreaId}`).click();
      const verifyTextarea = page.getByTestId(`ocr-verify-textarea-${textAreaId}`);
      await expect
        .poll(async () => (await verifyTextarea.inputValue()).trim().length, { timeout: 30_000 })
        .toBeGreaterThan(0);
      const originalOcrText = await verifyTextarea.inputValue();

      // 5. Open AI Assistant in `'ocr'` mode: verify no-area hint while Image area is selected,
      // then select the recognized Text area (hint clears), test reference chip + 8-tool proofreading + Description edit.
      await ensureAssistantOn(page);
      await expect(page.getByTestId('ai-panel')).toBeVisible();
      await expect(page.getByTestId('ai-ocr-context-bar')).toBeVisible();
      await expect(page.getByTestId('ai-ocr-quick-actions')).toBeVisible();
      await page.getByTestId(`ocr-area-${imgAreaId}`).click({ force: true });
      await expect(page.getByTestId('ai-ocr-mode-hint')).toBeVisible();

      // Clicking "Ask AI" on the Verification card pins an explicit reference chip and clears the hint.
      await page.getByTestId(`ocr-verify-ai-${textAreaId}`).click();
      await expect(page.getByTestId(`ai-ocr-ref-chip-${textAreaId}`)).toBeVisible();
      await expect(page.getByTestId('ai-ocr-mode-hint')).toHaveCount(0);
      await page.getByTestId(`ai-ocr-ref-remove-${textAreaId}`).click();
      await expect(page.getByTestId(`ai-ocr-ref-chip-${textAreaId}`)).toHaveCount(0);

      await page.getByTestId(`ocr-verify-card-${textAreaId}`).click();
      await expect(page.getByTestId('ai-ocr-mode-hint')).toHaveCount(0);

      await standin.scenarios([
        {
          toolCalls: [
            { id: 'c1', name: 'get_ocr_area_text', arguments: {} },
            {
              id: 'c2',
              name: 'set_ocr_area_text',
              arguments: { text: 'AI Proofread OCR Paragraph.' },
            },
            {
              id: 'c3',
              name: 'set_description',
              arguments: { description: { titleInfo: { bookTitle: 'AI Proofread Book' } } },
            },
          ],
        },
        { text: 'Proofread the active OCR area and updated the book title.' },
      ]);

      const beforeReq = await page.evaluate<string | null>(
        'window.__mfbeTest?.ai?.lastRequest?.()?.id ?? null',
      );
      await page.getByTestId('ai-input').fill('Proofread the active area and set the title');
      await page.getByTestId('ai-input').press('Enter');

      await expect
        .poll(() =>
          page.evaluate<string | null>('window.__mfbeTest?.ai?.lastRequest?.()?.id ?? null'),
        )
        .not.toBe(beforeReq);
      await expect(page.getByTestId('ai-send')).toBeVisible();

      // Verify both area text and Description updated.
      await expect(verifyTextarea).toHaveValue('AI Proofread OCR Paragraph.');
      await expect(page.getByTestId(`ocr-verify-edited-${textAreaId}`)).toBeVisible();

      await page.getByTestId('view-description').click();
      await expect(page.getByTestId('description-book-title')).toHaveValue('AI Proofread Book');
      await page.getByTestId('view-page').click();

      // Verify strictly scoped Manual OCR tools advertised (core + workflow + Help + enable_tool_group;
      // zero FB2/table/script/Batch tools, and font_training deferred) and zero binary/image/PDF data leaked.
      const requests = await standin.requests();
      const chatReq = requests.find((r) => r.path.endsWith('/chat/completions'));
      expect(chatReq).toBeTruthy();
      const chatBody = chatReq!.body as {
        messages: Array<{ role: string; content: string }>;
        tools?: Array<{ function: { name: string } }>;
      };
      const toolNames = (chatBody.tools ?? []).map((t) => t.function.name);
      expect(toolNames).toEqual([
        'get_context',
        'get_description',
        'validate',
        'get_schema',
        'set_description',
        'list_ocr_page_areas',
        'get_ocr_area_text',
        'set_ocr_area_text',
        'get_ocr_project_status',
        'list_ocr_pages',
        'find_ocr_uncertain_words',
        'prepare_ocr_pages',
        'manage_ocr_areas',
        'run_ocr_action',
        'get_ocr_accuracy_rules',
        'update_ocr_accuracy_rules',
        'propose_ocr_generate_fb2',
        'search_help',
        'read_help_topic',
        'enable_tool_group',
      ]);
      const serializedReq = JSON.stringify(chatBody);
      expect(serializedReq).not.toContain('data:image/');
      expect(serializedReq).not.toContain('%PDF-');

      // One-step Undo reverts BOTH the AI area text edit and the Description title edit atomically!
      await page.getByTestId('menu-edit').click();
      await page.getByTestId('menu-edit-undo').click();
      await expect(verifyTextarea).toHaveValue(originalOcrText);
      await page.getByTestId('view-description').click();
      await expect(page.getByTestId('description-book-title')).not.toHaveValue('AI Proofread Book');
      await page.getByTestId('view-page').click();

      // 6. When AI is disabled in Settings, AI panel, splitter, DisabledPanel, card Ask AI buttons, and menu item vanish completely.
      await core.rpc('settings.set', {
        patch: { ai: { mode: 'disabled' } },
      });
      await expect(page.getByTestId('ai-panel')).toHaveCount(0);
      await expect(page.getByTestId('ai-disabled-panel')).toHaveCount(0);
      await expect(page.getByTestId('ai-splitter')).toHaveCount(0);
      await expect(page.getByTestId(`ocr-verify-ai-${textAreaId}`)).toHaveCount(0);
      await page.getByTestId('menu-view').click();
      await expect(page.getByTestId('menu-view-aiToggle')).toHaveCount(0);
      await page.keyboard.press('Escape');
    } finally {
      await core
        .rpc('settings.set', {
          patch: {
            ai: null,
            session: { aiPanelVisible: false },
          },
        })
        .catch(() => {});
    }
  });

  test(
    'SC-002: 200-page PDF virtualized sidebar, < 2 s template apply, and < 1 s page jump render',
    // Runs under @perf (--workers=1) so competing Playwright workers do not distort the timing budgets.
    { tag: '@perf' },
    async ({ core, page }) => {
      test.setTimeout(120_000);
      await cleanupAllTemplates(core);
      const workDir = mkdtempSync(path.join(tmpdir(), 'mfbe-e2e-ocr-perf-'));
      try {
        const pdf200Path = path.join(workDir, 'perf-200p.pdf');
        writeSyntheticMultiPagePdf(pdf200Path, 200);

        await core.openApp(page);
        await waitForStartupDocument(page);
        await openPdfInManualOcr(core, page, pdf200Path, 90_000);

        await expect(page.getByTestId('ocr-pages-count')).toContainText('200');

        // Virtualized thumbnail list must NOT eagerly mount all 200 rows.
        const mountedRows = await page.locator('[data-testid^="ocr-page-item-"]').count();
        expect(mountedRows).toBeGreaterThan(0);
        expect(mountedRows).toBeLessThan(40);

        // Draw 2 areas on page 1, save template, and apply to all 200 pages within < 2000 ms.
        await drawArea(page, 'ocr-tb-tool-text', 0.1, 0.1, 0.9, 0.8);
        await drawArea(page, 'ocr-tb-tool-ignored', 0.1, 0.85, 0.9, 0.95);

        await page.getByTestId('ocr-tb-templates').click();
        await page.getByTestId('ocr-template-save-current').click();
        await page.getByTestId('ocr-save-template-input-input').fill('Perf 200 Template');
        await page.getByTestId('ocr-save-template-input-button-ok').click();
        await expect(page.locator('[data-template-name="Perf 200 Template"]')).toBeVisible();

        await page.getByTestId('ocr-template-apply').click();
        await page.getByTestId('ocr-scope-all').check();

        const applyStart = Date.now();
        await page.getByTestId('ocr-scope-apply').click();
        await expect(page.getByTestId('ocr-scope-dialog')).toHaveCount(0);
        await expect(page.getByTestId('ocr-templates-dialog')).toHaveCount(0);
        const applyMs = Date.now() - applyStart;
        expect(applyMs).toBeLessThan(2000);

        // Jump to page 100 by scrolling sidebar and selecting it; assert render completes in < 1000 ms.
        const list = page.getByTestId('ocr-pages-list');
        await list.evaluate((el) => {
          el.scrollTop = 99 * 136;
        });
        const row100 = page.locator('[data-page-index="100"]');
        await expect(row100).toBeVisible({ timeout: 5000 });
        const id100 = await row100.getAttribute('data-page-id');
        expect(id100).toBeTruthy();

        const navStart = Date.now();
        await row100.click();
        await expect(page.getByTestId('ocr-page-canvas')).toHaveAttribute('data-page-id', id100!);
        await waitForPageImageLoaded(page);
        const navMs = Date.now() - navStart;
        expect(navMs).toBeLessThan(1000);
        await expect(page.getByTestId(`ocr-page-areas-badge-${id100}`)).toContainText('2');
      } finally {
        await cleanupAllTemplates(core);
        rmSync(workDir, { recursive: true, force: true });
      }
    },
  );
});
