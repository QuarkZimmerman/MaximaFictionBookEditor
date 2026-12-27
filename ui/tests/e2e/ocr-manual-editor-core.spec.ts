/**
 * Feature 025 (T071; US1–US5): Headless Playwright E2E journey for Manual OCR Editor core flow.
 *
 * Verifies:
 * - Clean searchable PDFs import directly with zero Automatic/Manual prompt.
 * - Scanned PDFs prompt Automatic vs Manual OCR; Automatic preserves Feature 020 import, while
 *   Manual opens the isolated `'ocr'` workspace (PDF Pages sidebar, Page & Description views only,
 *   OCR menu & toolbar visible, FB2 menus/toolbars disabled/hidden, Binary Objects hidden with live
 *   `<OcrCoverPreview />`).
 * - Direct *File > Import > PDF File (Manual OCR)...* entry works on any PDF.
 * - Batch Converter remains strictly non-interactive on scanned PDFs (zero mode-choice prompt).
 * - Drawing Text (+ Section Title + language), Notes, Image (+ Cover), and Ignored areas; single-
 *   area & scoped OCR preserving manually edited text; Verification Pane editing; self-contained
 *   `.fb2ocr` save, source PDF deletion, and reopen via *File > Open* (`doc.open` redirect) and
 *   *File > Open OCR Project...*; and Generate FB2 (unsaved prompt, summary/options dialog, valid
 *   FB2 2.1 output in memory with restored FB2 UI & Binary Objects).
 * - Empty-project Generate FB2 guard and embedded PDF text extraction without Tesseract.
 */

import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Page } from '@playwright/test';

import { makeTempDir, openBatchDialog, resetBatchSettings } from './fixtures/batchHelpers';
import { expect, shownDocId, test, waitForStartupDocument, type CoreHandle } from './fixtures/core';
import { bookXml } from './fixtures/epubImport';
import { importPdfViaMenu, pdfImportDone } from './fixtures/pdfImport';

const OCR_PDFS = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../tests/fixtures/pdf/ocr',
);
const ocrPdf = (name: string): string => path.join(OCR_PDFS, name);

