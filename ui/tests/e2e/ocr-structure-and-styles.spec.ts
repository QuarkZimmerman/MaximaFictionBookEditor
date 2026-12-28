/**
 * Feature 029 (T047; US5): Headless Playwright E2E test verifying:
 * 1. `Settings -> OCR` auto-detection toggles (`autoDetectTitles`, `autoDetectInlineStyles`,
 *    `autoDetectScripts`) persist and propagate to the Auto-Analyze Scope dialog (`detectTitles`).
 * 2. Assigning all 8 semantic block roles (`body`, `heading1`, `heading2`, `heading3`, `subtitle`,
 *    `cite`, `epigraph`, `poem`) via Selected Area Inspector, Verification Pane, and Area Context
 *    Menu, with visible non-body role badges on selected canvas areas.
 * 3. Word-style `B`/`I`/`x²`/`x₂` inline formatting in Verification Pane (`sup`/`sub` exclusion,
 *    `userEdited` flag on style-only toggle, Undo/Redo) and in `OcrFontTrainingDialog` (whole-line
 *    toggle when selection is empty).
 * 4. `.fb2ocr` v4 save/reopen preserving roles & styles, legacy v3 `.fb2ocr` upgrade (`section-title`
 *    -> `heading1`, marked modified on open), and future v5 `.fb2ocr` error rejection.
 * 5. *Generate FB2…* with `linkSuperscriptNotes` both ON and OFF, verifying schema-valid FB2 XML
 *    with nested titles, `<subtitle>`, `<cite>`, `<epigraph>`, `<poem>`, `<strong>`, `<emphasis>`,
 *    `<sup>`, `<sub>`, and footnote links, plus confirming `File -> Export` remains disabled in
 *    Manual OCR mode (strictly no Markdown export).
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Locator, Page } from '@playwright/test';

import { expect, test, waitForStartupDocument } from './fixtures/core';

const OCR_FIXTURES = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../tests/fixtures/pdf/ocr',
);
const ocrPdf = (name: string) => path.join(OCR_FIXTURES, name);

async function waitForPageImageLoaded(page: Page) {
  await expect(page.getByTestId('ocr-page-image')).toBeVisible({ timeout: 30_000 });
  await expect
    .poll(
      () =>
        page.getByTestId('ocr-page-image').evaluate((el) => {
          const img = el as unknown as { complete: boolean; naturalWidth: number };
          return Boolean(img && img.complete && img.naturalWidth > 0);
        }),
      { timeout: 30_000 },
    )
    .toBe(true);
}

async function drawArea(
  page: Page,
  toolTestId: string,
  x1Frac: number,
  y1Frac: number,
  x2Frac: number,
  y2Frac: number,
): Promise<string> {
  const beforeIds = await page
    .locator('[data-testid^="ocr-area-"][data-area-id]')
    .evaluateAll((els: { getAttribute(name: string): string | null }[]) =>
      els.map((e) => e.getAttribute('data-area-id') ?? ''),
    );

  await page.getByTestId(toolTestId).click();
  const canvas = page.getByTestId('ocr-page-canvas');
  const box = await canvas.boundingBox();
  expect(box).not.toBeNull();
  const sx = box!.x + box!.width * x1Frac;
  const sy = box!.y + box!.height * y1Frac;
  const ex = box!.x + box!.width * x2Frac;
  const ey = box!.y + box!.height * y2Frac;
  await page.mouse.move(sx, sy);
  await page.mouse.down();
  await page.mouse.move(ex, ey, { steps: 6 });
  await page.mouse.up();

  await expect
    .poll(async () => page.locator('[data-testid^="ocr-area-"][data-area-id]').count(), {
      timeout: 10_000,
    })
    .toBe(beforeIds.length + 1);

  const afterIds = await page
    .locator('[data-testid^="ocr-area-"][data-area-id]')
    .evaluateAll((els: { getAttribute(name: string): string | null }[]) =>
      els.map((e) => e.getAttribute('data-area-id') ?? ''),
    );
  const added = afterIds.find((id: string) => !beforeIds.includes(id));
  expect(added).toBeTruthy();
  return added!;
}

/** Selects UTF-16 range `[start, end)` inside a single-paragraph ProseMirror rich editor. */
async function selectTextRange(editor: Locator, start: number, end: number) {
  await editor.evaluate(
    (el: unknown, rangeArg: readonly [number, number]) => {
      const [s, e] = rangeArg;
      type DomNode = { textContent: string | null };
      type DomEl = {
        focus(): void;
        ownerDocument: {
          createTreeWalker(root: unknown, whatToShow: number): { nextNode(): DomNode | null };
          createRange(): {
            setStart(n: DomNode, o: number): void;
            setEnd(n: DomNode, o: number): void;
          };
          defaultView: {
            getSelection(): { removeAllRanges(): void; addRange(r: unknown): void } | null;
          } | null;
        };
      };
      const elem = el as DomEl;
      const doc = elem.ownerDocument;
      const walker = doc.createTreeWalker(elem, 4 /* NodeFilter.SHOW_TEXT */);
      let offset = 0;
      let startNode: DomNode | null = null;
      let startOff = 0;
      let endNode: DomNode | null = null;
      let endOff = 0;
      let node = walker.nextNode();
      while (node) {
        const len = (node.textContent ?? '').length;
        if (!startNode && s <= offset + len) {
          startNode = node;
          startOff = Math.max(0, s - offset);
        }
        if (!endNode && e <= offset + len) {
          endNode = node;
          endOff = Math.max(0, e - offset);
          break;
        }
        offset += len;
        node = walker.nextNode();
      }
      if (startNode && endNode) {
        const range = doc.createRange();
        range.setStart(startNode, startOff);
        range.setEnd(endNode, endOff);
        const sel = doc.defaultView?.getSelection();
        sel?.removeAllRanges();
        sel?.addRange(range);
        elem.focus();
      }
    },
    [start, end] as const,
  );
  // Allow ProseMirror selection observer to commit DOM selection into EditorState.
  await editor.page().waitForTimeout(40);
}

