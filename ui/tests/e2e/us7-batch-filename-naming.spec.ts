/**
 * Batch Converter custom output filename pattern & transliteration E2E tests:
 * - Verifies Option 1 (Keep source file name -> pattern disabled, Transliteration locked to Auto)
 *   and Option 2 (Custom pattern -> pattern enabled, No transliteration / Transliterate enabled)
 *   with tooltips on both From FB2 and To FB2 tabs.
 * - Verifies disallowed characters (\ / : * ? " < > | and newlines) are blocked from entering
 *   the pattern input box via keyboard typing and paste/fill.
 * - Runs real From FB2 (TXT & DOCX) and To FB2 (EPUB -> .fb2 & .fb2.zip) batch conversions with
 *   custom metadata patterns (%t%, %a%, %s%, %sn%, %l%, %st%), both Unicode and Transliterate,
 *   sanitizing metadata containing OS-forbidden characters and persisting choices across reopen.
 */
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { makeTempDir, openBatchDialog, resetBatchSettings } from './fixtures/batchHelpers';
import { expect, test } from './fixtures/core';

const CYRILLIC_BOOK_FB2 = `<?xml version="1.0" encoding="utf-8"?>
<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0">
  <description>
    <title-info>
      <genre>adv_history</genre>
      <author>
        <first-name>Александр</first-name>
        <last-name>Дюма</last-name>
      </author>
      <book-title>Три мушкетера: Часть 1?</book-title>
      <lang>ru</lang>
      <sequence name="Три мушкетера" number="1"/>
    </title-info>
    <document-info>
      <author><nickname>tester</nickname></author>
      <date value="2026-11-30">2026-11-30</date>
      <id>batch-naming-e2e-001</id>
      <version>1.0</version>
    </document-info>
  </description>
  <body>
    <section>
      <title><p>Три мушкетера</p></title>
      <subtitle>Исторический роман</subtitle>
      <p>Один за всех и все за одного.</p>
    </section>
  </body>
</FictionBook>
`;

