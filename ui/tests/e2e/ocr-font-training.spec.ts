/**
 * Feature 027 (T032, T036; US1 & US2): Headless Playwright E2E journey for Custom Font Training,
 * Multi-Iteration Continuation, `.fb2ocr` v3 Persistence, Older v2 Dirty-on-Open, and Cross-Book
 * Export/Install Reuse against real `mfbe-core` and real `mfbe-pdf-reader --train-font`.
 */

import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Page } from '@playwright/test';

import { expect, test, type CoreHandle } from './fixtures/core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const BUNDLED_OCR = path.join(ROOT, 'resources', 'ocr');
const OCR_PDFS = path.join(ROOT, 'tests', 'fixtures', 'pdf', 'ocr');
const ocrPdf = (name: string): string => path.join(OCR_PDFS, name);

function findReaderBinary(): string {
  const exe = process.platform === 'win32' ? 'mfbe-pdf-reader.exe' : 'mfbe-pdf-reader';
  const candidates = [
    process.env.MFBE_PDF_READER,
    process.env.MFBE_CORE_BIN ? path.join(path.dirname(process.env.MFBE_CORE_BIN), exe) : '',
    path.join(ROOT, 'build', 'linux-core-release', 'bin', exe),
    path.join(ROOT, 'build', 'linux-release', 'bin', exe),
  ].filter((p): p is string => Boolean(p));
  for (const cand of candidates) {
    if (existsSync(cand)) return cand;
  }
  throw new Error(`mfbe-pdf-reader binary not found (tried ${candidates.join(', ')})`);
}

function synthesizeTrainablePack(code: string, outPath: string): void {
  const reader = findReaderBinary();
  const basePack = path.join(BUNDLED_OCR, `${code}.traineddata`);
  execFileSync(reader, ['--test-make-trainable-model', basePack, '--out', outPath], {
    stdio: 'pipe',
    timeout: 30_000,
  });
}

function synthesizeTrainableEng(outPath: string): void {
  synthesizeTrainablePack('eng', outPath);
}

// Builds a minimal uncompressed ZIP archive (STORE) holding project.xml + pages/p1.png for testing
// backward-compatible schema v2 loading (dirty-on-open with Save enabled and empty Undo stack).
function createMinimalStoreZip(entries: Array<{ name: string; data: Buffer }>): Buffer {
  const crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    crcTable[i] = c >>> 0;
  }
  const crc32 = (buf: Buffer): number => {
    let c = 0xffffffff;
    for (const byte of buf) {
      c = crcTable[(c ^ byte) & 0xff]! ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  };

  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const crc = crc32(entry.data);
    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(entry.data.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);
    locals.push(local, entry.data);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(entry.data.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centrals.push(central);

    offset += local.length + entry.data.length;
  }

  const centralDir = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralDir, eocd]);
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

async function openPdfInManualOcr(core: CoreHandle, page: Page, filePath: string): Promise<void> {
  await core.enqueueDialog('dialog.openFile', { paths: [filePath] });
  await page.getByTestId('menu-file').click({ timeout: 15_000 });
  await page.getByTestId('menu-file-import').hover({ timeout: 15_000 });
  await page.getByTestId('menu-file-import-importPdfManualOcr').click({ timeout: 15_000 });

  const saveDialog = page
    .getByRole('dialog')
    .filter({ hasText: /Save changes to|has unsaved changes/ });
  const asked = await saveDialog
    .waitFor({ state: 'visible', timeout: 2000 })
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

async function drawTextArea(
  page: Page,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
): Promise<void> {
  await page.getByTestId('ocr-tb-fit-page').click();
  await page.getByTestId('ocr-tb-tool-text').click();
  await waitForPageImageLoaded(page);
  const canvas = page.getByTestId('ocr-page-canvas');
  const box = await canvas.boundingBox();
  if (!box || box.width < 20 || box.height < 20) {
    throw new Error(`OCR page canvas has invalid box: ${JSON.stringify(box)}`);
  }
  await page.mouse.move(box.x + box.width * x1, box.y + box.height * y1);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * x2, box.y + box.height * y2, { steps: 6 });
  await page.mouse.up();
  await expect(page.locator('[data-testid^="ocr-area-"][data-area-id]').first()).toBeVisible({
    timeout: 10_000,
  });
}