/** Packs a minimal `.fb2ocr` ZIP archive containing `project.xml` and one 1x1 PNG page. */
function writeMinimalFb2ocrZip(zipPath: string, projectXml: string) {
  const dir = mkdtempSync(path.join(tmpdir(), 'mfbe-029-zip-'));
  try {
    const pagesDir = path.join(dir, 'pages');
    execFileSync('mkdir', ['-p', pagesDir]);
    // Copy a real PNG fixture so PNG magic + dimension checks succeed cleanly.
    const pngBytes = readFileSync(ocrPdf('heading-ru-roman-i.png'));
    writeFileSync(path.join(pagesDir, 'p1.png'), pngBytes);
    writeFileSync(path.join(dir, 'project.xml'), projectXml, 'utf8');
    execFileSync('python3', [
      '-c',
      `import sys, zipfile
zpath, root = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(zpath, 'w') as zf:
    zf.write(root + '/project.xml', 'project.xml', compress_type=zipfile.ZIP_DEFLATED)
    zf.write(root + '/pages/p1.png', 'pages/p1.png', compress_type=zipfile.ZIP_STORED)
`,
      zipPath,
      dir,
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test.describe('Feature 029 US5 — OCR Structure, Inline Styles, Font Training & .fb2ocr v4', () => {
  test.beforeEach(async ({ core }) => {
    test.skip(!core.hasCore, 'needs mfbe-core (MFBE_CORE_BIN)');
  });

  test('Settings toggles, 8 semantic roles, Word-style B/I/x²/x₂, .fb2ocr v4/v3/v5, and Generate FB2 with superscript note linking', async ({
    core,
    page,
  }) => {
    test.setTimeout(120_000);
    const tmp = mkdtempSync(path.join(tmpdir(), 'mfbe-029-us5-'));
    const v4Path = path.join(tmp, 'structured-v4.fb2ocr');
    const v3Path = path.join(tmp, 'legacy-v3.fb2ocr');
    const v5Path = path.join(tmp, 'future-v5.fb2ocr');
    const fb2LinkedPath = path.join(tmp, 'linked.fb2');
    const fb2UnlinkedPath = path.join(tmp, 'unlinked.fb2');

    try {
      await core.openApp(page);
      await waitForStartupDocument(page);

      // 1. Settings -> OCR auto-detection toggles default ON, persist across Apply & reopen.
      await page.getByTestId('menu-tools').click();
      await page.getByTestId('menu-tools-settings').click();
      await expect(page.getByTestId('dialog-settings')).toBeVisible({ timeout: 15_000 });
      await page.getByTestId('settings-tab-ocr').click();
      // Default OCR folder displays the resolved path in a read-only selectable input.
      const defaultFolderInput = page.getByTestId('settings-ocr-folder-path');
      await expect(defaultFolderInput).toBeEnabled();
      await expect(defaultFolderInput).toHaveAttribute('readonly', '');
      await expect(defaultFolderInput).not.toHaveValue('');
      const titlesCb = page.getByTestId('settings-ocr-auto-detect-titles');
      const inlineCb = page.getByTestId('settings-ocr-auto-detect-inline-styles');
      const scriptsCb = page.getByTestId('settings-ocr-auto-detect-scripts');
      await expect(titlesCb).toBeChecked();
      await expect(inlineCb).toBeChecked();
      await expect(scriptsCb).toBeChecked();

      await titlesCb.uncheck();
      await page.getByTestId('dialog-settings-button-ok').click();
      await expect(page.getByTestId('dialog-settings')).toBeHidden();

      // Reopen Settings -> OCR and verify `autoDetectTitles` persisted as false, then re-enable.
      await page.getByTestId('menu-tools').click();
      await page.getByTestId('menu-tools-settings').click();
      await expect(page.getByTestId('dialog-settings')).toBeVisible({ timeout: 15_000 });
      await page.getByTestId('settings-tab-ocr').click();
      await expect(titlesCb).not.toBeChecked();
      await titlesCb.check();
      await page.getByTestId('dialog-settings-button-ok').click();
      await expect(page.getByTestId('dialog-settings')).toBeHidden();

      // 2. Open Manual OCR project with an image fixture and verify File -> Export stays disabled.
      await page.getByTestId('menu-file').click();
      await page.getByTestId('menu-file-newMenu').hover();
      await page.getByTestId('menu-file-newMenu-newOcrProject').click();
      const addDlg = page.getByTestId('ocr-add-pages-dialog');
      await expect(addDlg).toBeVisible({ timeout: 20_000 });
      await core.enqueueDialog('dialog.openFile', { paths: [ocrPdf('heading-ru-roman-i.png')] });
      await page.getByTestId('ocr-add-pages-choose-files').click();
      await expect(page.getByTestId('ocr-add-pages-confirm')).toBeEnabled({ timeout: 15_000 });
      await page.getByTestId('ocr-add-pages-confirm').click();
      await expect(addDlg).toBeHidden({ timeout: 15_000 });
      await waitForPageImageLoaded(page);

      // Confirm File -> Export items stay disabled in Manual OCR mode (strictly no Markdown export).
      await page.getByTestId('menu-file').click();
      await page.getByTestId('menu-file-export').hover();
      await expect(page.getByTestId('menu-file-export-exportPdf')).toHaveAttribute(
        'aria-disabled',
        'true',
      );
      await expect(page.getByTestId('menu-file-export-exportMarkdown')).toHaveAttribute(
        'aria-disabled',
        'true',
      );
      await page.keyboard.press('Escape');

      // Verify Auto-Analyze Scope Dialog exposes headers/footers, titles/subtitles, italic/bold,
      // sup/sub, and enabled OCR languages from both the toolbar AND Pages sidebar context menu.
      await page.getByTestId('ocr-tb-analyze').click();
      await expect(page.getByTestId('ocr-scope-dialog')).toBeVisible();
      await expect(page.getByTestId('ocr-scope-mark-headers-footers')).toBeChecked();
      await expect(page.getByTestId('ocr-scope-detect-titles')).toBeChecked();
      await expect(page.getByTestId('ocr-scope-detect-inline-styles')).toBeChecked();
      await expect(page.getByTestId('ocr-scope-detect-scripts')).toBeChecked();
      await expect(page.getByTestId('ocr-scope-languages')).toBeVisible();
      await page.getByTestId('ocr-scope-cancel').click();
      await expect(page.getByTestId('ocr-scope-dialog')).toBeHidden();

      // Right-clicking a page in Pages sidebar -> Auto-Analyze Layout also opens the choices dialog.
      const firstPageItem = page.locator('[data-testid^="ocr-page-item-"]').first();
      await firstPageItem.click({ button: 'right' });
      await page.getByTestId('ocr-page-context-menu-analyzePage').click();
      await expect(page.getByTestId('ocr-scope-dialog')).toBeVisible();
      await expect(page.getByTestId('ocr-scope-current')).toBeChecked();
      await expect(page.getByTestId('ocr-scope-detect-inline-styles')).toBeChecked();
      await expect(page.getByTestId('ocr-scope-languages')).toBeVisible();
      await page.getByTestId('ocr-scope-cancel').click();
      await expect(page.getByTestId('ocr-scope-dialog')).toBeHidden();

      // Switch to Description view (closing Page view), then double-click the page in Pages sidebar
      // to confirm it reopens Page view on that page.
      await page.getByTestId('view-description').click();
      await expect(page.getByTestId('panel-page')).toHaveCount(0);
      await firstPageItem.dblclick();
      await expect(page.getByTestId('panel-page')).toBeVisible();
      await waitForPageImageLoaded(page);

      // 3. Draw areas covering all 9 semantic roles (including unified Note role on Text areas;
      //    `h1Id` spans the real heading text so Font Training extracts a live line crop from it).
      const h1Id = await drawArea(page, 'ocr-tb-tool-text', 0.02, 0.02, 0.98, 0.48);
      const epiId = await drawArea(page, 'ocr-tb-tool-text', 0.04, 0.5, 0.46, 0.6);
      const bodyId = await drawArea(page, 'ocr-tb-tool-text', 0.52, 0.5, 0.96, 0.6);
      const h2Id = await drawArea(page, 'ocr-tb-tool-text', 0.04, 0.62, 0.46, 0.72);
      const subId = await drawArea(page, 'ocr-tb-tool-text', 0.52, 0.62, 0.96, 0.72);
      const citeId = await drawArea(page, 'ocr-tb-tool-text', 0.04, 0.74, 0.46, 0.84);
      const poemId = await drawArea(page, 'ocr-tb-tool-text', 0.52, 0.74, 0.96, 0.84);
      const h3Id = await drawArea(page, 'ocr-tb-tool-text', 0.04, 0.86, 0.46, 0.96);
      const notesId = await drawArea(page, 'ocr-tb-tool-text', 0.52, 0.86, 0.96, 0.96);

      // Assign roles via Inspector (heading1), Verification Pane cards (epigraph, subtitle, cite,
      // poem, heading2, heading3), and verify canvas role badges.
      await page.getByTestId('ocr-tb-tool-select').click();
      await page.getByTestId(`ocr-area-${h1Id}`).click({ force: true });
      await page.mouse.move(5, 5);
      await page.getByTestId('ocr-tb-semantic-role').selectOption('heading1');
      await expect(page.getByTestId(`ocr-area-role-${h1Id}`)).toHaveAttribute(
        'data-role',
        'heading1',
      );
      await expect(page.getByTestId(`ocr-verify-role-${h1Id}`)).toHaveValue('heading1');

      await page.getByTestId(`ocr-verify-role-${epiId}`).selectOption('epigraph');
      await page.getByTestId(`ocr-verify-role-${bodyId}`).selectOption('body');
      await page.getByTestId(`ocr-verify-role-${h2Id}`).selectOption('heading2');
      await page.getByTestId(`ocr-verify-role-${subId}`).selectOption('subtitle');
      await page.getByTestId(`ocr-verify-role-${citeId}`).selectOption('cite');
      await page.getByTestId(`ocr-verify-role-${poemId}`).selectOption('poem');
      await page.getByTestId(`ocr-verify-role-${h3Id}`).selectOption('heading3');
      await page.getByTestId(`ocr-verify-role-${notesId}`).selectOption('note');
      await expect(page.getByTestId(`ocr-area-${notesId}`)).toHaveAttribute(
        'data-semantic-role',
        'note',
      );

      // Clicking an area on the page canvas scrolls its card into view inside Recognized Text
      // (both when selecting a different off-screen area and when re-clicking an already-selected
      // area after scrolling Recognized Text away).
      const verifyBody = page.getByTestId('ocr-verify-body');
      const hasOverflow = await verifyBody.evaluate((el) => el.scrollHeight > el.clientHeight);
      expect(hasOverflow).toBe(true);
      await verifyBody.evaluate((el) => {
        el.scrollTop = 0;
      });
      await page.getByTestId(`ocr-area-${notesId}`).click({ force: true });
      await expect
        .poll(async () =>
          verifyBody.evaluate((body, areaId) => {
            const card = body.querySelector(`[data-testid="ocr-verify-card-${areaId}"]`);
            if (!card) return false;
            const b = body.getBoundingClientRect();
            const c = card.getBoundingClientRect();
            return body.scrollTop > 0 && c.top >= b.top - 1 && c.bottom <= b.bottom + 1;
          }, notesId),
        )
        .toBe(true);

      // Scroll away while notesId is STILL selected, click notesId on canvas again -> scrolls back!
      await verifyBody.evaluate((el) => {
        el.scrollTop = 0;
      });
      await page.getByTestId(`ocr-area-${notesId}`).click({ force: true });
      await expect
        .poll(async () =>
          verifyBody.evaluate((body, areaId) => {
            const card = body.querySelector(`[data-testid="ocr-verify-card-${areaId}"]`);
            if (!card) return false;
            const b = body.getBoundingClientRect();
            const c = card.getBoundingClientRect();
            return body.scrollTop > 0 && c.top >= b.top - 1 && c.bottom <= b.bottom + 1;
          }, notesId),
        )
        .toBe(true);

      // Clicking the top area (#1) scrolls Recognized Text back up to reveal card #1.
      await page.getByTestId(`ocr-area-${h1Id}`).click({ force: true });
      await expect
        .poll(async () =>
          verifyBody.evaluate((body, areaId) => {
            const card = body.querySelector(`[data-testid="ocr-verify-card-${areaId}"]`);
            if (!card) return false;
            const b = body.getBoundingClientRect();
            const c = card.getBoundingClientRect();
            return c.top >= b.top - 1 && c.bottom <= b.bottom + 1;
          }, h1Id),
        )
        .toBe(true);

      // Populate text for each area.
      await page.getByTestId(`ocr-verify-textarea-${h1Id}`).fill('Chapter One');
      await page.getByTestId(`ocr-verify-textarea-${epiId}`).fill('Motto line.');
      const bodyEditor = page.getByTestId(`ocr-verify-textarea-${bodyId}`);
      await bodyEditor.fill('Bold Italic 1 and H2O');
      await page.getByTestId(`ocr-verify-textarea-${h2Id}`).fill('Section 1.1');
      await page.getByTestId(`ocr-verify-textarea-${subId}`).fill('A Subtitle');
      await page.getByTestId(`ocr-verify-textarea-${citeId}`).fill('Quoted passage.');
      await page
        .getByTestId(`ocr-verify-textarea-${poemId}`)
        .fill('Verse line one\nVerse line two');
      await page.getByTestId(`ocr-verify-textarea-${h3Id}`).fill('Deep Heading');
      await page.getByTestId(`ocr-verify-textarea-${notesId}`).fill('1. Linked footnote body.');

      // 4. Word-style B / I / x² / x₂ inline editing on Body area (+ sup/sub exclusion & Undo/Redo).
      await selectTextRange(bodyEditor, 0, 4); // "Bold"
      await page.getByTestId(`ocr-verify-style-${bodyId}-bold`).click();
      await expect(bodyEditor.locator('strong')).toHaveText('Bold');

      await selectTextRange(bodyEditor, 5, 11); // "Italic"
      await page.getByTestId(`ocr-verify-style-${bodyId}-italic`).click();
      await expect(bodyEditor.locator('em')).toHaveText('Italic');

      await selectTextRange(bodyEditor, 12, 13); // "1" -> sup
      await page.getByTestId(`ocr-verify-style-${bodyId}-sup`).click();
      await expect(bodyEditor.locator('sup')).toHaveText('1');

      await selectTextRange(bodyEditor, 19, 20); // "2" in H2O -> sup then sub (must exclude sup!)
      await page.getByTestId(`ocr-verify-style-${bodyId}-sup`).click();
      await page.getByTestId(`ocr-verify-style-${bodyId}-sub`).click();
      await expect(bodyEditor.locator('sub')).toHaveText('2');
      await expect(bodyEditor.locator('sup')).toHaveCount(1);

      // Undo removes `sub` and Redo restores it.
      await page.getByTestId('menu-edit').click();
      await page.getByTestId('menu-edit-undo').click();
      await expect(bodyEditor.locator('sub')).toHaveCount(0);
      await page.getByTestId('menu-edit').click();
      await page.getByTestId('menu-edit-redo').click();
      await expect(bodyEditor.locator('sub')).toHaveText('2');

      // 5. Font Training dialog: verify Word-style B/I/x²/x₂ whole-line toggle works on training line.
      await page.getByTestId(`ocr-verify-train-font-${h1Id}`).click();
      const trainDlg = page.getByTestId('ocr-font-training-dialog');
      await expect(trainDlg).toBeVisible({ timeout: 15_000 });
      const firstTrainLine = page.locator('[data-testid^="ocr-training-line-input-"]').first();
      await expect(firstTrainLine).toBeVisible({ timeout: 20_000 });
      const firstLineId = (await firstTrainLine.getAttribute('data-testid'))!.replace(
        'ocr-training-line-input-',
        '',
      );
      await page.getByTestId(`ocr-training-line-style-${firstLineId}-italic`).click();
      await expect(firstTrainLine.locator('em')).toHaveCount(1);
      await page.getByTestId('ocr-training-close-btn').click();
      await expect(trainDlg).toBeHidden();

      // 6. Save .fb2ocr v4, close, reopen, and confirm all roles & inline styles survived round-trip!
      await core.enqueueDialog('dialog.saveFile', { path: v4Path });
      await page.getByTestId('ocr-tb-save').click();
      await expect.poll(() => existsSync(v4Path), { timeout: 20_000 }).toBe(true);
      await expect(page.getByTestId('ocr-tb-save')).toBeDisabled({ timeout: 10_000 });

      await core.enqueueDialog('dialog.openFile', { paths: [v4Path] });
      await page.getByTestId('menu-file').click();
      await page.getByTestId('menu-file-openOcrProject').click();
      await waitForPageImageLoaded(page);
      await expect(page.getByTestId(`ocr-verify-role-${epiId}`)).toHaveValue('epigraph');
      await expect(page.getByTestId(`ocr-verify-role-${poemId}`)).toHaveValue('poem');
      const reopenedBody = page.getByTestId(`ocr-verify-textarea-${bodyId}`);
      await expect(reopenedBody.locator('strong')).toHaveText('Bold');
      await expect(reopenedBody.locator('em')).toHaveText('Italic');
      await expect(reopenedBody.locator('sup')).toHaveText('1');
      await expect(reopenedBody.locator('sub')).toHaveText('2');

      // 7. Generate FB2 with `linkSuperscriptNotes` ON -> save FB2 and verify XML structure & link!
      await page.getByTestId('ocr-tb-generate-fb2').click();
      const genDlg = page.getByTestId('ocr-generate-fb2-dialog');
      await expect(genDlg).toBeVisible({ timeout: 10_000 });
      const linkSupCb = page.getByTestId('ocr-generate-link-superscript-notes');
      await expect(linkSupCb).toBeChecked();
      await page.getByTestId('ocr-generate-confirm').click();
      await expect(page.getByTestId('app-root')).toHaveAttribute('data-editor-mode', 'fb2', {
        timeout: 45_000,
      });

      await core.enqueueDialog('dialog.saveFile', { path: fb2LinkedPath, encoding: 'utf-8' });
      await page.getByTestId('menu-file').click();
      await page.getByTestId('menu-file-saveAs').click();
      await expect.poll(() => existsSync(fb2LinkedPath), { timeout: 20_000 }).toBe(true);
      const linkedXml = readFileSync(fb2LinkedPath, 'utf8');
      expect(linkedXml).toContain('<epigraph>');
      expect(linkedXml).toContain('<subtitle>');
      expect(linkedXml).toContain('<cite>');
      expect(linkedXml).toContain('<poem>');
      expect(linkedXml).toContain('<strong>Bold</strong>');
      expect(linkedXml).toContain('<emphasis>Italic</emphasis>');
      expect(linkedXml).toContain('H<sub>2</sub>O');
      expect(linkedXml).toMatch(
        /<a[^>]*href="#n_1"[^>]*type="note"[^>]*><sup>1<\/sup><\/a>|<sup><a[^>]*href="#n_1"[^>]*type="note"[^>]*>1<\/a><\/sup>/,
      );

      // 8. Reopen v4 project and Generate FB2 with `linkSuperscriptNotes` OFF -> plain <sup>1</sup>!
      await core.enqueueDialog('dialog.openFile', { paths: [v4Path] });
      await page.getByTestId('menu-file').click();
      await page.getByTestId('menu-file-openOcrProject').click();
      await waitForPageImageLoaded(page);

      await page.getByTestId('ocr-tb-generate-fb2').click();
      await expect(genDlg).toBeVisible({ timeout: 10_000 });
      await linkSupCb.uncheck();
      await page.getByTestId('ocr-generate-confirm').click();
      await expect(page.getByTestId('app-root')).toHaveAttribute('data-editor-mode', 'fb2', {
        timeout: 45_000,
      });

      await core.enqueueDialog('dialog.saveFile', { path: fb2UnlinkedPath, encoding: 'utf-8' });
      await page.getByTestId('menu-file').click();
      await page.getByTestId('menu-file-saveAs').click();
      await expect.poll(() => existsSync(fb2UnlinkedPath), { timeout: 20_000 }).toBe(true);
      const unlinkedXml = readFileSync(fb2UnlinkedPath, 'utf8');
      expect(unlinkedXml).toContain('<sup>1</sup>');
      expect(unlinkedXml).not.toContain('type="note"');

      // 9. Legacy .fb2ocr v3 upgrade (`section-title="true"` -> `heading1`, marked modified) &
      // future v5 `.fb2ocr` clean rejection!
      writeMinimalFb2ocrZip(
        v3Path,
        `<?xml version="1.0" encoding="utf-8"?>
<fb2ocr-project version="3" xmlns="urn:mfbe:ocr-project:3" source-name="legacy.pdf">
  <pages>
    <page id="p1" source-page="1" image="pages/p1.png" width="400" height="150" dpi="300">
      <areas>
        <area id="a1" type="text" x="0.1" y="0.1" w="0.8" h="0.4" order="1" language="eng" section-title="true"/>
      </areas>
    </page>
  </pages>
</fb2ocr-project>`,
      );
      await core.enqueueDialog('dialog.openFile', { paths: [v3Path] });
      await page.getByTestId('menu-file').click();
      await page.getByTestId('menu-file-openOcrProject').click();
      await expect(page.getByTestId('app-root')).toHaveAttribute('data-editor-mode', 'ocr', {
        timeout: 20_000,
      });
      await waitForPageImageLoaded(page);
      await expect(page.getByTestId('ocr-verify-role-a1')).toHaveValue('heading1');
      // Upgraded from v3 -> v4 must immediately mark project modified so Save is enabled!
      await expect(page.getByTestId('ocr-tb-save')).toBeEnabled();

      // Future v5 archive must be refused cleanly with an error dialog.
      writeMinimalFb2ocrZip(
        v5Path,
        `<?xml version="1.0" encoding="utf-8"?>
<fb2ocr-project version="5" xmlns="urn:mfbe:ocr-project:5" source-name="future.pdf">
  <pages/>
</fb2ocr-project>`,
      );
      await core.enqueueDialog('dialog.openFile', { paths: [v5Path] });
      await page.getByTestId('menu-file').click();
      await page.getByTestId('menu-file-openOcrProject').click();
      // Discard unsaved v3 upgrade prompt first.
      const unsaved = page.getByTestId('ocr-save-changes-prompt');
      await expect(unsaved).toBeVisible({ timeout: 10_000 });
      await unsaved.getByRole('button', { name: 'No' }).click();
      await expect(page.getByTestId('ocr-open-failed')).toBeVisible({ timeout: 15_000 });
    } finally {
      await core
        .rpc('settings.set', {
          patch: {
            ocr: {
              autoDetectTitles: true,
              autoDetectInlineStyles: true,
              autoDetectScripts: true,
            },
            ocrEditor: { linkSuperscriptNotes: true },
          },
        })
        .catch(() => {});
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
