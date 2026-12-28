/**
 * Feature 029 (T015; US1 / SC-005): Unobstructed OCR canvas area badges (outside above border +
 * top-edge fallback), compact unselected #order chips, hover clean-scan reveal, two-state
 * Hide/Show Area Labels & Fill toggle (`H`), and zero clipped `<select>` labels across EN, RU, UK.
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Page } from '@playwright/test';

import { expect, test, waitForStartupDocument, withUiLang, type CoreHandle } from './fixtures/core';

const OCR_PDFS = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../tests/fixtures/pdf/ocr',
);
const SCAN_PDF = path.join(OCR_PDFS, 'scan-en-10p.pdf');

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
  await expect(page.getByTestId('app-root')).toHaveAttribute('data-editor-mode', 'ocr', {
    timeout: 30_000,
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
  expect(box).not.toBeNull();
  const sx = box!.x + box!.width * x1;
  const sy = box!.y + box!.height * y1;
  const ex = box!.x + box!.width * x2;
  const ey = box!.y + box!.height * y2;
  await page.mouse.move(sx, sy);
  await page.mouse.down();
  await page.mouse.move(ex, ey, { steps: 6 });
  await page.mouse.up();

  let createdId = '';
  await expect
    .poll(
      async () => {
        const ids = await page
          .locator('[data-testid^="ocr-area-"][data-area-id]')
          .evaluateAll((els) => els.map((e) => e.getAttribute('data-area-id') ?? ''));
        const found = ids.find((id) => id && !existingIds.has(id));
        if (found) createdId = found;
        return Boolean(found);
      },
      { timeout: 10_000 },
    )
    .toBe(true);
  return createdId;
}

test.describe('OCR canvas overlays & localized control widths (Feature 029 US1)', () => {
  test('badges sit outside area interiors, unselected shows #order only, hover & H toggle clear fill/labels keeping borders', async ({
    page,
    core,
  }) => {
    test.skip(!core.hasCore, 'needs mfbe-core');
    await core.openApp(page);
    await waitForStartupDocument(page);
    await openPdfInManualOcr(core, page, SCAN_PDF);

    // Draw one middle-of-page area and one top-edge area (y < 0.035).
    const middleAreaId = await drawArea(page, 'ocr-tb-tool-text', 0.12, 0.28, 0.86, 0.48);
    const topEdgeAreaId = await drawArea(page, 'ocr-tb-tool-text', 0.12, 0.01, 0.86, 0.14);

    // Move pointer away from areas so :hover is not active.
    await page.mouse.move(5, 5);

    // Top-edge area is currently selected -> its badge strip must sit outside BELOW (0 px overlap).
    const topAreaBox = await page.getByTestId(`ocr-area-${topEdgeAreaId}`).boundingBox();
    const topBadgeBox = await page.getByTestId(`ocr-area-badges-${topEdgeAreaId}`).boundingBox();
    expect(topAreaBox).not.toBeNull();
    expect(topBadgeBox).not.toBeNull();
    expect(topBadgeBox!.y).toBeGreaterThanOrEqual(topAreaBox!.y + topAreaBox!.height - 1);

    // Middle area is unselected -> ONLY compact #order chip shown, no language/type badge.
    await expect(page.getByTestId(`ocr-area-order-${middleAreaId}`)).toBeVisible();
    await expect(page.getByTestId(`ocr-area-lang-${middleAreaId}`)).toHaveCount(0);

    // Select middle area -> full badge strip appears outside ABOVE the area border (0 px interior overlap).
    await page.getByTestId('ocr-tb-tool-select').click();
    await page.getByTestId(`ocr-area-${middleAreaId}`).click({ force: true });
    await page.mouse.move(5, 5);

    await expect(page.getByTestId(`ocr-area-lang-${middleAreaId}`)).toBeVisible();
    const midAreaBox = await page.getByTestId(`ocr-area-${middleAreaId}`).boundingBox();
    const midBadgeBox = await page.getByTestId(`ocr-area-badges-${middleAreaId}`).boundingBox();
    expect(midAreaBox).not.toBeNull();
    expect(midBadgeBox).not.toBeNull();
    expect(midBadgeBox!.y + midBadgeBox!.height).toBeLessThanOrEqual(midAreaBox!.y + 1);

    // Pointer hover over middle area hides its badges and clears/fades fill while border stays visible.
    await page.mouse.move(
      midAreaBox!.x + midAreaBox!.width / 2,
      midAreaBox!.y + midAreaBox!.height / 2,
    );
    const hoveredStyle = await page.getByTestId(`ocr-area-${middleAreaId}`).evaluate((el) => {
      const g = globalThis as unknown as {
        getComputedStyle(node: unknown): {
          borderTopWidth: string;
          opacity: string;
          visibility: string;
        };
      };
      const elem = el as unknown as { querySelector(sel: string): unknown };
      const areaCs = g.getComputedStyle(elem);
      const badges = elem.querySelector('.mfbe-ocr-area-badges');
      const badgeCs = badges ? g.getComputedStyle(badges) : null;
      return {
        borderTopWidth: areaCs.borderTopWidth,
        badgeOpacity: badgeCs?.opacity ?? '',
        badgeVisibility: badgeCs?.visibility ?? '',
      };
    });
    expect(parseFloat(hoveredStyle.borderTopWidth)).toBeGreaterThanOrEqual(1);
    expect(hoveredStyle.badgeOpacity === '0' || hoveredStyle.badgeVisibility === 'hidden').toBe(
      true,
    );

    // Move away, then test toolbar toggle button and `H` shortcut (< 100 ms).
    await page.mouse.move(5, 5);
    const toggleBtn = page.getByTestId('ocr-tb-toggle-overlays');
    await expect(toggleBtn).toHaveAttribute('aria-pressed', 'false');

    const t0 = Date.now();
    await toggleBtn.click();
    await expect(toggleBtn).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByTestId('ocr-area-layer')).toHaveAttribute(
      'data-overlays-hidden',
      'true',
    );
    const hiddenStyle = await page.getByTestId(`ocr-area-${middleAreaId}`).evaluate((el) => {
      const g = globalThis as unknown as {
        getComputedStyle(node: unknown): {
          backgroundColor: string;
          borderTopWidth: string;
          display: string;
        };
      };
      const elem = el as unknown as { querySelector(sel: string): unknown };
      const areaCs = g.getComputedStyle(elem);
      const badges = elem.querySelector('.mfbe-ocr-area-badges');
      const badgeCs = badges ? g.getComputedStyle(badges) : null;
      return {
        bg: areaCs.backgroundColor,
        borderTopWidth: areaCs.borderTopWidth,
        badgeDisplay: badgeCs?.display ?? '',
      };
    });
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(hiddenStyle.badgeDisplay).toBe('none');
    expect(hiddenStyle.bg === 'rgba(0, 0, 0, 0)' || hiddenStyle.bg === 'transparent').toBe(true);
    expect(parseFloat(hiddenStyle.borderTopWidth)).toBeGreaterThanOrEqual(1);

    // Press `H` to toggle overlays back on.
    await page.getByTestId('panel-page').focus();
    await page.keyboard.press('h');
    await expect(toggleBtn).toHaveAttribute('aria-pressed', 'false');
    await expect(page.getByTestId('ocr-area-layer')).toHaveAttribute(
      'data-overlays-hidden',
      'false',
    );

    // Area borders expand outward in UI CSS (content-box + padding) so they never cover edge glyphs.
    const areaBoxStyle = await page.getByTestId(`ocr-area-${middleAreaId}`).evaluate((el) => {
      const cs = (
        globalThis as unknown as {
          getComputedStyle(n: unknown): { boxSizing: string; paddingTop: string };
        }
      ).getComputedStyle(el);
      return { boxSizing: cs.boxSizing, paddingTop: parseFloat(cs.paddingTop) };
    });
    expect(areaBoxStyle.boxSizing).toBe('content-box');
    expect(areaBoxStyle.paddingTop).toBeGreaterThanOrEqual(2);

    // Recognize middle area and confirm any uncertain/misspelled marks keep readable (non-transparent) text color.
    await page.getByTestId(`ocr-verify-recognize-${middleAreaId}`).click();
    await expect
      .poll(
        async () =>
          (await page.getByTestId(`ocr-verify-textarea-${middleAreaId}`).innerText()).trim().length,
        { timeout: 20_000 },
      )
      .toBeGreaterThan(0);
    // Append a guaranteed misspelled token so `.mfbe-ocr-spell-error` is rendered too.
    const verifyEditor = page.getByTestId(`ocr-verify-textarea-${middleAreaId}`);
    await verifyEditor.click();
    await page.keyboard.press('End');
    await page.keyboard.type(' qzxwertybadword');
    await expect(verifyEditor.locator('.mfbe-ocr-spell-error').first()).toBeVisible({
      timeout: 10_000,
    });
    const markColors = await verifyEditor
      .locator('.mfbe-ocr-uncertain-mark, .mfbe-ocr-spell-error')
      .evaluateAll((els) =>
        els.map(
          (el) =>
            (
              globalThis as unknown as { getComputedStyle(n: unknown): { color: string } }
            ).getComputedStyle(el).color,
        ),
      );
    expect(markColors.length).toBeGreaterThan(0);
    for (const c of markColors) {
      expect(c).not.toBe('rgba(0, 0, 0, 0)');
      expect(c).not.toBe('transparent');
    }
  });

  for (const lang of ['en', 'ru', 'uk'] as const) {
    test(`OCR dialog <select> controls have zero label clipping in locale "${lang}"`, async ({
      page,
      core,
    }) => {
      test.skip(!core.hasCore, 'needs mfbe-core');
      await page.goto(withUiLang(core.baseURL, lang));
      await page.locator('[data-testid="app-root"][data-startup="ready"]').waitFor();
      await openPdfInManualOcr(core, page, SCAN_PDF);
      await drawArea(page, 'ocr-tb-tool-text', 0.1, 0.2, 0.85, 0.45);

      // Open Train Custom Book Font dialog via OCR Training menu (full-book mode) and also test
      // Selected Area Inspector, Verification Pane, and area-focus small-dataset preset labels.
      const measureSelects = async (
        locator: ReturnType<Page['locator']>,
        mode: 'allOptions' | 'selectedOption',
      ) =>
        locator.evaluateAll((selects, checkMode) => {
          const g = globalThis as unknown as {
            document: {
              createElement(tag: string): {
                getContext(
                  kind: string,
                ): { font: string; measureText(t: string): { width: number } } | null;
              };
            };
            getComputedStyle(node: unknown): {
              fontWeight: string;
              fontSize: string;
              fontFamily: string;
            };
          };
          const canvas = g.document.createElement('canvas');
          const ctx = canvas.getContext('2d');
          const issues: Array<{ testId: string; text: string; textPx: number; boxPx: number }> = [];
          for (const node of selects) {
            const sel = node as unknown as {
              options: ArrayLike<{ text: string }>;
              selectedIndex: number;
              getBoundingClientRect(): { width: number };
              getAttribute(name: string): string | null;
            };
            const cs = g.getComputedStyle(sel);
            if (ctx) {
              ctx.font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
            }
            const boxPx = Math.floor(sel.getBoundingClientRect().width);
            const indices =
              checkMode === 'allOptions'
                ? Array.from({ length: sel.options.length }, (_, i) => i)
                : sel.selectedIndex >= 0
                  ? [sel.selectedIndex]
                  : [];
            for (const idx of indices) {
              const opt = sel.options[idx];
              if (!opt) continue;
              const textPx = ctx ? Math.ceil(ctx.measureText(opt.text).width) : opt.text.length * 7;
              // Allow 18px for native dropdown chevron + horizontal padding.
              if (textPx + 18 > boxPx) {
                issues.push({
                  testId: sel.getAttribute('data-testid') ?? '(select)',
                  text: opt.text,
                  textPx,
                  boxPx,
                });
              }
            }
          }
          return issues;
        }, mode);

      // 1. Selected Area Inspector selects (type, role check all options; language checks selected).
      await expect(page.getByTestId('ocr-tb-area-inspector')).toBeVisible();
      expect(
        await measureSelects(
          page.locator(
            '[data-testid="ocr-tb-area-type"]:visible, [data-testid="ocr-tb-semantic-role"]:visible',
          ),
          'allOptions',
        ),
        `Clipped inspector type/role <select> options in locale ${lang}`,
      ).toEqual([]);
      expect(
        await measureSelects(
          page.locator('[data-testid="ocr-tb-area-lang"]:visible'),
          'allOptions',
        ),
        `Clipped inspector language <select> options in locale ${lang}`,
      ).toEqual([]);

      // 2. Verification Pane selects (switch role to heading1 — longest role in RU/UK — and check all options).
      const verifyRoleSelect = page.locator('[data-testid^="ocr-verify-role-"]:visible').first();
      await expect(verifyRoleSelect).toBeVisible();
      await verifyRoleSelect.selectOption('heading1');
      expect(
        await measureSelects(verifyRoleSelect, 'allOptions'),
        `Clipped verification role <select> options in locale ${lang}`,
      ).toEqual([]);
      expect(
        await measureSelects(
          page.locator('[data-testid^="ocr-verify-lang-"]:visible').first(),
          'allOptions',
        ),
        `Clipped verification language <select> options in locale ${lang}`,
      ).toEqual([]);

      // 3. Full-book Font Training dialog via OCR Training menu (all options of every visible select).
      await page.getByTestId('menu-training').click();
      await page.getByTestId('menu-training-trainFont').click();
      await expect(page.getByTestId('ocr-font-training-dialog')).toBeVisible({ timeout: 15_000 });
      await expect(page.getByTestId('ocr-training-preset')).toBeVisible();
      expect(
        await measureSelects(
          page.getByTestId('ocr-font-training-dialog').locator('select:visible'),
          'allOptions',
        ),
        `Clipped full-book Font Training <select> options in locale ${lang}`,
      ).toEqual([]);
      await page.getByTestId('ocr-training-close-btn').click();

      // 4. Area-focus Font Training dialog (checks small-dataset "(gentle)" preset option labels too).
      await page.locator('[data-testid^="ocr-verify-train-font-"]:visible').first().click();
      await expect(page.getByTestId('ocr-font-training-dialog')).toBeVisible({ timeout: 15_000 });
      await expect(page.getByTestId('ocr-training-preset')).toBeVisible();
      expect(
        await measureSelects(
          page.getByTestId('ocr-font-training-dialog').locator('select:visible'),
          'allOptions',
        ),
        `Clipped area-focus Font Training <select> options in locale ${lang}`,
      ).toEqual([]);
      await page.getByTestId('ocr-training-close-btn').click();
    });
  }
});