test.describe('Feature 027 US1 & US2 - Custom font training, v2/v3 lifecycle, and cross-book reuse', () => {
  test.beforeEach(async ({ core }) => {
    test.skip(!core.hasCore, 'needs mfbe-core (MFBE_CORE_BIN)');
  });

  test('Opening schema v2 .fb2ocr marks project dirty with Save enabled and empty Undo stack', async ({
    core,
    page,
  }) => {
    const tmp = mkdtempSync(path.join(tmpdir(), 'mfbe-027-v2-'));
    try {
      // Minimal valid 1x1 PNG pixel.
      const tinyPng = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==',
        'base64',
      );
      const v2Xml = Buffer.from(
        '<?xml version="1.0" encoding="utf-8"?>\n' +
          '<fb2ocr-project version="2" xmlns="http://maxfbeditor.local/fb2ocr/1" source-name="legacy.pdf">\n' +
          '  <pages>\n' +
          '    <page id="p_v2_1" image="pages/p_v2_1.png" width="1" height="1" dpi="300"/>\n' +
          '  </pages>\n' +
          '</fb2ocr-project>\n',
        'utf8',
      );
      const v2Path = path.join(tmp, 'legacy-v2.fb2ocr');
      writeFileSync(
        v2Path,
        createMinimalStoreZip([
          { name: 'project.xml', data: v2Xml },
          { name: 'pages/p_v2_1.png', data: tinyPng },
        ]),
      );

      await core.openApp(page);
      // Training menu must stay hidden in FB2 mode.
      await expect(page.getByTestId('menu-training')).toHaveCount(0);

      await core.enqueueDialog('dialog.openFile', { paths: [v2Path] });
      await page.getByTestId('menu-file').click();
      await page.getByTestId('menu-file-open').click();

      await expect(page.getByTestId('app-root')).toHaveAttribute('data-editor-mode', 'ocr', {
        timeout: 20_000,
      });
      // Training menu is visible in Manual OCR mode.
      await expect(page.getByTestId('menu-training')).toBeVisible();
      // Save button is enabled immediately for older-format upgrade.
      await expect(page.getByTestId('ocr-tb-save')).toBeEnabled();
      // Undo has NO entry for the format upgrade.
      await page.getByTestId('menu-edit').click();
      await expect(page.getByTestId('menu-edit-undo')).toBeDisabled();
      await page.keyboard.press('Escape');

      // Opening a future unsupported v4 .fb2ocr archive fails with a localized version error
      // naming both the file version (4) and maximum supported version (3).
      const v5Xml = Buffer.from(
        '<?xml version="1.0" encoding="utf-8"?>\n' +
          '<fb2ocr-project version="5" xmlns="http://maxfbeditor.local/fb2ocr/1" source-name="future.pdf">\n' +
          '  <pages>\n' +
          '    <page id="p_v5_1" image="pages/p_v5_1.png" width="1" height="1" dpi="300"/>\n' +
          '  </pages>\n' +
          '</fb2ocr-project>\n',
        'utf8',
      );
      const v5Path = path.join(tmp, 'future-v5.fb2ocr');
      writeFileSync(
        v5Path,
        createMinimalStoreZip([
          { name: 'project.xml', data: v5Xml },
          { name: 'pages/p_v5_1.png', data: tinyPng },
        ]),
      );
      await core.enqueueDialog('dialog.openFile', { paths: [v5Path] });
      await page.getByTestId('menu-file').click();
      await page.getByTestId('menu-file-open').click();
      const v5Discard = page
        .getByRole('dialog')
        .filter({ hasText: /Save changes to|Unsaved OCR Project/i });
      if (
        await v5Discard
          .waitFor({ state: 'visible', timeout: 1200 })
          .then(() => true)
          .catch(() => false)
      ) {
        await v5Discard.getByRole('button', { name: /No|Discard/i }).click();
      }
      const errDlg = page.getByTestId('ocr-open-failed');
      await expect(errDlg).toBeVisible({ timeout: 15_000 });
      await expect(errDlg).toContainText('format version 5');
      await expect(errDlg).toContainText('maximum supported version is 4');
      await errDlg.getByRole('button', { name: 'OK' }).click();
      await expect(errDlg).toBeHidden();
    } finally {
      await core
        .rpc('settings.set', { patch: { ocr: { folder: '', enabledLanguages: ['eng', 'rus'] } } })
        .catch(() => {});
      await core.rpc('ocr.list').catch(() => {});
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('Trains custom font across 2 iterations, preserves existing recognized text, saves/reopens v3, installs to OCR folder, and reuses in a second book', async ({
    core,
    page,
  }) => {
    test.setTimeout(120_000);
    const tmp = mkdtempSync(path.join(tmpdir(), 'mfbe-027-train-'));
    try {
      const customOcrDir = path.join(tmp, 'ocr');
      mkdirSync(customOcrDir, { recursive: true });
      const trainableEng = path.join(customOcrDir, 'eng.traineddata');
      synthesizeTrainableEng(trainableEng);

      await core.rpc('settings.set', {
        patch: { ocr: { folder: customOcrDir, enabledLanguages: ['rus', 'eng'] } },
      });

      await core.openApp(page);
      await openPdfInManualOcr(core, page, ocrPdf('scan-bilingual-ru-en.pdf'));
      await drawTextArea(page, 0.04, 0.04, 0.94, 0.94);

      // Recognize the area first (with bundled `rus`) and edit text manually so we can assert
      // Project Default does NOT overwrite existing recognized text. Leave area on `auto` so
      // setting Project Default displays `Auto (Book Serif)` on it.
      await page.getByTestId('ocr-tb-area-recognize').click();
      const verifyEditor = page.locator('[data-testid^="ocr-verify-textarea-"]').first();
      await expect(verifyEditor).toBeVisible({ timeout: 20_000 });
      await expect
        .poll(async () => (await verifyEditor.innerText()).trim().length, { timeout: 20_000 })
        .toBeGreaterThan(0);
      await verifyEditor.fill('Preserved recognized paragraph');

      // Open Train Custom Font dialog from the OCR Training menu (full mode).
      await page.getByTestId('menu-training').click();
      await page.getByTestId('menu-training-trainFont').click();
      const dlg = page.getByTestId('ocr-font-training-dialog');
      await expect(dlg).toBeVisible({ timeout: 15_000 });

      // Editable font combobox starts with an auto-generated editable name (no separate Create
      // button); type "Book Serif" and select trainable `eng` via the searchable language picker.
      const fontInput = page.getByTestId('ocr-training-font-input');
      await fontInput.fill('Book Serif');
      const langInput = page.getByTestId('ocr-training-base-lang-input');
      await langInput.click();
      await langInput.fill('eng');
      await page.getByTestId('ocr-training-base-lang-option-eng').click();
      await expect(langInput).toHaveAttribute('data-selected-code', 'eng');

      // Extract text lines from the selected area (works in draft mode before font is created).
      await page.getByTestId('ocr-training-extract-btn').click();
      await expect(page.locator('[data-testid^="ocr-training-line-input-"]').first()).toBeVisible({
        timeout: 15_000,
      });

      // Ensure at least 10 lines by clicking "+ Manual crop" if fewer than 10 were extracted.
      const lineInputs = page.locator('[data-testid^="ocr-training-line-input-"]');
      while ((await lineInputs.count()) < 10) {
        const beforeCount = await lineInputs.count();
        await page.getByTestId('ocr-training-add-manual-btn').click();
        await expect
          .poll(async () => lineInputs.count(), { timeout: 10_000 })
          .toBeGreaterThan(beforeCount);
      }

      // Fill clean English ground truth and press Enter to confirm each line (10+ confirmed).
      const totalLines = await lineInputs.count();
      for (let i = 0; i < Math.min(totalLines, 12); i++) {
        const input = lineInputs.nth(i);
        await input.fill(`Training line sample ${i + 1}`);
        await input.press('Enter');
      }

      // CPU warning visible; select Quick preset and start Iteration 1 -> confirms creating the
      // new project font automatically and starts training immediately.
      await expect(page.getByTestId('ocr-training-cpu-warning')).toBeVisible();
      await page.getByTestId('ocr-training-preset').selectOption('quick');
      await page.getByTestId('ocr-training-start-btn').click();
      const createConfirm = page.getByTestId('ocr-training-create-confirm-dialog');
      await expect(createConfirm).toBeVisible({ timeout: 10_000 });
      await createConfirm.getByRole('button', { name: /Yes/i }).click();

      // Modal progress view appears, then finishes into Before-vs-After Review.
      await expect(page.getByTestId('ocr-font-training-review')).toBeVisible({ timeout: 60_000 });
      await expect(page.getByTestId('ocr-training-review-samples')).toBeVisible();

      // Check "Set as Project Default" and Keep & Apply (dialog closes cleanly upon apply).
      await page.getByTestId('ocr-training-review-set-default').check();
      await page.getByTestId('ocr-training-review-apply').click();
      await expect(dlg).toBeHidden({ timeout: 10_000 });

      // Existing recognized text MUST stay untouched while area badge shows Auto (Book Serif).
      await expect(verifyEditor).toHaveText('Preserved recognized paragraph');
      await expect(page.locator('[data-project-font="true"]').first()).toContainText('Book Serif');

      // In-session Undo reverts the applied trained font (`restoreFontModel`), and Redo restores it.
      await page.getByTestId('menu-edit').click();
      await expect(page.getByTestId('menu-edit-undo')).toBeEnabled();
      await page.getByTestId('menu-edit-undo').click();
      await expect(page.locator('[data-project-font="true"]')).toHaveCount(0, { timeout: 10_000 });
      await page.getByTestId('menu-edit').click();
      await expect(page.getByTestId('menu-edit-redo')).toBeEnabled();
      await page.getByTestId('menu-edit-redo').click();
      await expect(page.locator('[data-project-font="true"]').first()).toContainText('Book Serif', {
        timeout: 10_000,
      });

      // Save as .fb2ocr v3, close, reopen, and verify Iteration 2 continues from previous model.
      const v3Path = path.join(tmp, 'book-trained.fb2ocr');
      await core.enqueueDialog('dialog.saveFile', { path: v3Path });
      await page.getByTestId('ocr-tb-save').click();
      await expect(page.getByTestId('ocr-tb-save')).toBeDisabled({ timeout: 15_000 });
      expect(existsSync(v3Path)).toBe(true);
      expect(readFileSync(v3Path).length).toBeGreaterThan(1000);

      await page.getByTestId('menu-file').click();
      await page.getByTestId('menu-file-newMenu').hover();
      await page.getByTestId('menu-file-newMenu-new').click();
      await expect(page.getByTestId('app-root')).toHaveAttribute('data-editor-mode', 'fb2', {
        timeout: 15_000,
      });

      await core.enqueueDialog('dialog.openFile', { paths: [v3Path] });
      await page.getByTestId('menu-file').click();
      await page.getByTestId('menu-file-open').click();
      await expect(page.getByTestId('app-root')).toHaveAttribute('data-editor-mode', 'ocr', {
        timeout: 20_000,
      });

      // Open Trainer again -> Iteration 1 appears in history & Start from previous is enabled.
      await page.getByTestId('menu-training').click();
      await page.getByTestId('menu-training-trainFont').click();
      await expect(dlg).toBeVisible({ timeout: 15_000 });
      await expect(page.getByTestId('ocr-training-history-table').locator('tbody tr')).toHaveCount(
        1,
        { timeout: 10_000 },
      );
      await expect(page.getByTestId('ocr-training-start-previous')).toBeEnabled();
      await page.getByTestId('ocr-training-start-previous').check();
      await page.getByTestId('ocr-training-preset').selectOption('quick');
      await page.getByTestId('ocr-training-start-btn').click();
      await expect(page.getByTestId('ocr-font-training-review')).toBeVisible({ timeout: 60_000 });
      await page.getByTestId('ocr-training-review-apply').click();
      await expect(dlg).toBeHidden({ timeout: 10_000 });

      // Verify Iteration 2 appears in history table.
      await page.getByTestId('menu-training').click();
      await page.getByTestId('menu-training-trainFont').click();
      await expect(dlg).toBeVisible({ timeout: 15_000 });
      await expect(page.getByTestId('ocr-training-history-table').locator('tbody tr')).toHaveCount(
        2,
        { timeout: 10_000 },
      );
      await page.getByTestId('ocr-training-close-btn').click();
      await expect(dlg).toBeHidden();

      // Open Project Trained Fonts manager -> Rename -> Install to OCR folder (US2).
      await page.getByTestId('menu-training').click();
      await page.getByTestId('menu-training-manageTrainedFonts').click();
      const mgr = page.getByTestId('ocr-trained-fonts-dialog');
      await expect(mgr).toBeVisible({ timeout: 15_000 });

      await page.getByTestId('ocr-trained-fonts-rename').click();
      const renameDlg = page.getByTestId('ocr-trained-font-rename-input');
      await expect(renameDlg).toBeVisible({ timeout: 10_000 });
      await renameDlg.locator('input').fill('Book Serif v2');
      await renameDlg.getByRole('button', { name: 'OK' }).click();
      await expect(page.getByTestId('ocr-trained-fonts-list')).toContainText('Book Serif v2');

      // Export standalone .traineddata file (US2).
      const exportedPath = path.join(tmp, 'exported-book-serif.traineddata');
      await core.enqueueDialog('dialog.saveFile', { path: exportedPath });
      await page.getByTestId('ocr-trained-fonts-export').click();
      await expect
        .poll(() => existsSync(exportedPath) && readFileSync(exportedPath).length > 1000, {
          timeout: 15_000,
        })
        .toBe(true);

      // Install to OCR folder: accept default sanitized pack code in prompt dialog, then wait for
      // and dismiss the "Trained Font Installed" confirmation dialog.
      await page.getByTestId('ocr-trained-fonts-install').click();
      const installPrompt = page.getByRole('dialog').last();
      await installPrompt.locator('input').fill('eng_book_serif');
      await installPrompt.getByRole('button', { name: 'OK' }).click();
      const installedNotice = page.getByRole('dialog', { name: /Trained Font Installed/ });
      await expect(installedNotice).toBeVisible({ timeout: 15_000 });
      await installedNotice.getByRole('button', { name: 'OK' }).click();
      await expect(installedNotice).toBeHidden();
      await page.getByTestId('ocr-trained-fonts-close').click();
      await expect(mgr).toBeHidden();

      // Select the text area on the reopened page, assign it explicitly to the project font, then
      // delete the font from Manager -> verify affected area count confirmation, reassignment to
      // base language (`eng`), and preserved text.
      await page.getByTestId('ocr-tb-tool-select').click();
      await page.locator('[data-testid^="ocr-area-"][data-area-type="text"]').first().click();
      const areaLang = page.getByTestId('ocr-tb-area-lang');
      await expect(areaLang).toBeVisible({ timeout: 10_000 });
      const projectFontOptVal = await areaLang
        .locator('option[value^="project:"]')
        .first()
        .getAttribute('value');
      expect(projectFontOptVal).toBeTruthy();
      await areaLang.selectOption(projectFontOptVal!);
      await page.getByTestId('menu-training').click();
      await page.getByTestId('menu-training-manageTrainedFonts').click();
      await expect(mgr).toBeVisible({ timeout: 15_000 });
      await page.getByTestId('ocr-trained-fonts-delete').click();
      const deleteConfirm = page.getByRole('dialog', { name: /Delete Project Font/ });
      await expect(deleteConfirm).toBeVisible({ timeout: 10_000 });
      await expect(deleteConfirm).toContainText('1 area');
      await deleteConfirm.getByRole('button', { name: /Yes|OK/i }).click();
      await expect(deleteConfirm).toBeHidden();
      await expect(page.getByTestId('ocr-trained-fonts-empty')).toBeVisible({ timeout: 10_000 });
      await page.getByTestId('ocr-trained-fonts-close').click();
      await expect(mgr).toBeHidden();
      await expect(areaLang).toHaveValue('eng');
      await expect(verifyEditor).toHaveText('Preserved recognized paragraph');

      // Verify Settings > OCR shows `eng_book_serif` auto-enabled & trainable (`best`).
      await page.getByTestId('menu-tools').click();
      await page.getByTestId('menu-tools-settings').click();
      await expect(page.getByTestId('dialog-settings')).toBeVisible({ timeout: 15_000 });
      await page.getByTestId('settings-tab-ocr').click();
      await expect(page.getByTestId('settings-ocr-lang-eng_book_serif')).toBeChecked({
        timeout: 10_000,
      });
      await expect(page.getByTestId('settings-ocr-precision-eng_book_serif')).toHaveAttribute(
        'data-precision',
        'best',
      );
      await page.getByTestId('dialog-settings-button-cancel').click();
      await expect(page.getByTestId('dialog-settings')).toBeHidden();

      // Open a SECOND Manual OCR project and recognize a page using the installed custom pack!
      await openPdfInManualOcr(core, page, ocrPdf('clean-ocr-layer.pdf'));
      await drawTextArea(page, 0.05, 0.05, 0.9, 0.45);
      await page.getByTestId('ocr-tb-area-lang').selectOption('eng_book_serif');
      await expect(page.getByTestId('ocr-tb-area-lang')).toHaveValue('eng_book_serif');
      await page.getByTestId('ocr-tb-area-recognize').click();
      const book2Verify = page.locator('[data-testid^="ocr-verify-textarea-"]').first();
      await expect(book2Verify).toBeVisible({ timeout: 25_000 });
      await expect
        .poll(async () => (await book2Verify.innerText()).trim().length, { timeout: 25_000 })
        .toBeGreaterThan(0);
      await expect(page.getByTestId('ocr-language-pack-dialog')).toHaveCount(0);
      await expect(page.getByTestId('ocr-recognize-failed')).toHaveCount(0);
    } finally {
      await core
        .rpc('settings.set', { patch: { ocr: { folder: '', enabledLanguages: ['eng', 'rus'] } } })
        .catch(() => {});
      await core.rpc('ocr.list').catch(() => {});
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('Multi-language Project Default and per-area picker recognize mixed Cyrillic heading and Latin Roman numeral I', async ({
    core,
    page,
  }) => {
    test.setTimeout(90_000);
    const tmp = mkdtempSync(path.join(tmpdir(), 'mfbe-027-multilang-'));
    try {
      await core.rpc('settings.set', {
        patch: { ocr: { folder: '', enabledLanguages: ['rus', 'eng'] } },
      });
      await core.openApp(page);

      // Start a New Manual OCR Project and add the real mixed Cyrillic + Roman I PNG fixture.
      await page.getByTestId('menu-file').click();
      await page.getByTestId('menu-file-newMenu').hover();
      await page.getByTestId('menu-file-newMenu-newOcrProject').click();
      const addDialog = page.getByTestId('ocr-add-pages-dialog');
      await expect(addDialog).toBeVisible({ timeout: 20_000 });
      await core.enqueueDialog('dialog.openFile', { paths: [ocrPdf('heading-ru-roman-i.png')] });
      await page.getByTestId('ocr-add-pages-choose-files').click();
      await expect(page.getByTestId('ocr-add-pages-confirm')).toBeEnabled({ timeout: 15_000 });
      await page.getByTestId('ocr-add-pages-confirm').click();
      await expect(addDialog).toBeHidden({ timeout: 15_000 });
      await expect(page.getByTestId('ocr-page-canvas')).toBeVisible({ timeout: 20_000 });
      await waitForPageImageLoaded(page);

      // Draw ONE single text area covering both lines (Cyrillic heading + Latin Roman numeral I).
      await drawTextArea(page, 0.02, 0.02, 0.98, 0.98);
      await page.getByTestId('ocr-tb-tool-select').click();
      await page.locator('[data-testid^="ocr-area-"][data-area-type="text"]').first().click();

      // Step 1: Single-pack Russian alone misses Latin Roman numeral `I`.
      await page.getByTestId('ocr-tb-area-lang').selectOption('rus');
      await page.getByTestId('ocr-tb-area-recognize').click();
      const verifyEditor = page.locator('[data-testid^="ocr-verify-textarea-"]').first();
      await expect(verifyEditor).toBeVisible({ timeout: 20_000 });
      await expect
        .poll(async () => (await verifyEditor.innerText()).trim(), { timeout: 20_000 })
        .toContain('ШЛЕЗВИГ');
      expect((await verifyEditor.innerText()).trim()).not.toMatch(/(^|\s)I(\s|$)/);

      // Step 2: Set Project Default OCR Languages to `rus + eng` from the toolbar button.
      await page.getByTestId('ocr-tb-project-languages').click();
      const multiDlg = page.getByTestId('ocr-multilang-dialog');
      await expect(multiDlg).toBeVisible({ timeout: 10_000 });
      await page.getByTestId('ocr-multilang-mode-custom').check();
      const rusOpt = page.getByTestId('ocr-multilang-opt-rus');
      const engOpt = page.getByTestId('ocr-multilang-opt-eng');
      if (!(await rusOpt.isChecked())) await rusOpt.check();
      if (!(await engOpt.isChecked())) await engOpt.check();
      const rusUp = page.getByTestId('ocr-multilang-up-rus');
      if (await rusUp.isEnabled()) await rusUp.click();
      await page.getByTestId('ocr-multilang-ok').click();
      await expect(multiDlg).toBeHidden({ timeout: 10_000 });
      await expect(page.getByTestId('ocr-tb-project-languages')).toHaveAttribute(
        'data-project-default-lang',
        'rus+eng',
      );

      // Step 3: Set area back to Auto (inherits `rus + eng`) and re-recognize -> BOTH scripts work!
      await page.getByTestId('ocr-tb-area-lang').selectOption('auto');
      await expect(page.locator('[data-testid^="ocr-area-lang-"]').first()).toContainText(
        'Auto (rus + eng)',
      );
      await page.getByTestId('ocr-tb-area-recognize').click();
      await expect
        .poll(async () => (await verifyEditor.innerText()).trim(), { timeout: 20_000 })
        .toMatch(/ШЛЕЗВИГ[\s\S]*(^|\s)I(\s|$)/);

      // Step 4: Choose "Multiple languages…" on the Verification Pane card dropdown, set explicit
      // `rus+eng`, save as .fb2ocr v3, reopen, and verify both project default and area persist!
      const verifyLang = page.locator('[data-testid^="ocr-verify-lang-"]').first();
      await verifyLang.selectOption('__multi__');
      await expect(multiDlg).toBeVisible({ timeout: 10_000 });
      await page.getByTestId('ocr-multilang-ok').click();
      await expect(multiDlg).toBeHidden({ timeout: 10_000 });
      await expect(verifyLang).toHaveValue('rus+eng');

      const v3Path = path.join(tmp, 'multilang-v3.fb2ocr');
      await core.enqueueDialog('dialog.saveFile', { path: v3Path });
      await page.getByTestId('ocr-tb-save').click();
      await expect(page.getByTestId('ocr-tb-save')).toBeDisabled({ timeout: 15_000 });

      await page.getByTestId('menu-file').click();
      await page.getByTestId('menu-file-newMenu').hover();
      await page.getByTestId('menu-file-newMenu-new').click();
      await expect(page.getByTestId('app-root')).toHaveAttribute('data-editor-mode', 'fb2', {
        timeout: 15_000,
      });

      await core.enqueueDialog('dialog.openFile', { paths: [v3Path] });
      await page.getByTestId('menu-file').click();
      await page.getByTestId('menu-file-open').click();
      await expect(page.getByTestId('app-root')).toHaveAttribute('data-editor-mode', 'ocr', {
        timeout: 20_000,
      });
      await expect(page.getByTestId('ocr-tb-project-languages')).toHaveAttribute(
        'data-project-default-lang',
        'rus+eng',
      );
      await expect(page.locator('[data-testid^="ocr-verify-lang-"]').first()).toHaveValue(
        'rus+eng',
      );
    } finally {
      await core
        .rpc('settings.set', { patch: { ocr: { folder: '', enabledLanguages: ['eng', 'rus'] } } })
        .catch(() => {});
      await core.rpc('ocr.list').catch(() => {});
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('Trains Russian + English fonts in one click on a mixed area, omits Up/Down, keeps Project Default unchecked, and isolates a second area', async ({
    core,
    page,
  }) => {
    test.setTimeout(120_000);
    const tmp = mkdtempSync(path.join(tmpdir(), 'mfbe-027-multifont-'));
    try {
      const customOcrDir = path.join(tmp, 'ocr');
      mkdirSync(customOcrDir, { recursive: true });
      synthesizeTrainablePack('rus', path.join(customOcrDir, 'rus.traineddata'));
      synthesizeTrainablePack('eng', path.join(customOcrDir, 'eng.traineddata'));

      await core.rpc('settings.set', {
        patch: { ocr: { folder: customOcrDir, enabledLanguages: ['rus', 'eng'] } },
      });
      await core.openApp(page);

      // Load `heading-ru-roman-i.png` on two pages (2 lines each: Cyrillic heading + Latin Roman
      // numeral I) so Area #1 (both lines) and Area #2 (top heading only) stay non-overlapping.
      const page2Copy = path.join(tmp, 'heading-ru-roman-i-page2.png');
      copyFileSync(ocrPdf('heading-ru-roman-i.png'), page2Copy);
      await page.getByTestId('menu-file').click();
      await page.getByTestId('menu-file-newMenu').hover();
      await page.getByTestId('menu-file-newMenu-newOcrProject').click();
      const addDialog = page.getByTestId('ocr-add-pages-dialog');
      await expect(addDialog).toBeVisible({ timeout: 20_000 });
      await core.enqueueDialog('dialog.openFile', {
        paths: [ocrPdf('heading-ru-roman-i.png'), page2Copy],
      });
      await page.getByTestId('ocr-add-pages-choose-files').click();
      await expect(page.getByTestId('ocr-add-pages-confirm')).toBeEnabled({ timeout: 15_000 });
      await page.getByTestId('ocr-add-pages-confirm').click();
      await expect(addDialog).toBeHidden({ timeout: 15_000 });
      await expect(page.getByTestId('ocr-page-canvas')).toBeVisible({ timeout: 20_000 });
      await waitForPageImageLoaded(page);

      // Draw Area #1 (both lines) on Page 1 and set explicit `rus`.
      await drawTextArea(page, 0.02, 0.02, 0.98, 0.98);
      await page.getByTestId('ocr-tb-tool-select').click();
      await page.locator('[data-testid^="ocr-area-"][data-area-type="text"]').first().click();
      await page.getByTestId('ocr-tb-area-lang').selectOption('rus');

      // Open per-area Train Font… on Area #1 from its Verification Pane card.
      const trainButtons = page.locator('[data-testid^="ocr-verify-train-"]');
      await expect(trainButtons).toHaveCount(1, { timeout: 15_000 });
      await trainButtons.first().click();

      const dlg = page.getByTestId('ocr-font-training-dialog');
      await expect(dlg).toBeVisible({ timeout: 15_000 });
      const lineInputs = page.locator('[data-testid^="ocr-training-line-input-"]');
      await expect(lineInputs).toHaveCount(2, { timeout: 20_000 });

      // Useless Up / Down buttons must not be rendered.
      await expect(page.locator('[data-testid^="ocr-training-line-up-"]')).toHaveCount(0);
      await expect(page.locator('[data-testid^="ocr-training-line-down-"]')).toHaveCount(0);

      // Transcribe line 1 as Cyrillic and line 2 as Latin `I` -> live cross-script banner appears.
      await lineInputs.nth(0).fill('ШЛЕЗВИГ-ГОЛЬШТЕЙН');
      await lineInputs.nth(1).fill('I');
      await expect(page.getByTestId('ocr-training-banner-add-lang')).toBeVisible({
        timeout: 10_000,
      });

      // Click Start Training -> prompt offers "Train Both Fonts" -> creates both new fonts ->
      // runs both passes back-to-back into multi-font Before/After Review!
      await page.getByTestId('ocr-training-start-btn').click();
      const crossPrompt = page.getByTestId('ocr-training-cross-script-prompt');
      await expect(crossPrompt).toBeVisible({ timeout: 10_000 });
      await crossPrompt.getByRole('button', { name: /Train Both/i }).click();

      const createConfirm = page.getByTestId('ocr-training-create-confirm-dialog');
      await expect(createConfirm).toBeVisible({ timeout: 10_000 });
      await createConfirm.getByRole('button', { name: /Yes/i }).click();

      await expect(page.getByTestId('ocr-font-training-review')).toBeVisible({ timeout: 90_000 });
      await expect(page.locator('[data-testid^="ocr-training-review-card-"]')).toHaveCount(2);
      // Area-focus mode keeps Project Default UNCHECKED by default (A2), while Apply-to-Area is checked.
      await expect(page.getByTestId('ocr-training-review-set-default')).not.toBeChecked();
      await expect(page.getByTestId('ocr-training-combine-area-checkbox')).toBeChecked();
      // Keep & Apply applies both trained fonts to Area #1.
      const cardCheckboxes = page.locator('[data-testid^="ocr-training-review-include-"]');
      for (let i = 0; i < (await cardCheckboxes.count()); i += 1) {
        if (!(await cardCheckboxes.nth(i).isChecked())) {
          await cardCheckboxes.nth(i).check();
        }
      }
      await page.getByTestId('ocr-training-review-apply').click();
      await expect(dlg).toBeHidden({ timeout: 15_000 });

      const area1Lang = page.locator('[data-testid^="ocr-verify-lang-"]').first();
      await expect(area1Lang).toHaveValue(/^project:pf_[^+]+\+project:pf_[^+]+$/);

      // Verify via Project Trained Fonts manager that BOTH applied fonts persisted their 1
      // confirmed training line in Core (proving multi-font Keep & Apply syncs samples atomically).
      await page.getByTestId('menu-training').click();
      await page.getByTestId('menu-training-manageTrainedFonts').click();
      const mgr = page.getByTestId('ocr-trained-fonts-dialog');
      await expect(mgr).toBeVisible({ timeout: 15_000 });
      const fontRows = page.locator('[data-testid^="ocr-trained-font-row-"]');
      await expect(fontRows).toHaveCount(2, { timeout: 10_000 });
      await expect(fontRows.nth(0)).toContainText('1 confirmed line');
      await expect(fontRows.nth(1)).toContainText('1 confirmed line');
      await page.getByTestId('ocr-trained-fonts-close').click();
      await expect(mgr).toBeHidden({ timeout: 10_000 });

      // Switch to Page 2, draw Area #2 (only the top heading line), and open Train Font… ->
      // strict area-focus isolation: Area #1's lines (2 lines including "I") MUST NOT leak!
      await page.getByTestId('ocr-tb-next-page').click();
      await waitForPageImageLoaded(page);
      await drawTextArea(page, 0.04, 0.04, 0.96, 0.45);
      await expect(trainButtons).toHaveCount(1, { timeout: 15_000 });
      await trainButtons.first().click();
      await expect(dlg).toBeVisible({ timeout: 15_000 });
      await expect(lineInputs).toHaveCount(1, { timeout: 20_000 });
      await expect(lineInputs.first()).not.toHaveText('I');
      await page.getByTestId('ocr-training-close-btn').click();
      await expect(dlg).toBeHidden({ timeout: 10_000 });
    } finally {
      await core
        .rpc('settings.set', { patch: { ocr: { folder: '', enabledLanguages: ['eng', 'rus'] } } })
        .catch(() => {});
      await core.rpc('ocr.list').catch(() => {});
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
