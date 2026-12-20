// @vitest-environment node
/**
 * Feature 025 (T021, D4): Interactive Manual OCR Editor mode lives in the lazy `ocr-editor` chunk
 * (`src/features/ocr/workspace/` and `src/views/ocr/`), loaded on demand only when entering Manual
 * OCR mode. Verifies both the folder predicate in `vite.config.ts` and the real production build:
 * - `ocr-editor-*.js` is emitted once and NEVER statically imported by `index-*.js`,
 *   `pdf-import-*.js`, or `ai-assistant-*.js`
 * - `index.html` never links or preloads `ocr-editor-*.js`
 * - `ocr-editor-*.js` never statically cross-imports `ai-assistant-*` or format chunks
 * - `OcrModeChoiceDialog.tsx` stays inside `pdf-import-*`, and static OCR seams stay in `index-*`.
 * The build goes to a temporary folder; `dist/` is untouched.
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { build } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { isOcrEditorModule, isPdfImportModule } from '../../../vite.config';

const UI_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const OCR_FEATURE = path.join(UI_ROOT, 'src', 'features', 'ocr');
const OCR_VIEWS = path.join(UI_ROOT, 'src', 'views', 'ocr');
const PDF_IMPORT = path.join(UI_ROOT, 'src', 'features', 'pdf', 'import');

describe('the ocr-editor chunk rule (feature 025, D4)', () => {
  it('captures features/ocr/workspace and views/ocr, keeping static seams in index and choice dialog in pdf-import', () => {
    for (const file of [
      path.join(OCR_FEATURE, 'workspace', 'ocrWorkspaceCommands.ts'),
      path.join(OCR_FEATURE, 'workspace', 'ocrAccuracyHelpers.ts'),
      path.join(OCR_FEATURE, 'workspace', 'ocrAreaGeometry.ts'),
      path.join(OCR_FEATURE, 'workspace', 'ocrUndoAdapter.ts'),
      path.join(OCR_VIEWS, 'OcrAccuracyDialog.tsx'),
      path.join(OCR_VIEWS, 'OcrPagesSidebar.tsx'),
      path.join(OCR_VIEWS, 'OcrPageView.tsx'),
      path.join(OCR_VIEWS, 'OcrToolbar.tsx'),
      `${path.join(OCR_VIEWS, 'ocrWorkspace.css')}?used`,
    ]) {
      expect(isOcrEditorModule(file), file).toBe(true);
    }

    // Windows separator compatibility
    expect(isOcrEditorModule(path.join(OCR_VIEWS, 'OcrPageView.tsx').replace(/\//g, '\\'))).toBe(
      true,
    );

    // Static OCR seams stay in main bundle
    for (const staticFile of [
      path.join(OCR_FEATURE, 'index.ts'),
      path.join(OCR_FEATURE, 'ocrModePolicy.ts'),
      path.join(OCR_FEATURE, 'ocrSessionModel.ts'),
      path.join(OCR_FEATURE, 'ocrPreviewUrls.ts'),
      path.join(UI_ROOT, 'src', 'views', 'description', 'OcrCoverPreview.tsx'),
      path.join(UI_ROOT, 'src', 'model', 'store.ts'),
    ]) {
      expect(isOcrEditorModule(staticFile), staticFile).toBe(false);
    }

    // OcrModeChoiceDialog belongs to pdf-import, not ocr-editor
    const choiceDialog = path.join(PDF_IMPORT, 'OcrModeChoiceDialog.tsx');
    expect(isPdfImportModule(choiceDialog)).toBe(true);
    expect(isOcrEditorModule(choiceDialog)).toBe(false);
  });
});

describe('the ocr-editor production build', () => {
  let outDir: string;

  beforeAll(async () => {
    outDir = mkdtempSync(path.join(tmpdir(), 'mfbe-ui-ocr-chunk-'));
    await build({
      root: UI_ROOT,
      configFile: path.join(UI_ROOT, 'vite.config.ts'),
      logLevel: 'silent',
      build: { outDir, emptyOutDir: true, sourcemap: false, write: true },
    });
  }, 120_000);

  afterAll(() => {
    if (outDir && existsSync(outDir)) rmSync(outDir, { recursive: true, force: true });
  });

  it('emits one lazy ocr-editor chunk never statically imported by index, pdf-import, or ai-assistant', () => {
    const scripts = readdirSync(path.join(outDir, 'assets')).filter((name) => name.endsWith('.js'));
    const index = scripts.filter((name) => /^index-[\w-]+\.js$/.test(name));
    const ocrChunk = scripts.filter((name) => /^ocr-editor-[\w-]+\.js$/.test(name));
    const pdfImportChunk = scripts.filter((name) => /^pdf-import-[\w-]+\.js$/.test(name));
    const aiChunk = scripts.filter((name) => /^ai-assistant-[\w-]+\.js$/.test(name));

    expect(index).toHaveLength(1);
    expect(ocrChunk).toHaveLength(1);
    expect(pdfImportChunk).toHaveLength(1);
    expect(aiChunk).toHaveLength(1);

    const indexSource = readFileSync(path.join(outDir, 'assets', index[0]!), 'utf8');
    const ocrSource = readFileSync(path.join(outDir, 'assets', ocrChunk[0]!), 'utf8');
    const pdfImportSource = readFileSync(path.join(outDir, 'assets', pdfImportChunk[0]!), 'utf8');
    const aiSource = readFileSync(path.join(outDir, 'assets', aiChunk[0]!), 'utf8');
    const html = readFileSync(path.join(outDir, 'index.html'), 'utf8');

    // Main bundle reaches ocr-editor strictly via dynamic import()
    const dynamicImports = indexSource.match(/import\((["'`])\.\/ocr-editor-[\w-]+\.js\1\)/g) ?? [];
    expect(dynamicImports.length).toBeGreaterThanOrEqual(1);
    expect(indexSource).not.toMatch(/from\s*["'`]\.\/ocr-editor-/);
    expect(indexSource).not.toMatch(/import\s*["'`]\.\/ocr-editor-/);
    expect(html).not.toContain('ocr-editor-');

    // Neither pdf-import nor ai-assistant statically imports ocr-editor
    expect(pdfImportSource).not.toMatch(/ocr-editor-/);
    expect(aiSource).not.toMatch(/ocr-editor-/);

    // ocr-editor never cross-imports ai-assistant or unrelated format chunks
    for (const forbidden of [
      'ai-assistant-',
      'pdf-export-',
      'pdf-import-',
      'epub-import-',
      'epub-export-',
      'mobi-import-',
      'mobi-export-',
      'docx-import-',
      'docx-export-',
      'txt-import-',
      'txt-export-',
      'batch-converter-',
    ]) {
      expect(ocrSource, forbidden).not.toContain(forbidden);
    }

    // OCR workspace UI lives in the lazy chunk, not in index-*.js
    expect(ocrSource).toContain('ocr-pages-sidebar');
    expect(ocrSource).toContain('ocr-page-canvas');
    expect(ocrSource).toContain('ocr-toolbar');
    expect(ocrSource).toContain('ocr-accuracy-dialog');
    expect(indexSource).not.toContain('ocr-pages-sidebar');
    expect(indexSource).not.toContain('ocr-page-canvas');
    expect(indexSource).not.toContain('ocr-toolbar');
    expect(indexSource).not.toContain('ocr-accuracy-dialog');

    // OcrModeChoiceDialog lives in pdf-import, not in index-*.js or ocr-editor-*.js
    expect(pdfImportSource).toContain('ocr-mode-choice-dialog');
    expect(indexSource).not.toContain('ocr-mode-choice-dialog');
    expect(ocrSource).not.toContain('ocr-mode-choice-dialog');
  }, 30_000);
});
