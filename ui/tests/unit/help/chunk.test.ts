// @vitest-environment node
/**
 * Feature 028 (US2, T024; FR-009, FR-012, Plan D1): verifies that `help-viewer`, `help-search`,
 * and `help-data-{en,ru,uk}` emit as independent lazy chunks not statically imported by `index-*.js`
 * and completely decoupled from `ai-assistant-*.js` (so Help works offline with AI Disabled without
 * loading AI code).
 */

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { build } from 'vite';

import config, {
  isHelpDataModule,
  isHelpSearchModule,
  isHelpViewerModule,
} from '../../../vite.config';

const UI_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

describe('Help lazy chunk boundaries (help-viewer, help-search, help-data-*)', () => {
  let outDir = '';

  beforeAll(async () => {
    outDir = mkdtempSync(path.join(os.tmpdir(), 'mfbe-help-chunk-'));
    await build({
      ...config,
      root: UI_ROOT,
      logLevel: 'silent',
      build: {
        ...config.build,
        outDir,
        sourcemap: false,
      },
    });
  }, 120_000);

  afterAll(() => {
    if (outDir && existsSync(outDir)) rmSync(outDir, { recursive: true, force: true });
  });

  it('matches viewer, search, and per-language virtual data module predicates cleanly', () => {
    expect(isHelpViewerModule(path.join(UI_ROOT, 'src/features/help/viewer/HelpDialog.tsx'))).toBe(
      true,
    );
    expect(isHelpViewerModule(path.join(UI_ROOT, 'src/features/help/index.ts'))).toBe(false);
    expect(isHelpSearchModule(path.join(UI_ROOT, 'src/features/help/search.ts'))).toBe(true);
    expect(isHelpDataModule('en')('\0virtual:mfbe-help/index/en')).toBe(true);
    expect(isHelpDataModule('en')('\0virtual:mfbe-help/topics/en')).toBe(true);
    expect(isHelpDataModule('ru')('\0virtual:mfbe-help/topics/en')).toBe(false);
  });

  it('emits help-viewer and help-data-{en,ru,uk} as lazy chunks isolated from index-*.js and ai-assistant-*.js', () => {
    const assetsDir = path.join(outDir, 'assets');
    const jsFiles = readdirSync(assetsDir).filter((f) => f.endsWith('.js'));

    const indexFile = jsFiles.find((f) => /^index-[\w-]+\.js$/.test(f));
    const viewerFile = jsFiles.find((f) => /^help-viewer-[\w-]+\.js$/.test(f));
    const dataEn = jsFiles.find((f) => /^help-data-en-[\w-]+\.js$/.test(f));
    const dataRu = jsFiles.find((f) => /^help-data-ru-[\w-]+\.js$/.test(f));
    const dataUk = jsFiles.find((f) => /^help-data-uk-[\w-]+\.js$/.test(f));

    expect(indexFile).toBeDefined();
    expect(viewerFile).toBeDefined();
    expect(dataEn).toBeDefined();
    expect(dataRu).toBeDefined();
    expect(dataUk).toBeDefined();

    const indexSrc = readFileSync(path.join(assetsDir, indexFile!), 'utf8');
    const viewerSrc = readFileSync(path.join(assetsDir, viewerFile!), 'utf8');
    const html = readFileSync(path.join(outDir, 'index.html'), 'utf8');

    // Main bundle does not statically import Help viewer or Help topic corpora.
    expect(indexSrc).not.toMatch(/from\s*["'`]\.\/help-viewer-/);
    expect(indexSrc).not.toMatch(/from\s*["'`]\.\/help-data-/);
    expect(html).not.toContain('help-viewer-');
    expect(html).not.toContain('help-data-');

    // Help viewer never pulls in `ai-assistant` (works offline even when AI is Disabled).
    expect(viewerSrc).not.toContain('ai-assistant-');
  });
});
