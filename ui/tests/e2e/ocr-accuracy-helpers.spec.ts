/**
 * Feature 027 (T048, US4): Headless Playwright E2E journey for Zero-Training OCR Accuracy Helpers
 * and Geometry-Only Area Templates against real `mfbe-core`:
 * - Extended Scan Cleanup (Adaptive Binarization, Threshold, Stroke Weight + Reset)
 * - Global & Per-Project OCR Word Lists and PCRE2 Substitution Rules (Project-overrides-Global
 *   dimmed badge, live Test Rules preview, persistence)
 * - Verification Pane right-click quick actions (Add to Book Word List, Add Substitution Rule…)
 * - Apply Substitution Rules to Unedited Areas preserving `userEdited` text
 * - Geometry-only Area Templates (no Language/Title/Cleanup columns; applied areas default to Auto).
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Page } from '@playwright/test';

import { expect, test, type CoreHandle } from './fixtures/core';

const OCR_PDFS = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../tests/fixtures/pdf/ocr',
);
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

test.describe('Feature 027 US4 - Accuracy helpers, extended cleanup, and geometry-only templates', () => {
  test.beforeEach(async ({ core }) => {
    test.skip(!core.hasCore, 'needs mfbe-core (MFBE_CORE_BIN)');
  });

  test.afterEach(async ({ core }) => {
    if (!core.hasCore) return;
    await core.rpc('ocrAccuracy.saveGlobal', { words: [], rules: [] }).catch(() => {});
    const listed = await core
      .rpc<{ templates?: Array<{ id: string; name: string }> }>('ocrTemplates.list')
      .catch(() => ({ templates: [] }));
    for (const tpl of listed.templates ?? []) {
      if (tpl.name === 'Geometry Only Layout') {
        await core.rpc('ocrTemplates.delete', { id: tpl.id }).catch(() => {});
      }
    }
  });

  test('Extended Scan Cleanup, Global + Project Accuracy Rules, Verification Pane shortcuts, Apply to Unedited, and Geometry-Only Templates', async ({
    core,
    page,
  }) => {
    await core.openApp(page);
    await openPdfInManualOcr(core, page, ocrPdf('scan-bilingual-ru-en.pdf'));

    // 1. Extended Scan Cleanup: Adaptive Binarization gates Threshold; Stroke Weight adjusts -2..+2;
    // Reset restores defaults cleanly.
    await page.getByTestId('ocr-tb-cleanup').click();
    const cleanupDlg = page.getByTestId('ocr-scan-cleanup-popover');
    await expect(cleanupDlg).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId('ocr-cleanup-binarize-threshold')).toBeDisabled();

    await page.getByTestId('ocr-cleanup-adaptive-binarize').check();
    await expect(page.getByTestId('ocr-cleanup-binarize-threshold')).toBeEnabled();
    await page.getByTestId('ocr-cleanup-binarize-threshold').fill('15');
    await page.getByTestId('ocr-cleanup-stroke-weight').fill('1');
    await expect(page.getByTestId('ocr-cleanup-binarize-threshold-val')).toContainText('15');
    await expect(page.getByTestId('ocr-cleanup-stroke-weight-val')).toContainText('1');
    await waitForPageImageLoaded(page);

    await page.getByTestId('ocr-cleanup-reset').click();
    await expect(page.getByTestId('ocr-cleanup-adaptive-binarize')).not.toBeChecked();
    await expect(page.getByTestId('ocr-cleanup-stroke-weight')).toHaveValue('0');
    await page.getByTestId('ocr-cleanup-close').click();
    await expect(cleanupDlg).toBeHidden();

    // 2. Global Word List & Substitution Rules via Training menu.
    await page.getByTestId('menu-training').click();
    await page.getByTestId('menu-training-globalAccuracy').click();
    const accDlg = page.getByTestId('ocr-accuracy-dialog');
    await expect(accDlg).toBeVisible({ timeout: 10_000 });
    await expect(accDlg).toHaveAttribute('data-mode', 'global');

    await page.getByTestId('ocr-accuracy-add-word').click();
    await page.getByTestId('ocr-accuracy-global-word-0').fill('GlobalTerm');
    await page.getByTestId('ocr-accuracy-global-word-lang-0').selectOption('eng');

    await page.getByTestId('ocr-accuracy-tab-rules').click();
    await page.getByTestId('ocr-accuracy-add-rule').click();
    await page.getByTestId('ocr-accuracy-rule-find-0').fill('rn');
    await page.getByTestId('ocr-accuracy-rule-replace-0').fill('GLOBAL_M');

    // Live test preview uses core PCRE2 engine.
    await page.getByTestId('ocr-accuracy-test-input').fill('corning');
    await page.getByTestId('ocr-accuracy-test-run').click();
    await expect(page.getByTestId('ocr-accuracy-test-output')).toContainText('coGLOBAL_Ming');

    await page.getByTestId('ocr-accuracy-save').click();
    await expect(accDlg).toBeHidden({ timeout: 10_000 });

    const savedGlobal = await core.rpc<{
      words: Array<{ word: string; language: string }>;
      rules: Array<{ id: string; find: string; replace: string }>;
    }>('ocrAccuracy.getGlobal', {});
    expect(savedGlobal.words).toContainEqual({ word: 'GlobalTerm', language: 'eng' });
    expect(savedGlobal.rules.length).toBe(1);
    const globalRuleId = savedGlobal.rules[0]!.id;

    // 3. Project Word List & Substitution Rules: override Global rule on same (find, case, regex).
    await page.getByTestId('menu-training').click();
    await page.getByTestId('menu-training-projectAccuracy').click();
    await expect(accDlg).toBeVisible({ timeout: 10_000 });
    await expect(accDlg).toHaveAttribute('data-mode', 'project');

    await page.getByTestId('ocr-accuracy-project-words-input').fill('BookHeroName');
    await page.getByTestId('ocr-accuracy-tab-rules').click();
    await page.getByTestId('ocr-accuracy-add-rule').click();
    await page.getByTestId('ocr-accuracy-rule-find-0').fill('rn');
    await page.getByTestId('ocr-accuracy-rule-replace-0').fill('PROJECT_M');

    // Inherited Global rule shows dimmed "Overridden by project" badge.
    await expect(
      page.getByTestId(`ocr-accuracy-global-inherited-row-${globalRuleId}`),
    ).toHaveAttribute('data-overridden', 'true');
    await expect(page.getByTestId(`ocr-accuracy-overridden-badge-${globalRuleId}`)).toBeVisible();

    // Live test preview applies Project override instead of Global rule.
    await page.getByTestId('ocr-accuracy-test-input').fill('corning');
    await page.getByTestId('ocr-accuracy-test-run').click();
    await expect(page.getByTestId('ocr-accuracy-test-output')).toContainText('coPROJECT_Ming');

    await page.getByTestId('ocr-accuracy-save').click();
    await expect(accDlg).toBeHidden({ timeout: 10_000 });

    // 4. Draw two Text areas, recognize both, manually edit area 2, use Verification Pane
    // right-click shortcuts, and verify Apply Substitution Rules skips userEdited area 2.
    const area1 = await drawTextArea(page, 0.04, 0.04, 0.94, 0.44);
    const area2 = await drawTextArea(page, 0.04, 0.48, 0.94, 0.92);

    await page.getByTestId('ocr-verify-recognize-all').click();
    const ta1 = page.getByTestId(`ocr-verify-textarea-${area1}`);
    const ta2 = page.getByTestId(`ocr-verify-textarea-${area2}`);
    await expect(ta1).toBeVisible({ timeout: 20_000 });
    await expect(ta2).toBeVisible({ timeout: 20_000 });
    await expect
      .poll(async () => (await ta1.innerText()).trim().length, { timeout: 20_000 })
      .toBeGreaterThan(0);
    // Wait until Recognize All finishes area 2 as well so in-flight OCR cannot overwrite our manual edit.
    await expect(page.getByTestId(`ocr-verify-recognize-${area2}`)).toHaveText(/Re-recognize/i, {
      timeout: 20_000,
    });
    await expect(page.getByTestId(`ocr-verify-recognize-${area2}`)).toBeEnabled({
      timeout: 20_000,
    });

    // Manually edit area 2 so userEdited = true.
    const rawArea1 = (await ta1.innerText()).trim();
    const firstWord = rawArea1.split(/\s+/)[0] ?? 'Test';
    await ta2.fill(`KEEP_EDITED ${firstWord}`);

    // Right-click near the top-left of area 1's Verification Pane editor to add word & open
    // pre-filled rule dialog.
    await ta1.scrollIntoViewIfNeeded();
    await ta1.click({ position: { x: 10, y: 10 } });
    await ta1.click({ button: 'right', position: { x: 10, y: 10 } });
    await expect(page.getByTestId('ocr-verify-ctx-add-word')).toBeVisible({ timeout: 5_000 });
    await page.getByTestId('ocr-verify-ctx-add-word').click();

    await ta1.click({ button: 'right', position: { x: 10, y: 10 } });
    await expect(page.getByTestId('ocr-verify-ctx-add-rule')).toBeVisible({ timeout: 5_000 });
    await page.getByTestId('ocr-verify-ctx-add-rule').click();

    await expect(accDlg).toBeVisible({ timeout: 10_000 });
    // New pre-filled rule row (index 1, after the earlier `rn` rule) has the clicked word pre-filled!
    const prefilledFind = await page.getByTestId('ocr-accuracy-rule-find-1').inputValue();
    expect(prefilledFind.length).toBeGreaterThan(0);
    expect(rawArea1).toContain(prefilledFind);
    await page.getByTestId('ocr-accuracy-rule-replace-1').fill('SUBST_OK');
    await page.getByTestId('ocr-accuracy-apply-unedited').click();
    await expect(page.getByTestId('ocr-accuracy-status')).toBeVisible({ timeout: 10_000 });
    await page.getByTestId('ocr-accuracy-save').click();
    await expect(accDlg).toBeHidden();

    // Unedited Area 1 was updated while manually edited Area 2 stayed intact!
    await expect(ta1).toContainText('SUBST_OK');
    await expect(ta2).toHaveText(`KEEP_EDITED ${firstWord}`);

    // 5. Geometry-only Area Templates: assign non-Auto language + Heading role on Area 1, save
    // as template, verify no Language/Title/Cleanup columns exist, apply (Replace), verify Auto!
    await page.getByTestId(`ocr-area-${area1}`).click();
    await page.getByTestId('ocr-tb-area-lang').selectOption('rus');
    await page.getByTestId('ocr-tb-semantic-role').selectOption('heading1');
    await expect(page.getByTestId('ocr-tb-semantic-role')).toHaveValue('heading1');

    await page.getByTestId('ocr-tb-templates').click();
    const tplDlg = page.getByTestId('ocr-templates-dialog');
    await expect(tplDlg).toBeVisible({ timeout: 10_000 });

    await page.getByTestId('ocr-template-save-current').click();
    await expect(page.getByTestId('ocr-save-template-input')).toBeVisible({ timeout: 10_000 });
    await page.getByTestId('ocr-save-template-input-input').fill('Geometry Only Layout');
    await page.getByTestId('ocr-save-template-input-button-ok').click();
    await expect(page.getByTestId('ocr-tpl-area-w-0')).toBeVisible({ timeout: 10_000 });

    // Legacy Language / Section Title / Cleanup columns must NOT exist.
    await expect(page.getByTestId('ocr-tpl-area-lang-0')).toHaveCount(0);
    await expect(page.getByTestId('ocr-tpl-area-title-0')).toHaveCount(0);
    await expect(page.getByTestId('ocr-tpl-area-cleanup-0')).toHaveCount(0);

    // Apply template (Replace on Current Page); Templates dialog closes automatically after apply.
    await page.getByTestId('ocr-template-apply').click();
    const scopeDlg = page.getByTestId('ocr-scope-dialog');
    await expect(scopeDlg).toBeVisible({ timeout: 10_000 });
    await page.getByTestId('ocr-scope-current').check();
    await page.getByTestId('ocr-tpl-apply-mode-replace').check();
    await page.getByTestId('ocr-scope-apply').click();
    await expect(scopeDlg).toBeHidden();
    await expect(tplDlg).toBeHidden();

    // Applied text area defaults strictly to `Auto` with `semanticRole === 'body'`!
    await page.getByTestId('ocr-tb-tool-select').click();
    const firstApplied = page.locator('[data-testid^="ocr-area-"][data-area-type="text"]').first();
    await firstApplied.click();
    await expect(page.getByTestId('ocr-tb-area-lang')).toHaveValue('auto');
    await expect(page.getByTestId('ocr-tb-semantic-role')).toHaveValue('body');
  });
});