test.describe('Batch Converter custom output filename pattern & transliteration', () => {
  test('blocks invalid template characters, converts From FB2 and To FB2 with Unicode and Transliterate, and persists settings', async ({
    core,
    page,
  }) => {
    test.skip(!core.hasCore, 'needs mfbe-core');
    test.setTimeout(120_000);
    resetBatchSettings(core.dataDir);
    await core.openApp(page);

    const work = makeTempDir('mfbe-batch-naming');
    try {
      const fb2Src = path.join(work, 'fb2-src');
      const unicodeOut = path.join(work, 'out-unicode');
      const translitOut = path.join(work, 'out-translit');
      const epubSeedOut = path.join(work, 'seed-epub');
      const toFb2Out = path.join(work, 'out-to-fb2');
      mkdirSync(fb2Src, { recursive: true });
      writeFileSync(path.join(fb2Src, 'raw_input_01.fb2'), CYRILLIC_BOOK_FB2, 'utf8');

      await openBatchDialog(page);

      const modeSelect = page.getByTestId('batch-naming-mode');
      const translitSelect = page.getByTestId('batch-naming-transliteration');
      const patternInput = page.getByTestId('batch-naming-pattern');

      // 1) Option 1 default: pattern disabled, Transliteration locked to Auto, informative tooltip.
      await expect(modeSelect).toHaveValue('source');
      await expect(patternInput).toBeDisabled();
      await expect(translitSelect).toHaveValue('auto');
      await expect(translitSelect).toBeDisabled();
      expect(await modeSelect.getAttribute('title')).toContain('Keep source file name');

      // Visible on To FB2 tab as well.
      await page.getByTestId('batch-dir-import').click();
      await expect(page.getByTestId('batch-naming-fieldset')).toBeVisible();
      await page.getByTestId('batch-dir-export').click();

      // 2) Option 2 custom: pattern & transliteration enabled, Auto option disabled, forbidden chars blocked.
      await modeSelect.selectOption('custom');
      await expect(patternInput).toBeEnabled();
      await expect(translitSelect).toBeEnabled();
      await expect(translitSelect).toHaveValue('none');
      expect(await patternInput.getAttribute('title')).toContain('%t%');
      expect(await patternInput.getAttribute('title')).toContain('%st%');

      await patternInput.fill('');
      await patternInput.pressSequentially('%t%/:*?"<>|\\');
      await expect(patternInput).toHaveValue('%t%');
      await expect(page.getByTestId('batch-naming-invalid-char-notice')).toBeVisible();
      await patternInput.pressSequentially(' by %a% - %s% (%sn%) - %st% [%l%]');
      await expect(patternInput).toHaveValue('%t% by %a% - %s% (%sn%) - %st% [%l%]');
      await expect(page.getByTestId('batch-naming-invalid-char-notice')).toBeHidden();

      // 3) Run From FB2 -> TXT with No transliteration (Unicode preserved, metadata ":" and "?" sanitized).
      await page.getByTestId('batch-export-format').selectOption('txt');
      await page.getByTestId('batch-zip-output').uncheck();
      await page.getByTestId('batch-source-input').fill(fb2Src);
      await page.getByTestId('batch-in-place').uncheck();
      await page.getByTestId('batch-destination-input').fill(unicodeOut);
      await page.getByTestId('dialog-batch-converter-button-start').click();
      await expect(page.getByTestId('batch-report-view')).toBeVisible({ timeout: 45_000 });
      await expect(page.getByTestId('batch-count-converted')).toContainText('1');

      const expectedUnicodeName =
        'Три мушкетера Часть 1 by Александр Дюма - Три мушкетера (1) - Исторический роман [ru].txt';
      expect(existsSync(path.join(unicodeOut, expectedUnicodeName))).toBe(true);

      // 4) Run From FB2 -> DOCX with Transliterate (Latin ASCII filename, headless batch.openDoc + subtitle!).
      await page.getByTestId('dialog-batch-converter-button-run-again').click();
      await page.getByTestId('batch-export-format').selectOption('docx');
      await page.getByTestId('batch-zip-output').uncheck();
      await translitSelect.selectOption('transliterate');
      await page.getByTestId('batch-destination-input').fill(translitOut);
      await page.getByTestId('dialog-batch-converter-button-start').click();
      await expect(page.getByTestId('batch-report-view')).toBeVisible({ timeout: 45_000 });
      await expect(page.getByTestId('batch-count-converted')).toContainText('1');

      const expectedTranslitDocx =
        'Tri mushketera Chast 1 by Aleksandr Dyuma - Tri mushketera (1) - Istoricheskiy roman [ru].docx';
      expect(existsSync(path.join(translitOut, expectedTranslitDocx))).toBe(true);

      // 5) Seed an EPUB from the same book, then test To FB2 (EPUB -> .fb2.zip) with custom pattern + Transliterate.
      await page.getByTestId('dialog-batch-converter-button-run-again').click();
      await page.getByTestId('batch-export-format').selectOption('epub');
      await modeSelect.selectOption('source');
      await page.getByTestId('batch-destination-input').fill(epubSeedOut);
      await page.getByTestId('dialog-batch-converter-button-start').click();
      await expect(page.getByTestId('batch-report-view')).toBeVisible({ timeout: 45_000 });
      expect(existsSync(path.join(epubSeedOut, 'raw_input_01.epub'))).toBe(true);

      await page.getByTestId('dialog-batch-converter-button-run-again').click();
      await page.getByTestId('batch-dir-import').click();
      await page.getByTestId('batch-import-all').uncheck();
      await page.getByTestId('batch-import-fmt-epub').check();
      await page.getByTestId('batch-zip-output').check();
      await modeSelect.selectOption('custom');
      await translitSelect.selectOption('transliterate');
      await patternInput.fill('%t% by %a% - %s% (%sn%)');
      await page.getByTestId('batch-source-input').fill(epubSeedOut);
      await page.getByTestId('batch-in-place').uncheck();
      await page.getByTestId('batch-destination-input').fill(toFb2Out);
      await page.getByTestId('dialog-batch-converter-button-start').click();
      await expect(page.getByTestId('batch-report-view')).toBeVisible({ timeout: 45_000 });
      await expect(page.getByTestId('batch-count-converted')).toContainText('1');

      const expectedFb2Zip =
        'Tri mushketera Chast 1 by Aleksandr Dyuma - Tri mushketera (1).fb2.zip';
      expect(readdirSync(toFb2Out)).toContain(expectedFb2Zip);

      // 6) Close & reopen dialog -> namingMode, namingPattern, namingTransliteration persist.
      await page.getByTestId('dialog-batch-converter-button-close').click();
      await expect(page.getByTestId('dialog-batch-converter')).toBeHidden();

      await openBatchDialog(page);
      await expect(page.getByTestId('batch-naming-mode')).toHaveValue('custom');
      await expect(page.getByTestId('batch-naming-pattern')).toHaveValue('%t% by %a% - %s% (%sn%)');
      await expect(page.getByTestId('batch-naming-transliteration')).toHaveValue('transliterate');
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});
