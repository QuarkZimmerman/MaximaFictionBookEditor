/**
 * Feature 027 (T022, US3): Headless Playwright E2E journey for Missing, Disabled, and
 * Non-Trainable Language Pack Prompts & Settings > OCR:
 * - Settings > OCR `tessdata_best` download link, precision badges, and Refresh button
 * - Manual OCR language picker separated "Not installed" group (`knownPacks`)
 * - Missing-pack prompt with clickable `tessdata_best` link & Import `.traineddata`…
 * - Installed-but-disabled prompt with one-click Enable
 * - Non-modal `.fb2ocr` open showing warning badge until Recognize is clicked
 * - Batch recognition deduplicating prompts once per language
 * - Automatic PDF OCR import staying strictly hands-off (zero language pack popups).
 */

import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Page } from '@playwright/test';

import { expect, test, type CoreHandle } from './fixtures/core';
import { importPdfViaMenu, pdfImportDone } from './fixtures/pdfImport';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const BUNDLED_OCR = path.join(ROOT, 'resources', 'ocr');
const OCR_PDFS = path.join(ROOT, 'tests', 'fixtures', 'pdf', 'ocr');
const ocrPdf = (name: string): string => path.join(OCR_PDFS, name);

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

  const saveDialog = page.getByRole('dialog').filter({ hasText: 'Save changes to' });
  const asked = await saveDialog
    .waitFor({ state: 'visible', timeout: 1200 })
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
): Promise<string> {
  await page.getByTestId('ocr-tb-fit-page').click();
  await page.getByTestId('ocr-tb-tool-text').click();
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
        return created.length > 0;
      },
      { timeout: 10_000 },
    )
    .toBe(true);
  return newId;
}

function synthesizeFastFlaggedPack(srcPack: string, dstPack: string): void {
  const buf = Buffer.from(readFileSync(srcPack));
  const count = buf.readInt32LE(0);
  let lstmEnd = buf.length;
  for (let i = 18; i < count; i += 1) {
    const off = Number(buf.readBigInt64LE(4 + i * 8));
    if (off >= 0) {
      lstmEnd = off;
      break;
    }
  }
  buf[lstmEnd - 28] = buf[lstmEnd - 28]! | 1;
  writeFileSync(dstPack, buf);
}