async function openPdfInManualOcr(core: CoreHandle, page: Page, filePath: string): Promise<void> {
  await core.enqueueDialog('dialog.openFile', { paths: [filePath] });
  await page.getByTestId('menu-file').click({ timeout: 15_000 });
  await page.getByTestId('menu-file-import').hover({ timeout: 15_000 });
  await page.getByTestId('menu-file-import-importPdfManualOcr').click({ timeout: 15_000 });

  // Answer unsaved-changes prompt if the previous document was dirty.
  const saveDialog = page.getByRole('dialog').filter({ hasText: 'Save changes to' });
  const asked = await saveDialog
    .waitFor({ state: 'visible', timeout: 1500 })
    .then(() => true)
    .catch(() => false);
  if (asked) {
    await saveDialog.getByRole('button', { name: 'No' }).click({ timeout: 10_000 });
  }

  await expect(page.getByTestId('app-root')).toHaveAttribute('data-editor-mode', 'ocr', {
    timeout: 30_000,
  });
  await expect(page.getByTestId('ocr-page-canvas')).toBeVisible({ timeout: 20_000 });
  await waitForPageImageLoaded(page);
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

  const canvas = page.getByTestId('ocr-page-canvas');
  const box = await canvas.boundingBox();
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

test.describe('Feature 025 (US1–US5): Manual OCR Editor core lifecycle', () => {
  test.beforeEach(async ({ core }) => {
    test.skip(!core.hasCore, 'needs mfbe-core (MFBE_CORE_BIN)');
  });

  test('US1: searchable PDF skips prompt, scanned PDF prompts Auto vs Manual, workspace isolation, and Batch Converter stays non-interactive', async ({
    core,
    page,
  }) => {
    test.setTimeout(180_000);
    await core.rpc('settings.set', {
      patch: {
        imports: { pdf: { useOcr: true } },
        ocr: { folder: '', autoDetect: true, enabledLanguages: ['eng', 'rus'] },
      },
    });
    await core.openApp(page);
    await waitForStartupDocument(page);

    // 1. Clean searchable PDF imports directly without showing the Automatic/Manual prompt.
    let choiceSeenOnClean = false;
    const cleanBefore = await importPdfViaMenu(core, page, ocrPdf('clean-ocr-layer.pdf'), {
      useOcr: true,
    });
    const cleanCheck = page
      .getByTestId('ocr-mode-choice-dialog')
      .waitFor({ state: 'visible', timeout: 5000 })
      .then(() => {
        choiceSeenOnClean = true;
      })
      .catch(() => {});
    await pdfImportDone(page, cleanBefore, 60_000);
    await cleanCheck;
    expect(choiceSeenOnClean).toBe(false);
    await expect(page.getByTestId('app-root')).toHaveAttribute('data-editor-mode', 'fb2');
    await expect(page.getByTestId('menu-ocr')).toHaveCount(0);

    // 2. Scanned PDF shows the Automatic vs Manual OCR prompt -> Automatic OCR succeeds as before.
    const autoBefore = await importPdfViaMenu(core, page, ocrPdf('scan-bilingual-ru-en.pdf'), {
      useOcr: true,
    });
    await expect(page.getByTestId('ocr-mode-choice-dialog')).toBeVisible({ timeout: 25_000 });
    await page.getByTestId('ocr-choice-auto').click();
    const autoSummary = await pdfImportDone(page, autoBefore, 90_000);
    expect(autoSummary).toContain('OCR');
    await expect(page.getByTestId('app-root')).toHaveAttribute('data-editor-mode', 'fb2');

    // 3. Scanned PDF -> Manual OCR transitions into isolated `'ocr'` workspace.
    await importPdfViaMenu(core, page, ocrPdf('scan-bilingual-ru-en.pdf'), { useOcr: true });
    await expect(page.getByTestId('ocr-mode-choice-dialog')).toBeVisible({ timeout: 25_000 });
    await page.getByTestId('ocr-choice-manual').click();

    await expect(page.getByTestId('app-root')).toHaveAttribute('data-editor-mode', 'ocr', {
      timeout: 30_000,
    });
    await expect(page.getByTestId('ocr-pages-sidebar')).toBeVisible();
    await expect(page.getByTestId('panel-page')).toBeVisible();
    await expect(page.getByTestId('ocr-toolbar')).toBeVisible();
    await expect(page.getByTestId('menu-ocr')).toBeVisible();

    // Only Page and Description views exist in the switcher, with Recognized Text toggle on the right;
    // Body/Source/Styles & FB2 bars are hidden.
    await expect(page.getByTestId('view-page')).toBeVisible();
    await expect(page.getByTestId('view-description')).toBeVisible();
    await expect(
      page.getByTestId('view-switcher').getByTestId('ocr-tb-verification-pane'),
    ).toBeVisible();
    await expect(page.getByTestId('view-body')).toHaveCount(0);
    await expect(page.getByTestId('view-source')).toHaveCount(0);
    await expect(page.getByTestId('view-styles')).toHaveCount(0);
    await expect(page.getByTestId('toolbar-scripts')).toHaveCount(0);
    await expect(page.getByTestId('linksbar')).toHaveCount(0);
    await expect(page.getByTestId('tablebar')).toHaveCount(0);

    // Completely inapplicable top-level menus are hidden in Manual OCR mode; Tools remains visible.
    await expect(page.getByTestId('menu-add')).toHaveCount(0);
    await expect(page.getByTestId('menu-style')).toHaveCount(0);
    await expect(page.getByTestId('menu-scripts')).toHaveCount(0);

    // View menu uses radio dot (●) for active view choice and checkmark (✓) for panel toggles.
    await page.getByTestId('menu-view').click();
    await expect(page.getByTestId('menu-view-page')).toHaveAttribute('role', 'menuitemradio');
    await expect(page.getByTestId('menu-view-page')).toHaveAttribute('aria-checked', 'true');
    await expect(page.getByTestId('menu-view-tree')).toHaveAttribute('role', 'menuitemcheckbox');
    await page.keyboard.press('Escape');

    // FB2-only menus & tools are disabled in Manual OCR mode.
    await page.getByTestId('menu-tools').click();
    await expect(page.getByTestId('menu-tools-words')).toHaveAttribute('aria-disabled', 'true');
    await expect(page.getByTestId('menu-tools-spellcheck')).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    await page.keyboard.press('Escape');

    await page.getByTestId('menu-file').click();
    await page.getByTestId('menu-file-export').hover();
    await expect(page.getByTestId('menu-file-export-exportPdf')).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    await expect(page.getByTestId('menu-file-export-exportEpub')).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    await page.keyboard.press('Escape');

    // Description view hides Binary Objects and File Info, showing the OCR Cover Preview instead.
    await page.getByTestId('view-description').click();
    await expect(page.getByTestId('ocr-cover-preview')).toBeVisible();
    await expect(page.getByTestId('ocr-cover-preview-empty')).toBeVisible();
    await expect(page.getByTestId('description-binaries')).toHaveCount(0);
    await expect(page.getByTestId('description-file-info')).toHaveCount(0);

    // Exit Manual OCR cleanly back to FB2 mode.
    await page.getByTestId('menu-file').click();
    await page.getByTestId('menu-file-newMenu').hover();
    await page.getByTestId('menu-file-newMenu-new').click();
    await expect(page.getByTestId('app-root')).toHaveAttribute('data-editor-mode', 'fb2', {
      timeout: 15_000,
    });
    await expect(page.getByTestId('menu-ocr')).toHaveCount(0);

    // 4. Batch Converter converts scanned PDF unattended with zero Automatic/Manual prompt.
    resetBatchSettings(core.dataDir);
    const work = makeTempDir('mfbe-e2e-ocr-batch');
    try {
      const srcDir = path.join(work, 'src');
      const outDir = path.join(work, 'out');
      mkdirSync(srcDir, { recursive: true });
      mkdirSync(outDir, { recursive: true });
      copyFileSync(ocrPdf('scan-bilingual-ru-en.pdf'), path.join(srcDir, 'scan.pdf'));

      await openBatchDialog(page);
      await page.getByTestId('batch-dir-import').click();
      await page.getByTestId('batch-import-all').uncheck();
      await page.getByTestId('batch-import-fmt-pdf').check();
      await page.getByTestId('batch-source-input').fill(srcDir);
      await page.getByTestId('batch-in-place').uncheck();
      await page.getByTestId('batch-destination-input').fill(outDir);
      await page.getByTestId('batch-zip-output').uncheck();
      await page.getByTestId('dialog-batch-converter-button-start').click();

      await expect(page.getByTestId('batch-report-view')).toBeVisible({ timeout: 90_000 });
      await expect(page.getByTestId('ocr-mode-choice-dialog')).toHaveCount(0);
      expect(existsSync(path.join(outDir, 'scan.fb2'))).toBe(true);
      await page.getByTestId('dialog-batch-converter-button-close').click();
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  test('US2–US5: areas, cover, OCR + edited-text protection, self-contained .fb2ocr round-trip after deleting source PDF, and Generate FB2', async ({
    core,
    page,
  }) => {
    test.setTimeout(180_000);
    await core.rpc('settings.set', {
      patch: {
        ocr: { folder: '', autoDetect: true, enabledLanguages: ['eng', 'rus'] },
      },
    });
    await core.openApp(page);
    await waitForStartupDocument(page);

    const workDir = mkdtempSync(path.join(tmpdir(), 'mfbe-e2e-ocr-core-'));
    try {
      const copiedPdf = path.join(workDir, 'source-scan.pdf');
      const projectPath = path.join(workDir, 'manual-book.fb2ocr');
      copyFileSync(ocrPdf('scan-bilingual-ru-en.pdf'), copiedPdf);

      // Direct Manual OCR open via File -> Import -> PDF File (Manual OCR)...
      await openPdfInManualOcr(core, page, copiedPdf);

      // Fresh empty page starts in Fit Page view + Draw Text mode; Save is enabled (unsaved new project);
      // Select, Clear, and Recognize stay disabled until an area exists.
      await expect(page.getByTestId('ocr-viewport-bar')).toBeVisible();
      await expect(page.getByTestId('ocr-tb-fit-page')).toHaveAttribute('aria-pressed', 'true');
      await expect(page.getByTestId('ocr-tb-save')).toBeEnabled();
      await expect(page.getByTestId('ocr-mode-strip')).toBeVisible();
      await expect(page.getByTestId('ocr-canvas-hint')).toBeVisible();
      await expect(page.getByTestId('ocr-tb-tool-select')).toBeDisabled();
      await expect(page.getByTestId('ocr-tb-tool-text')).toHaveAttribute('aria-checked', 'true');
      await expect(page.getByTestId('ocr-tb-clear')).toBeDisabled();
      await expect(page.getByTestId('ocr-tb-recognize')).toBeDisabled();

      // Draw a temporary area, select it, delete it with the keyboard Del key, and verify removal.
      const tempAreaId = await drawArea(page, 'ocr-tb-tool-text', 0.1, 0.1, 0.4, 0.25);
      await page.getByTestId('ocr-tb-tool-select').click();
      await page.getByTestId(`ocr-area-${tempAreaId}`).click({ force: true });
      await page.keyboard.press('Delete');
      await expect(page.getByTestId(`ocr-area-${tempAreaId}`)).toHaveCount(0);

      // Draw Text (Section Title), Text (body), Notes, Image (Cover), and Ignored areas.
      const titleAreaId = await drawArea(page, 'ocr-tb-tool-text', 0.06, 0.04, 0.94, 0.24);
      await expect(page.getByTestId('ocr-tb-area-inspector')).toBeVisible();
      await expect(page.getByTestId('ocr-tb-tool-select')).toBeEnabled();
      await expect(page.getByTestId('ocr-tb-clear')).toBeEnabled();
      await expect(page.getByTestId('ocr-tb-recognize')).toBeEnabled();
      await page.getByTestId('ocr-tb-semantic-role').selectOption('heading1');
      // Move pointer away from the expanded area border so :hover does not hide the badge strip.
      await page.mouse.move(5, 5);
      await expect(page.getByTestId(`ocr-area-role-${titleAreaId}`)).toBeVisible();
      await expect(page.getByTestId(`ocr-area-role-${titleAreaId}`)).toHaveAttribute(
        'data-role',
        'heading1',
      );
      await page.getByTestId('ocr-tb-area-lang').selectOption('eng');
      await expect(page.getByTestId(`ocr-area-lang-${titleAreaId}`)).toContainText('eng');

      const bodyAreaId = await drawArea(page, 'ocr-tb-tool-text', 0.06, 0.26, 0.94, 0.62);
      const notesAreaId = await drawArea(page, 'ocr-tb-tool-text', 0.06, 0.64, 0.6, 0.8);
      await page.getByTestId(`ocr-verify-role-${notesAreaId}`).selectOption('note');
      await expect(page.getByTestId(`ocr-area-${notesAreaId}`)).toHaveAttribute(
        'data-semantic-role',
        'note',
      );
      const imageAreaId = await drawArea(page, 'ocr-tb-tool-image', 0.64, 0.64, 0.94, 0.86);
      const ignoredAreaId = await drawArea(page, 'ocr-tb-tool-ignored', 0.06, 0.88, 0.94, 0.96);

      await expect(page.getByTestId(`ocr-area-${ignoredAreaId}`)).toHaveAttribute(
        'data-area-type',
        'ignored',
      );

      // Mark Image area as Cover and verify live Cover Preview + Book Title in Description view.
      await page.getByTestId('ocr-tb-tool-select').click();
      await page.getByTestId(`ocr-area-${imageAreaId}`).click({ force: true });
      await page.getByTestId('ocr-tb-cover').click();
      await expect(page.getByTestId(`ocr-area-cover-badge-${imageAreaId}`)).toBeVisible();

      await page.getByTestId('view-description').click();
      await expect(page.getByTestId('ocr-cover-preview-image')).toBeVisible({ timeout: 15_000 });
      await page.getByTestId('description-book-title').fill('Manual OCR Chronicle');
      await page.getByTestId('view-page').click();

      // Single-area OCR via area context menu on the Section Title area.
      await page.getByTestId(`ocr-area-${titleAreaId}`).click({ button: 'right', force: true });
      await expect(page.getByTestId('ocr-area-context-menu')).toBeVisible();
      await page.getByTestId('ocr-area-context-menu-recognize').click();

      const titleTextarea = page.getByTestId(`ocr-verify-textarea-${titleAreaId}`);
      await expect(titleTextarea).toBeVisible({ timeout: 20_000 });
      await expect
        .poll(async () => (await titleTextarea.innerText()).trim().length, { timeout: 30_000 })
        .toBeGreaterThan(0);

      // Proofread the recognized text in the Verification Pane -> becomes userEdited.
      await titleTextarea.fill('Chapter One: The Lantern');
      await expect(page.getByTestId(`ocr-verify-edited-${titleAreaId}`)).toBeVisible();

      // Scoped Recognize (Current page, default overwrite=false) recognizes remaining areas
      // WITHOUT overwriting the user-edited title area.
      await page.getByTestId('ocr-tb-recognize').click();
      await expect(page.getByTestId('ocr-scope-dialog')).toBeVisible();
      await page.getByTestId('ocr-scope-current').check();
      await page.getByTestId('ocr-scope-apply').click();

      const bodyTextarea = page.getByTestId(`ocr-verify-textarea-${bodyAreaId}`);
      await expect
        .poll(async () => (await bodyTextarea.innerText()).trim().length, { timeout: 45_000 })
        .toBeGreaterThan(0);
      await expect(page.getByTestId('modal-job')).toHaveCount(0, { timeout: 45_000 });
      await expect(titleTextarea).toHaveText('Chapter One: The Lantern');

      // Also put clean note text so we can verify `<body name="notes">` in generated FB2.
      const notesTextarea = page.getByTestId(`ocr-verify-textarea-${notesAreaId}`);
      await notesTextarea.fill('Footnote verified in Manual OCR mode.');
      await expect(notesTextarea).toHaveText('Footnote verified in Manual OCR mode.');
      await expect(page.getByTestId(`ocr-verify-edited-${notesAreaId}`)).toBeVisible();

      // Save self-contained `.fb2ocr` project -> Save button disables once clean.
      await core.enqueueDialog('dialog.saveFile', { path: projectPath });
      await page.getByTestId('ocr-tb-save').click();
      await expect.poll(() => existsSync(projectPath), { timeout: 30_000 }).toBe(true);
      await expect(page).toHaveTitle(/^manual-book\.fb2ocr - /, { timeout: 10_000 });
      await expect(page.getByTestId('ocr-tb-save')).toBeDisabled();

      // Switching zoom mode after save does NOT dirty the project (Save stays disabled),
      // yet is remembered externally so reopening restores Fit Width without touching `.fb2ocr`.
      await page.getByTestId('ocr-tb-fit-width').click();
      await expect(page.getByTestId('ocr-tb-fit-width')).toHaveAttribute('aria-pressed', 'true');
      await expect(page.getByTestId('ocr-tb-save')).toBeDisabled();

      // Delete the original source PDF on disk to prove `.fb2ocr` is 100% self-contained!
      unlinkSync(copiedPdf);
      expect(existsSync(copiedPdf)).toBe(false);

      // Leave OCR mode into FB2 mode.
      await page.getByTestId('menu-file').click();
      await page.getByTestId('menu-file-newMenu').hover();
      await page.getByTestId('menu-file-newMenu-new').click();
      await expect(page.getByTestId('app-root')).toHaveAttribute('data-editor-mode', 'fb2', {
        timeout: 15_000,
      });

      // Reopen `.fb2ocr` via standard *File -> Open* (`doc.open` `ocrProjectDetected` redirect):
      // restores remembered Fit Width view and keeps Save disabled while clean.
      await core.enqueueDialog('dialog.openFile', { paths: [projectPath] });
      await page.getByTestId('menu-file').click();
      await page.getByTestId('menu-file-open').click();
      await expect(page.getByTestId('app-root')).toHaveAttribute('data-editor-mode', 'ocr', {
        timeout: 30_000,
      });
      await waitForPageImageLoaded(page);
      await expect(page.getByTestId('ocr-tb-fit-width')).toHaveAttribute('aria-pressed', 'true');
      await expect(page.getByTestId('ocr-tb-save')).toBeDisabled();
      await expect(page.getByTestId(`ocr-area-${titleAreaId}`)).toBeVisible();
      await expect(page.getByTestId(`ocr-area-${imageAreaId}`)).toHaveAttribute(
        'data-cover',
        'true',
      );
      await page.getByTestId(`ocr-area-${imageAreaId}`).click({ force: true });
      await page.mouse.move(5, 5);
      await expect(page.getByTestId(`ocr-area-cover-badge-${imageAreaId}`)).toBeVisible();
      await expect(page.getByTestId(`ocr-verify-textarea-${titleAreaId}`)).toHaveText(
        'Chapter One: The Lantern',
      );

      // Also verify *File -> Open OCR Project...* works identically.
      await page.getByTestId('menu-file').click();
      await page.getByTestId('menu-file-newMenu').hover();
      await page.getByTestId('menu-file-newMenu-new').click();
      await expect(page.getByTestId('app-root')).toHaveAttribute('data-editor-mode', 'fb2', {
        timeout: 15_000,
      });
      await core.enqueueDialog('dialog.openFile', { paths: [projectPath] });
      await page.getByTestId('menu-file').click();
      await page.getByTestId('menu-file-openOcrProject').click();
      await expect(page.getByTestId('app-root')).toHaveAttribute('data-editor-mode', 'ocr', {
        timeout: 30_000,
      });
      await waitForPageImageLoaded(page);

      // Dirty the project slightly to trigger the Generate FB2 unsaved prompt.
      await page
        .getByTestId(`ocr-verify-textarea-${titleAreaId}`)
        .fill('Chapter One: The Lantern!');

      // Generate FB2 -> unsaved prompt (Don't Save) -> summary/options dialog -> FB2 2.1 in memory!
      await page.getByTestId('ocr-tb-generate-fb2').click();
      await expect(page.getByTestId('ocr-generate-unsaved-prompt')).toBeVisible({
        timeout: 10_000,
      });
      await page.getByTestId('ocr-generate-unsaved-prompt-button-no').click();

      await expect(page.getByTestId('ocr-generate-fb2-dialog')).toBeVisible({ timeout: 10_000 });
      await expect(page.getByTestId('ocr-generate-rejoin-hyphens')).toBeChecked();
      await expect(page.getByTestId('ocr-generate-merge-paragraphs')).toBeChecked();
      await page.getByTestId('ocr-generate-confirm').click();

      await expect(page.getByTestId('app-root')).toHaveAttribute('data-editor-mode', 'fb2', {
        timeout: 60_000,
      });
      await expect(page.getByTestId('menu-ocr')).toHaveCount(0);
      await expect(page.getByTestId('view-body')).toBeVisible();
      await expect(page.getByTestId('view-source')).toBeVisible();
      await expect(page.getByTestId('view-styles')).toBeVisible();

      // Binary Objects and File Info sections are restored inside Description view.
      await page.getByTestId('view-description').click();
      await expect(page.getByTestId('description-binaries')).toBeVisible();
      await expect(page.getByTestId('description-file-info')).toBeVisible();

      // Verify generated FB2 XML structure, edited text preservation, notes body, cover, and validity.
      const xml = await bookXml(core, page);
      expect(xml).toContain('<book-title>Manual OCR Chronicle</book-title>');
      expect(xml).toContain('Chapter One: The Lantern!');
      expect(xml).toContain('<body name="notes">');
      expect(xml).toContain('Footnote verified in Manual OCR mode.');
      expect(xml).toContain('<coverpage>');
      expect(xml).toContain('<binary ');

      // Switch back to Body view to validate the generated FB2 2.1 document against the schema.
      await page.getByTestId('view-body').click();
      const docId = await shownDocId(page);
      expect(docId).toBeTruthy();
      const validation = await core.rpcJob<{
        issues: Array<{ severity: string; code: string; message?: string }>;
      }>('doc.validate', {
        docId,
      });
      expect(validation.issues.filter((issue) => issue.severity === 'error')).toEqual([]);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  test('US3 & US5: empty-project Generate FB2 guard and embedded PDF text extraction without OCR', async ({
    core,
    page,
  }) => {
    test.setTimeout(120_000);
    await core.openApp(page);
    await waitForStartupDocument(page);

    await openPdfInManualOcr(core, page, ocrPdf('clean-ocr-layer.pdf'));

    // Empty-project guard fires when zero areas exist and lets the user cancel safely.
    await page.getByTestId('ocr-tb-generate-fb2').click();
    await expect(page.getByTestId('ocr-empty-project-dialog')).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId('ocr-empty-auto-analyze')).toBeVisible();
    await page.getByTestId('ocr-empty-cancel').click();
    await expect(page.getByTestId('ocr-empty-project-dialog')).toHaveCount(0);
    await expect(page.getByTestId('app-root')).toHaveAttribute('data-editor-mode', 'ocr');

    // Draw a Text area over searchable content: verify [Recognized | Embedded] switcher + preview + Copy Embedded Text.
    const areaId = await drawArea(page, 'ocr-tb-tool-text', 0.05, 0.05, 0.95, 0.9);
    await expect(page.getByTestId(`ocr-verify-embedded-bar-${areaId}`)).toBeVisible();
    const embeddedTab = page.getByTestId(`ocr-verify-tab-embedded-${areaId}`);
    await embeddedTab.click();
    const embeddedPreview = page.getByTestId(`ocr-verify-embedded-text-${areaId}`);
    await expect(embeddedPreview).toBeVisible({ timeout: 15_000 });
    await expect(embeddedPreview).toHaveAttribute('readonly', '');
    await expect
      .poll(async () => (await embeddedPreview.inputValue()).trim().length, { timeout: 15_000 })
      .toBeGreaterThan(10);

    // Switching back to Recognized before copying must still leave Recognized empty (read-only preview!).
    await page.getByTestId(`ocr-verify-tab-recognized-${areaId}`).click();
    const textarea = page.getByTestId(`ocr-verify-textarea-${areaId}`);
    await expect(textarea).toHaveText('');

    // Clicking Copy Embedded Text copies the embedded text into the editable Recognized editor.
    const extractBtn = page.getByTestId(`ocr-verify-extract-${areaId}`);
    await expect(extractBtn).toBeEnabled({ timeout: 10_000 });
    await extractBtn.click();

    await expect
      .poll(async () => (await textarea.innerText()).trim().length, { timeout: 15_000 })
      .toBeGreaterThan(10);
  });

  test('New OCR split button, Mark Entire Page as Image, Cover clearing guard, Recognize All, and Verification spellcheck', async ({
    core,
    page,
  }) => {
    test.setTimeout(120_000);
    await core.openApp(page);
    await waitForStartupDocument(page);

    // 1. Toolbar New split button offers OCR option with its own icon and does not touch Startup mode.
    await page.getByTestId('toolbar-file.new-dropdown').click();
    await expect(page.getByTestId('toolbar-file.new-menu-ocr')).toBeVisible();
    await page.getByTestId('toolbar-file.new-menu-ocr').click();
    await expect(page.getByTestId('toolbar-file.new')).toHaveAttribute('data-active-action', 'ocr');
    await expect(page.getByTestId('toolbar-file.new').locator('img')).toHaveAttribute(
      'src',
      /id_file_new_ocr\.png/,
    );

    // 2. Click the primary New button (now in OCR mode) to start a new Manual OCR project and
    // auto-open the unified Add Pages dialog; choose a scan-only PDF and confirm to populate pages.
    await page.getByTestId('toolbar-file.new').click();
    await expect(page.getByTestId('app-root')).toHaveAttribute('data-editor-mode', 'ocr', {
      timeout: 30_000,
    });
    await expect(page.getByTestId('ocr-add-pages-dialog')).toBeVisible({ timeout: 15_000 });
    await core.enqueueDialog('dialog.openFile', { paths: [ocrPdf('scan-en-10p.pdf')] });
    await page.getByTestId('ocr-add-pages-choose-files').click();
    await expect(page.getByTestId('ocr-add-pages-confirm')).toBeEnabled({ timeout: 20_000 });
    await page.getByTestId('ocr-add-pages-confirm').click();
    await expect(page.getByTestId('ocr-add-pages-dialog')).toHaveCount(0);
    await expect(page.getByTestId('ocr-page-canvas')).toBeVisible({ timeout: 30_000 });
    await waitForPageImageLoaded(page);

    const p1TextId = await drawArea(page, 'ocr-tb-tool-text', 0.08, 0.08, 0.92, 0.45);
    await expect(page.getByTestId(`ocr-verify-embedded-bar-${p1TextId}`)).toHaveCount(0);

    // 3. Mark Entire Page as Image confirms before clearing existing areas, then replaces with full-page Image.
    const firstPageItem = page.locator('[data-testid^="ocr-page-item-"]').first();
    await firstPageItem.click({ button: 'right' });
    await page.getByTestId('ocr-page-context-menu-markAsImage').click();
    await expect(page.getByTestId('ocr-page-image-confirm')).toBeVisible();
    await page.getByTestId('ocr-page-image-confirm').getByRole('button', { name: 'Yes' }).click();
    await expect(page.getByTestId('ocr-page-image-confirm')).toHaveCount(0);
    const areaBoxes = page.locator('[data-testid^="ocr-area-"][data-area-type]');
    await expect(areaBoxes).toHaveCount(1);
    await expect(areaBoxes.first()).toHaveAttribute('data-area-type', 'image');

    // 4. Set Page as Cover promotes an existing full-page Image directly to Cover without clearing
    // confirmation, keeps the single full-page Cover image area, and hides Mark Entire Page as Image.
    await firstPageItem.click({ button: 'right' });
    await page.getByTestId('ocr-page-context-menu-cover').click();
    await expect(page.getByTestId('ocr-cover-clear-confirm')).toHaveCount(0);
    await expect(areaBoxes).toHaveCount(1);
    await expect(areaBoxes.first()).toHaveAttribute('data-area-type', 'image');
    await expect(areaBoxes.first()).toHaveAttribute('data-cover', 'true');
    await page.getByTestId('ocr-tb-tool-select').click();
    await areaBoxes.first().click({ force: true });
    await page.mouse.move(5, 5);
    await expect(page.locator('[data-testid^="ocr-area-cover-badge-"]').first()).toBeVisible();
    await expect(page.getByTestId('ocr-tb-mark-page-image')).toHaveCount(0);
    await expect(page.getByTestId('ocr-tb-area-cleanup')).toHaveCount(0);

    // 5. Switch to page 2, draw two Text areas over printed lines, and recognize both at once via Verification Recognize All.
    await page.getByTestId('ocr-tb-next-page').click();
    const p2Area1 = await drawArea(page, 'ocr-tb-tool-text', 0.06, 0.06, 0.94, 0.26);
    const p2Area2 = await drawArea(page, 'ocr-tb-tool-text', 0.06, 0.27, 0.94, 0.62);
    const recognizeAllBtn = page.getByTestId('ocr-verify-recognize-all');
    await expect(recognizeAllBtn).toBeEnabled();
    await recognizeAllBtn.click();

    const p2Ta1 = page.getByTestId(`ocr-verify-textarea-${p2Area1}`);
    const p2Ta2 = page.getByTestId(`ocr-verify-textarea-${p2Area2}`);
    await expect
      .poll(async () => (await p2Ta1.innerText()).trim().length, { timeout: 30_000 })
      .toBeGreaterThan(0);
    await expect
      .poll(async () => (await p2Ta2.innerText()).trim().length, { timeout: 30_000 })
      .toBeGreaterThan(0);
    // Once all areas on page 2 are recognized, Recognize All becomes disabled cleanly.
    await expect(recognizeAllBtn).toBeDisabled();

    // 6. Hunspell spellcheck underlines an unknown word in Recognized Text and supports right-click Ignore all.
    await p2Ta1.fill('Hello zzzmisspelledword');
    const spellMark = p2Ta1.locator('[data-spell-error="true"]');
    await expect(spellMark).toHaveCount(1, { timeout: 10_000 });
    await expect(spellMark).toHaveAttribute('data-spell-word', 'zzzmisspelledword');

    // Right-click directly on the underlined misspelled word to open the spelling context menu.
    await spellMark.click({ button: 'right' });
    await expect(page.getByTestId('ocr-verify-context-menu')).toBeVisible();
    await expect(page.getByTestId('ocr-verify-context-menu-spelling-ignore-all')).toBeVisible();
    await expect(page.getByTestId('ocr-verify-context-menu-spelling-add')).toBeVisible();
    await page.getByTestId('ocr-verify-context-menu-spelling-ignore-all').click();
    await expect(spellMark).toHaveCount(0, { timeout: 5_000 });
  });
});
