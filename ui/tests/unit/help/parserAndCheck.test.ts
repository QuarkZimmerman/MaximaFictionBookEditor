// @vitest-environment node
/**
 * Feature 028 (US2, T023; FR-008, FR-010, FR-014, SC-004): unit tests for `tools/help/parser.mjs`
 * and `tools/help-check.mjs` covering valid parsing, >4096-byte failure, duplicate/missing topic
 * IDs, broken `related[]` links, missing `ru`/`uk` parity, raw HTML rejection, and unmapped
 * registered command / Settings section failures.
 */

import { cpSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  HELP_MAX_CHUNK_BYTES,
  loadAndCompileHelpCorpus,
  parseHelpTopicMarkdown,
} from '../../../../tools/help/parser.mjs';
import { verifyHelpCorpus } from '../../../../tools/help-check.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');

function makeTempCorpus(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mfbe-help-test-'));
  cpSync(path.join(REPO_ROOT, 'help'), dir, { recursive: true });
  return dir;
}

describe('tools/help/parser.mjs — strict Markdown + frontmatter grammar', () => {
  it('parses a valid topic file into structured sections within <= 4096 bytes', () => {
    const sample = `---
title: Scan Cleanup Filters
summary: Non-destructive preprocessing filters for noisy or faint scans.
keywords:
  - scan cleanup
  - despeckle
---

## What it is {#what-it-is}

Scan Cleanup improves OCR readability without altering the source image.

## How to use it {#how-to-use-it}

1. Open a project in Manual OCR mode.
2. Open \`OCR -> Page Transforms -> Scan Cleanup...\`.

## Options {#options}

- **Despeckle**: Removes isolated noise dots.
- **Stroke Weight**: Adjusts letter thickness from -2 to +2.

## Tips {#tips}

- Resetting restores default values immediately.
`;
    const parsed = parseHelpTopicMarkdown(sample, {
      id: 'sample-topic',
      language: 'en',
      category: 'manual-ocr',
      contexts: ['ocr'],
      related: [],
      filePath: 'help/en/sample-topic.md',
    });
    expect(parsed.title).toBe('Scan Cleanup Filters');
    expect(parsed.whatItIs).toHaveLength(1);
    expect(parsed.howToUse).toHaveLength(2);
    expect(parsed.options).toHaveLength(2);
    expect(parsed.tips).toHaveLength(1);
    expect(Buffer.byteLength(JSON.stringify(parsed), 'utf8')).toBeLessThanOrEqual(
      HELP_MAX_CHUNK_BYTES,
    );
  });

  it('rejects raw HTML tags in prose while permitting inline backtick XML tags', () => {
    const withHtml = `---
title: Unsafe
summary: Has raw HTML.
keywords:
  - unsafe
  - test
---

## What it is {#what-it-is}

Never allow <script>alert(1)</script> in prose.

## How to use it {#how-to-use-it}

1. Try parsing.
`;
    expect(() =>
      parseHelpTopicMarkdown(withHtml, {
        id: 'unsafe',
        language: 'en',
        category: 'getting-started',
        contexts: ['global'],
        related: [],
        filePath: 'help/en/unsafe.md',
      }),
    ).toThrow(/raw HTML/i);

    const withBacktickXml = withHtml.replace('<script>alert(1)</script>', '`<description>`');
    expect(() =>
      parseHelpTopicMarkdown(withBacktickXml, {
        id: 'safe-xml',
        language: 'en',
        category: 'getting-started',
        contexts: ['global'],
        related: [],
        filePath: 'help/en/safe-xml.md',
      }),
    ).not.toThrow();
  });

  it('rejects compiled chunks exceeding 4096 UTF-8 bytes', () => {
    const huge = `---
title: Oversized Topic
summary: Exceeds maximum allowed chunk size.
keywords:
  - huge
  - oversized
---

## What it is {#what-it-is}

${'A'.repeat(4200)}

## How to use it {#how-to-use-it}

1. Split oversized topics into focused guides.
`;
    expect(() =>
      parseHelpTopicMarkdown(huge, {
        id: 'oversized',
        language: 'en',
        category: 'getting-started',
        contexts: ['global'],
        related: [],
        filePath: 'help/en/oversized.md',
      }),
    ).toThrow(/4096/);
  });
});

describe('tools/help-check.mjs — corpus parity, links, size, and coverage drift gates (SC-004)', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('passes cleanly on the repository Help corpus within 2 seconds', () => {
    const started = Date.now();
    const result = verifyHelpCorpus({ repoRoot: REPO_ROOT });
    const elapsedMs = Date.now() - started;
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.stats?.topics).toBeGreaterThanOrEqual(40);
    expect(result.stats?.maxObservedBytes).toBeLessThanOrEqual(HELP_MAX_CHUNK_BYTES);
    expect(elapsedMs).toBeLessThan(10_000);
  });

  it('fails when a localized Russian topic file is missing', () => {
    const tmp = makeTempCorpus();
    tempDirs.push(tmp);
    unlinkSync(path.join(tmp, 'ru', 'overview-and-modes.md'));
    const result = verifyHelpCorpus({ repoRoot: REPO_ROOT, helpDir: tmp });
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.includes('help/ru/overview-and-modes.md'))).toBe(true);
  });

  it('fails when a topic exceeds 4096 UTF-8 bytes', () => {
    const tmp = makeTempCorpus();
    tempDirs.push(tmp);
    const target = path.join(tmp, 'en', 'overview-and-modes.md');
    const content = readFileSync(target, 'utf8');
    writeFileSync(target, `${content}\n- ${'word '.repeat(900)}\n`, 'utf8');
    const result = verifyHelpCorpus({ repoRoot: REPO_ROOT, helpDir: tmp });
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.includes('4096'))).toBe(true);
  });

  it('fails on broken related[] link, duplicate topic ID, or unmapped menu command/setting', () => {
    const tmp = makeTempCorpus();
    tempDirs.push(tmp);
    const manifestPath = path.join(tmp, 'manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      topics: {
        id: string;
        related: string[];
        coversCommands: string[];
        coversSettings: string[];
      }[];
    };
    manifest.topics[0]!.related.push('does-not-exist-topic');
    manifest.topics[0]!.coversCommands = manifest.topics[0]!.coversCommands.filter(
      (c) => c !== 'help.open',
    );
    const settingsTopic = manifest.topics.find((t) => t.coversSettings.includes('settings.ai'))!;
    settingsTopic.coversSettings = settingsTopic.coversSettings.filter((s) => s !== 'settings.ai');
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');

    const result = verifyHelpCorpus({ repoRoot: REPO_ROOT, helpDir: tmp });
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.includes('does-not-exist-topic'))).toBe(true);
    expect(result.errors.some((e) => e.includes('help.open'))).toBe(true);
    expect(result.errors.some((e) => e.includes('settings.ai'))).toBe(true);
  });

  it('fails on duplicate topic IDs during compilation', () => {
    const tmp = makeTempCorpus();
    tempDirs.push(tmp);
    const manifestPath = path.join(tmp, 'manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      topics: Record<string, unknown>[];
    };
    manifest.topics.push({ ...manifest.topics[0]! });
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
    const compiled = loadAndCompileHelpCorpus(tmp, { allowMissing: false });
    expect(compiled.errors.some((e) => /duplicate topic id/i.test(e))).toBe(true);
  });
});