test.describe('Feature 027 US3 - Language pack prompts, importPack, and Settings > OCR', () => {
  test.beforeEach(async ({ core }) => {
    test.skip(!core.hasCore, 'needs mfbe-core (MFBE_CORE_BIN)');
  });

  test('Manual OCR prompts on missing and disabled packs, imports .traineddata, and keeps Automatic PDF OCR silent', async ({
    core,
    page,
  }) => {
    const tmp = mkdtempSync(path.join(tmpdir(), 'mfbe-027-us3-'));
    const customOcrDir = path.join(tmp, 'ocr');
    mkdirSync(customOcrDir, { recursive: true });
    try {
      await core.rpc('settings.set', {
        patch: { ocr: { folder: customOcrDir, enabledLanguages: ['eng', 'rus'] } },
      });
      const importableHeb = path.join(tmp, 'heb.traineddata');
      copyFileSync(path.join(BUNDLED_OCR, 'eng.traineddata'), importableHeb);
      // Place a fast-flagged external `cat.traineddata` in the user OCR folder to exercise the
      // `notTrainable` Font Training guard while all 10 bundled languages ship as `tessdata_best`.
      synthesizeFastFlaggedPack(
        path.join(BUNDLED_OCR, 'eng.traineddata'),
        path.join(customOcrDir, 'cat.traineddata'),
      );

      await core.openApp(page);

      // 1. Settings > OCR points to tessdata_best and shows capability badges + Refresh button.
      await page.getByTestId('menu-tools').click();
      await page.getByTestId('menu-tools-settings').click();
      await expect(page.getByTestId('dialog-settings')).toBeVisible({ timeout: 15_000 });
      await page.getByTestId('settings-tab-ocr').click();
      await expect(page.getByTestId('settings-ocr-download-link')).toHaveAttribute(
        'href',
        'https://github.com/tesseract-ocr/tessdata_best',
      );
      await expect(page.getByTestId('settings-ocr-precision-eng')).toHaveAttribute(
        'data-precision',
        'best',
      );
      await expect(page.getByTestId('settings-ocr-precision-cat')).toHaveAttribute(
        'data-precision',
        'fast',
      );
      await expect(page.getByTestId('settings-ocr-refresh')).toBeVisible();
      await page.getByTestId('settings-ocr-refresh').click();
      await page.getByTestId('dialog-settings-button-cancel').click();
      await expect(page.getByTestId('dialog-settings')).toBeHidden();

      // 2. Open scanned PDF in Manual OCR mode and draw a Text area.
      await openPdfInManualOcr(core, page, ocrPdf('scan-bilingual-ru-en.pdf'));
      await drawTextArea(page, 0.06, 0.06, 0.92, 0.45);

      // 3. Language picker includes separated "Not installed" group; selecting `heb` prompts Missing.
      const langSelect = page.getByTestId('ocr-tb-area-lang');
      await expect(langSelect).toBeVisible();
      await langSelect.selectOption('heb');

      const prompt = page.getByTestId('ocr-language-pack-dialog');
      await expect(prompt).toBeVisible({ timeout: 10_000 });
      await expect(prompt).toHaveAttribute('data-mode', 'missing');
      await expect(prompt).toHaveAttribute('data-code', 'heb');
      await expect(page.getByTestId('ocr-lang-prompt-download-link')).toHaveAttribute(
        'href',
        'https://github.com/tesseract-ocr/tessdata_best',
      );

      // Cancel preserves previous language (`auto`).
      await page.getByTestId('ocr-lang-prompt-cancel').click();
      await expect(prompt).toBeHidden();
      await expect(langSelect).toHaveValue('auto');

      // 4. Selecting installed-but-disabled `deu` prompts Disabled with one-click Enable.
      await langSelect.selectOption('deu');
      await expect(prompt).toBeVisible({ timeout: 10_000 });
      await expect(prompt).toHaveAttribute('data-mode', 'disabled');
      await expect(prompt).toHaveAttribute('data-code', 'deu');
      await page.getByTestId('ocr-lang-prompt-enable').click();
      await expect(prompt).toBeHidden({ timeout: 10_000 });
      await expect(langSelect).toHaveValue('deu');

      const settingsAfterEnable = await core.rpc<{ ocr?: { enabledLanguages?: string[] } }>(
        'settings.get',
      );
      expect(settingsAfterEnable.ocr?.enabledLanguages).toContain('deu');

      // 5. Re-selecting missing `heb` and clicking Import `.traineddata`… imports, enables, and selects it.
      await langSelect.selectOption('heb');
      await expect(prompt).toBeVisible({ timeout: 10_000 });
      await expect(prompt).toHaveAttribute('data-mode', 'missing');
      await core.enqueueDialog('dialog.openFile', { paths: [importableHeb] });
      await page.getByTestId('ocr-lang-prompt-import').click();
      await expect(prompt).toBeHidden({ timeout: 15_000 });
      await expect(langSelect).toHaveValue('heb');

      // 6. Save .fb2ocr referencing an installed pack, then switch custom OCR folder so the pack
      // becomes missing and reopen: opening stays non-modal and renders an amber warning badge.
      const savedPath = path.join(tmp, 'missing-lang-badge.fb2ocr');
      await core.enqueueDialog('dialog.saveFile', { path: savedPath });
      await page.getByTestId('menu-file').click();
      await page.getByTestId('menu-file-saveAs').click();
      await expect(page.getByTestId('ocr-tb-save')).toBeDisabled({ timeout: 15_000 });

      // Remove imported `heb.traineddata` from user OCR dir by pointing to empty custom folder +
      // switching to `deu` on TWO areas so reopening & Recognize All proves multi-area batch
      // deduplication (prompt appears strictly ONCE for both areas).
      await langSelect.selectOption('deu');
      await drawTextArea(page, 0.06, 0.5, 0.92, 0.9);
      await langSelect.selectOption('deu');
      await page.getByTestId('ocr-tb-save').click();
      await expect(page.getByTestId('ocr-tb-save')).toBeDisabled({ timeout: 15_000 });

      // Disable `deu` in settings so reopening `savedPath` has two disabled-language areas.
      await core.rpc('settings.set', { patch: { ocr: { enabledLanguages: ['eng', 'rus'] } } });
      await page.getByTestId('menu-file').click();
      await page.getByTestId('menu-file-newMenu').hover();
      await page.getByTestId('menu-file-newMenu-new').click();
      await expect(page.getByTestId('app-root')).toHaveAttribute('data-editor-mode', 'fb2', {
        timeout: 15_000,
      });

      // Reopen via File -> Open: must NOT open a modal language dialog, must show warning badges.
      await core.enqueueDialog('dialog.openFile', { paths: [savedPath] });
      await page.getByTestId('menu-file').click();
      await page.getByTestId('menu-file-open').click();
      await expect(page.getByTestId('app-root')).toHaveAttribute('data-editor-mode', 'ocr', {
        timeout: 20_000,
      });
      await expect(page.getByTestId('ocr-language-pack-dialog')).toHaveCount(0);
      await expect(page.getByTestId('ocr-area-lang-warning')).toHaveCount(2, {
        timeout: 10_000,
      });

      // Clicking Recognize All triggers the disabled prompt ONCE for both areas (batch dedup)
      // and Cancel exits cleanly without a second prompt.
      await page.getByTestId('ocr-verify-recognize-all').click();
      await expect(prompt).toBeVisible({ timeout: 10_000 });
      await expect(prompt).toHaveAttribute('data-mode', 'disabled');
      await expect(prompt).toHaveAttribute('data-code', 'deu');
      await expect(prompt).toContainText('2 areas');
      await page.getByTestId('ocr-lang-prompt-cancel').click();
      await expect(prompt).toBeHidden();
      await page.waitForTimeout(300);
      await expect(page.getByTestId('ocr-language-pack-dialog')).toHaveCount(0);

      // 6b. Starting Font Training validation on an external fast-only `cat` pack opens the
      // `notTrainable` language pack prompt with clickable `tessdata_best` link.
      await page.getByTestId('menu-training').click();
      await page.getByTestId('menu-training-trainFont').click();
      const trainerDlg = page.getByTestId('ocr-font-training-dialog');
      await expect(trainerDlg).toBeVisible({ timeout: 15_000 });
      await page.getByTestId('ocr-training-font-input').fill('Fast Base Test');
      const baseLangInput = page.getByTestId('ocr-training-base-lang-input');
      await baseLangInput.click();
      await baseLangInput.fill('cat');
      await page.getByTestId('ocr-training-base-lang-option-cat').click();
      await page.getByTestId('ocr-training-validate-btn').click();
      // Draft validation (`allowDraft: true`) checks base pack trainability directly without
      // prompting to create an empty font first.
      await expect(page.getByTestId('ocr-training-create-confirm-dialog')).toHaveCount(0);
      await expect(prompt).toBeVisible({ timeout: 15_000 });
      await expect(prompt).toHaveAttribute('data-mode', 'notTrainable');
      await expect(prompt).toHaveAttribute('data-code', 'cat');
      await expect(page.getByTestId('ocr-lang-prompt-download-link')).toHaveAttribute(
        'href',
        'https://github.com/tesseract-ocr/tessdata_best',
      );
      await page.getByTestId('ocr-lang-prompt-cancel').click();
      await expect(prompt).toBeHidden();
      await page.getByTestId('ocr-training-close-btn').click();
      await expect(trainerDlg).toBeHidden();

      // Close Manual OCR mode back to FB2 mode (discard unsaved font creation if prompted).
      await page.getByTestId('menu-file').click();
      await page.getByTestId('menu-file-newMenu').hover();
      await page.getByTestId('menu-file-newMenu-new').click();
      const discardDlg = page
        .getByRole('dialog')
        .filter({ hasText: /Save changes to|Unsaved OCR Project/i });
      if (
        await discardDlg
          .waitFor({ state: 'visible', timeout: 1200 })
          .then(() => true)
          .catch(() => false)
      ) {
        await discardDlg.getByRole('button', { name: /No|Discard/i }).click();
      }
      await expect(page.getByTestId('app-root')).toHaveAttribute('data-editor-mode', 'fb2', {
        timeout: 15_000,
      });

      // 7. Automatic PDF OCR import on scan-de.pdf (with `deu` disabled) must NEVER show the
      // Manual OCR language pack dialog (FR-015 / FR-017).
      const beforeAuto = await importPdfViaMenu(core, page, ocrPdf('scan-de.pdf'));
      await pdfImportDone(page, beforeAuto, 45_000);
      await expect(page.getByTestId('ocr-language-pack-dialog')).toHaveCount(0);
    } finally {
      await core
        .rpc('settings.set', { patch: { ocr: { folder: '', enabledLanguages: ['eng', 'rus'] } } })
        .catch(() => {});
      await core.rpc('ocr.list').catch(() => {});
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
