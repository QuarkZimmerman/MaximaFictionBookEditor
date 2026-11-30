/**
 * Unit tests for Batch Converter custom output filename template formatting, transliteration,
 * invalid-character prevention, config state, deferred scheduler claiming, and dialog controls.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createInstance } from 'i18next';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';

import type { CommandContext } from '@/app/commands';
import { BatchConverterDialog } from '@/features/batch/BatchConverterDialog';
import type { BatchAdapterFn } from '@/features/batch/adapters/adapterTypes';
import {
  DEFAULT_BATCH_NAMING_PATTERN,
  extractBatchFilenameMetadata,
  extractLeadingBookSubtitle,
  formatBatchFilenameStem,
  hasForbiddenPatternChars,
  sanitizeBatchFilenameStem,
  stripForbiddenPatternChars,
  transliterateBatchFilenameText,
} from '@/features/batch/engine/batchFilenameTemplate';
import {
  createInitialBatchConfig,
  normalizeBatchConfig,
  reduceBatchConfig,
  validateBatchConfig,
} from '@/features/batch/engine/configState';
import { resolveBatchTargetPath } from '@/features/batch/engine/paths';
import { formatBatchReportText } from '@/features/batch/engine/reportFormat';
import { startBatchRun } from '@/features/batch/engine/scheduler';
import type { BatchDiscoveredItem, BatchJobConfig } from '@/features/batch/engine/types';
import { clearBatchSessionMemory } from '@/features/batch/sessionState';
import { changeLanguage, initI18n } from '@/i18n';
import type { BodyNode, Description } from '@/model/document';
import type { BatchPersistedSettings } from '@/rpc/types';

import { fakeRpc, makeContext } from '../features/testUtils';

beforeAll(async () => {
  await initI18n({ language: 'en' });
  await changeLanguage('en');
});

afterEach(() => {
  cleanup();
  clearBatchSessionMemory();
});

function makeDescription(overrides: Partial<Description> = {}): Description {
  return {
    titleInfo: {
      genres: [{ code: 'adv_history' }],
      authors: [{ firstName: 'Александр', lastName: 'Дюма', homePages: [], emails: [] }],
      bookTitle: 'Три мушкетера',
      coverpage: [],
      lang: 'ru',
      translators: [],
      sequences: [{ name: 'Три мушкетера', number: 1, children: [] }],
    },
    documentInfo: {
      authors: [],
      date: { text: '2026' },
      srcUrls: [],
      id: 'id-1',
      version: '1.0',
      publishers: [],
    },
    customInfo: [],
    outputs: [],
    ...overrides,
  };
}

function makeBodyWithLeadingSubtitle(subtitleText: string, precedeWithP = false): BodyNode[] {
  return [
    {
      type: 'body',
      attrs: { nodeId: 'b1' },
      content: [
        {
          type: 'section',
          attrs: { nodeId: 's1' },
          content: [
            {
              type: 'title',
              attrs: { nodeId: 't1' },
              content: [
                {
                  type: 'p',
                  attrs: { nodeId: 'tp1' },
                  content: [{ type: 'text', text: 'Book Title' }],
                },
              ],
            },
            ...(precedeWithP
              ? [
                  {
                    type: 'p' as const,
                    attrs: { nodeId: 'p0' },
                    content: [{ type: 'text' as const, text: 'Opening prose' }],
                  },
                ]
              : []),
            {
              type: 'subtitle',
              attrs: { nodeId: 'sub1' },
              content: [{ type: 'text', text: subtitleText }],
            },
            {
              type: 'p',
              attrs: { nodeId: 'p1' },
              content: [{ type: 'text', text: 'Chapter body' }],
            },
          ],
        },
      ],
    },
  ];
}

describe('batchFilenameTemplate pure engine', () => {
  it('substitutes all 6 placeholders (%t%, %a%, %s%, %sn%, %l%, %st%) case-insensitively', () => {
    const desc = makeDescription({
      customInfo: [{ infoType: 'subtitle', text: 'Исторический роман' }],
    });
    const meta = extractBatchFilenameMetadata(desc);
    expect(
      formatBatchFilenameStem('%t% by %a% - %s% (%sn%) - %st% [%l%]', meta, 'fallback', 'none'),
    ).toBe('Три мушкетера by Александр Дюма - Три мушкетера (1) - Исторический роман [ru]');

    expect(
      formatBatchFilenameStem(
        '%T% by %A% - %S% (%SN%) - %ST% [%L%]',
        meta,
        'fallback',
        'transliterate',
      ),
    ).toBe('Tri mushketera by Aleksandr Dyuma - Tri mushketera (1) - Istoricheskiy roman [ru]');
  });

  it('handles multiple authors, nickname fallback, publishInfo sequence fallback, and body subtitle extraction', () => {
    const desc = makeDescription({
      titleInfo: {
        genres: [{ code: 'sf' }],
        authors: [
          { firstName: 'Arkady', lastName: 'Strugatsky', homePages: [], emails: [] },
          { nickname: 'B. Strugatsky', homePages: [], emails: [] },
        ],
        bookTitle: 'Roadside Picnic',
        coverpage: [],
        lang: 'en',
        translators: [],
        sequences: [],
      },
      publishInfo: {
        sequences: [{ name: 'Noon Universe', number: 3, children: [] }],
      },
    });
    const leadingSub = extractLeadingBookSubtitle(makeBodyWithLeadingSubtitle('A Sci-Fi Classic'));
    expect(leadingSub).toBe('A Sci-Fi Classic');
    expect(extractLeadingBookSubtitle(makeBodyWithLeadingSubtitle('* * *'))).toBe('');
    expect(extractLeadingBookSubtitle(makeBodyWithLeadingSubtitle('Chapter Sub', true))).toBe('');

    const meta = extractBatchFilenameMetadata(desc, leadingSub);
    expect(formatBatchFilenameStem('%a% - %t% (%s% %sn%) - %st%', meta, 'src', 'none')).toBe(
      'Arkady Strugatsky, B. Strugatsky - Roadside Picnic (Noon Universe 3) - A Sci-Fi Classic',
    );
  });

  it('cleans up missing tokens, empty brackets, and dangling separators without touching literal brackets', () => {
    const noSeries = extractBatchFilenameMetadata(
      makeDescription({
        titleInfo: {
          genres: [],
          authors: [{ firstName: 'Jane', lastName: 'Austen', homePages: [], emails: [] }],
          bookTitle: 'Pride and Prejudice',
          coverpage: [],
          lang: 'en',
          translators: [],
          sequences: [],
        },
      }),
    );

    expect(formatBatchFilenameStem('%t% by %a% - %s% (%sn%)', noSeries, 'fallback', 'none')).toBe(
      'Pride and Prejudice by Jane Austen',
    );
    expect(formatBatchFilenameStem('%a% - %s% - %t%', noSeries, 'fallback', 'none')).toBe(
      'Jane Austen - Pride and Prejudice',
    );
    expect(formatBatchFilenameStem('%t% (2024) - %s%', noSeries, 'fallback', 'none')).toBe(
      'Pride and Prejudice (2024)',
    );

    const seriesNoNumber = extractBatchFilenameMetadata(
      makeDescription({
        titleInfo: {
          genres: [],
          authors: [{ firstName: 'Frank', lastName: 'Herbert', homePages: [], emails: [] }],
          bookTitle: 'Dune',
          coverpage: [],
          lang: 'en',
          translators: [],
          sequences: [{ name: 'Dune Chronicles', children: [] }],
        },
      }),
    );
    expect(formatBatchFilenameStem('%t% (%s%, %sn%)', seriesNoNumber, 'fallback', 'none')).toBe(
      'Dune (Dune Chronicles)',
    );

    const allEmpty = extractBatchFilenameMetadata(
      makeDescription({
        titleInfo: {
          genres: [],
          authors: [],
          bookTitle: '',
          coverpage: [],
          lang: '',
          translators: [],
          sequences: [],
        },
      }),
    );
    expect(formatBatchFilenameStem('%a% - %t%', allEmpty, 'исходник', 'none')).toBe('исходник');
    expect(formatBatchFilenameStem('%a% - %t%', allEmpty, 'исходник', 'transliterate')).toBe(
      'iskhodnik',
    );
    expect(formatBatchFilenameStem('%a% - %t%', allEmpty, '???', 'none')).toBe('book');
  });

  it('transliterates Cyrillic (Russian & Ukrainian), Greek, and Latin diacritics while keeping ASCII Latin untouched', () => {
    expect(transliterateBatchFilenameText('Already Latin Title (1)', 'en')).toBe(
      'Already Latin Title (1)',
    );
    expect(transliterateBatchFilenameText('Три мушкетера — ШАХ и Школа', 'ru')).toBe(
      'Tri mushketera - SHAKH i Shkola',
    );
    expect(transliterateBatchFilenameText('Київ та Їжак — Галичина', 'uk')).toBe(
      'Kyiv ta Yizhak - Halychyna',
    );
    expect(transliterateBatchFilenameText('Weißer Łódź café über Øresund', 'de')).toBe(
      'Weisser Lodz cafe uber Oresund',
    );
    expect(transliterateBatchFilenameText('Αθήνα', 'el')).toBe('Athina');
  });

  it('sanitizes forbidden OS chars, newlines, control chars, trailing dots, Windows device names, and length caps', () => {
    expect(sanitizeBatchFilenameStem('Title: Part 1 / 2?\r\n<*>"|\\')).toBe('Title Part 1 2');
    expect(sanitizeBatchFilenameStem('...spaced name... ')).toBe('spaced name');
    expect(sanitizeBatchFilenameStem('CON')).toBe('CON_');
    expect(sanitizeBatchFilenameStem('lpt1.backup')).toBe('lpt1_.backup');
    expect(sanitizeBatchFilenameStem('..')).toBe('');

    const longTitle = 'А'.repeat(150);
    const cut = sanitizeBatchFilenameStem(longTitle);
    expect(new TextEncoder().encode(cut).length).toBeLessThanOrEqual(200);
    expect(Array.from(cut).length).toBeLessThanOrEqual(120);
  });

  it('strips and detects every forbidden template character including path separators and newlines', () => {
    const raw = '%t%\\/:*?"<>|\r\n\t\u0000\u001F\u007F\u2028\u2029 - %a%';
    expect(hasForbiddenPatternChars(raw)).toBe(true);
    expect(stripForbiddenPatternChars(raw)).toBe('%t% - %a%');
    expect(hasForbiddenPatternChars('%t% by %a% - %s% (%sn%) [%l%]')).toBe(false);
  });
});

describe('Batch naming configState, paths, and reportFormat', () => {
  it('locks transliteration to auto in source mode, enables none/transliterate in custom mode, and blocks invalid patterns', () => {
    const initial = createInitialBatchConfig(4, null);
    expect(initial.namingMode).toBe('source');
    expect(initial.namingPattern).toBe(DEFAULT_BATCH_NAMING_PATTERN);
    expect(initial.namingTransliteration).toBe('auto');

    // Trying to change transliteration while in source mode keeps it locked to auto.
    const locked = reduceBatchConfig(
      initial,
      { type: 'setNamingTransliteration', mode: 'transliterate' },
      4,
      null,
    );
    expect(locked.namingTransliteration).toBe('auto');

    // Switching to custom defaults transliteration to none, then allows transliterate.
    const custom = reduceBatchConfig(initial, { type: 'setNamingMode', mode: 'custom' }, 4, null);
    expect(custom.namingMode).toBe('custom');
    expect(custom.namingTransliteration).toBe('none');

    const translit = reduceBatchConfig(
      custom,
      { type: 'setNamingTransliteration', mode: 'transliterate' },
      4,
      null,
    );
    expect(translit.namingTransliteration).toBe('transliterate');

    // Pattern edits automatically strip disallowed filename characters.
    const patternEdited = reduceBatchConfig(
      translit,
      { type: 'setNamingPattern', pattern: '%t%/:*?"<>|\n - %a%' },
      4,
      null,
    );
    expect(patternEdited.namingPattern).toBe('%t% - %a%');

    // Switching back to source locks transliteration to auto again.
    const backToSource = reduceBatchConfig(
      patternEdited,
      { type: 'setNamingMode', mode: 'source' },
      4,
      null,
    );
    expect(backToSource.namingTransliteration).toBe('auto');

    // Validation catches empty / dots-only / programmatically injected forbidden-char patterns.
    const baseValid: BatchJobConfig = {
      ...custom,
      sourceDir: '/books/src',
      destinationDir: '/books/out',
      inPlace: false,
    };
    expect(validateBatchConfig(baseValid)).toBeNull();
    expect(validateBatchConfig({ ...baseValid, namingPattern: '   ' })).toBe(
      'batch.validation.missingNamingPattern',
    );
    expect(validateBatchConfig({ ...baseValid, namingPattern: '..' })).toBe(
      'batch.validation.missingNamingPattern',
    );
    expect(validateBatchConfig({ ...baseValid, namingPattern: '%t%/%a%' })).toBe(
      'batch.validation.invalidNamingPattern',
    );

    // Normalizing invalid persisted values sanitizes cleanly.
    const normalized = normalizeBatchConfig(
      { ...baseValid, namingMode: 'custom', namingPattern: 'a:b*c', namingTransliteration: 'auto' },
      4,
    );
    expect(normalized.namingPattern).toBe('abc');
    expect(normalized.namingTransliteration).toBe('none');
  });

  it('applies stemOverride in resolveBatchTargetPath while keeping folder structure and extension', () => {
    const cfg = createInitialBatchConfig(4, null);
    const item: BatchDiscoveredItem = {
      itemId: 'item-1',
      sourcePath: '/src/sub/archive.zip',
      relativeDir: 'sub',
      displayPath: 'sub/archive.zip::inner.fb2',
      format: 'fb2',
      archiveEntry: 'inner.fb2',
      archiveMultiBook: true,
      archiveStem: 'archive',
      sizeBytes: 123,
    };
    const resolved = resolveBatchTargetPath(
      item,
      { ...cfg, inPlace: false, destinationDir: '/out', keepTree: true, exportFormat: 'epub' },
      null,
      'Custom Title by Author',
    );
    expect(resolved.targetPath).toBe('/out/sub/archive/Custom Title by Author.epub');
    expect(resolved.outputStem).toBe('Custom Title by Author');
  });

  it('includes custom naming pattern and transliteration in saved batch report text', async () => {
    const inst = await initI18n({ instance: createInstance(), react: false, language: 'en' });
    const cfg = reduceBatchConfig(
      reduceBatchConfig(
        reduceBatchConfig(
          createInitialBatchConfig(4, null),
          { type: 'setNamingMode', mode: 'custom' },
          4,
          null,
        ),
        { type: 'setNamingPattern', pattern: '%t% by %a%' },
        4,
        null,
      ),
      { type: 'setNamingTransliteration', mode: 'transliterate' },
      4,
      null,
    );
    const text = formatBatchReportText(
      {
        startedAtIso: '2026-11-30T01:00:00.000Z',
        finishedAtIso: '2026-11-30T01:00:05.000Z',
        durationMs: 5000,
        cancelled: false,
        config: { ...cfg, sourceDir: '/src', destinationDir: '/out', inPlace: false },
        counts: { total: 1, converted: 1, fixed: 0, skipped: 0, failed: 0, cancelled: 0 },
        fixed: [],
        failed: [],
        skipped: [],
        warnings: [],
      },
      1,
      inst.t.bind(inst),
    );
    expect(text).toContain('File naming:');
    expect(text).toContain('Custom pattern "%t% by %a%" (Transliterate)');
  });
});

describe('Batch scheduler deferred custom target claiming', () => {
  it('claims custom formatted & transliterated target paths after reading metadata and skips duplicate names', async () => {
    const i18n = await initI18n({ instance: createInstance(), react: false, language: 'en' });
    const claimedPaths: string[] = [];
    const seenTargets = new Set<string>();
    const released: Array<{ claimId: string; succeeded: boolean }> = [];
    let nextClaim = 1;

    const items: BatchDiscoveredItem[] = [
      {
        itemId: 'i1',
        sourcePath: '/src/001.fb2',
        relativeDir: '',
        displayPath: '001.fb2',
        format: 'fb2',
        archiveMultiBook: false,
        sizeBytes: 100,
      },
      {
        itemId: 'i2',
        sourcePath: '/src/002.fb2',
        relativeDir: '',
        displayPath: '002.fb2',
        format: 'fb2',
        archiveMultiBook: false,
        sizeBytes: 100,
      },
    ];

    const rpc = {
      async call(method: string, params?: Record<string, unknown>): Promise<unknown> {
        switch (method) {
          case 'batch.scan':
            return { runId: 'r1', sourceDir: '/src', items, scanErrors: [] };
          case 'batch.claimTarget': {
            const targetPath = String(params?.targetPath ?? '');
            claimedPaths.push(targetPath);
            if (seenTargets.has(targetPath)) {
              return { status: 'skipped', reason: 'targetExists', targetPath };
            }
            seenTargets.add(targetPath);
            return { status: 'claimed', claimId: `c-${nextClaim++}`, targetPath };
          }
          case 'batch.releaseTarget':
            released.push({
              claimId: String(params?.claimId),
              succeeded: Boolean(params?.succeeded),
            });
            return {};
          case 'batch.cleanupItem':
          case 'batch.endRun':
            return {};
          default:
            return {};
        }
      },
      on() {
        return () => undefined;
      },
    };

    const ctx = { rpc, t: i18n.t.bind(i18n) } as unknown as CommandContext;
    const base = createInitialBatchConfig(2, null);
    const config: BatchJobConfig = {
      ...base,
      sourceDir: '/src',
      destinationDir: '/out',
      inPlace: false,
      parallel: false,
      workerCount: 1,
      exportFormat: 'epub',
      namingMode: 'custom',
      namingPattern: '%t% by %a% - %s% (%sn%)',
      namingTransliteration: 'transliterate',
    };

    const writtenPaths: string[] = [];
    const mockAdapter: BatchAdapterFn = async ({ claimTarget }) => {
      const target = await claimTarget(makeDescription());
      writtenPaths.push(target.targetPath);
      return { warnings: [] };
    };

    const run = startBatchRun({
      ctx,
      config,
      settings: null,
      cpuCores: 2,
      onProgress: () => undefined,
      adapterLoader: async () => mockAdapter,
    });
    const report = await run.promise;

    expect(report).not.toBeNull();
    expect(report!.counts.converted).toBe(1);
    expect(report!.counts.skipped).toBe(1);
    expect(writtenPaths).toEqual([
      '/out/Tri mushketera by Aleksandr Dyuma - Tri mushketera (1).epub',
    ]);
    expect(claimedPaths).toEqual([
      '/out/Tri mushketera by Aleksandr Dyuma - Tri mushketera (1).epub',
      '/out/Tri mushketera by Aleksandr Dyuma - Tri mushketera (1).epub',
    ]);
    expect(report!.skipped[0]?.targetPath).toBe(
      '/out/Tri mushketera by Aleksandr Dyuma - Tri mushketera (1).epub',
    );
    expect(released).toEqual([{ claimId: 'c-1', succeeded: true }]);
  });
});

describe('BatchConverterDialog naming controls', () => {
  it('shows naming controls on both tabs, locks Auto in source mode, blocks invalid chars in pattern input, and persists choices', async () => {
    const savedPayloads: BatchPersistedSettings[] = [];
    const rpc = fakeRpc({
      'batch.settings.save': (params: unknown) => {
        const settings = (params as { settings: BatchPersistedSettings }).settings;
        savedPayloads.push(settings);
        return { settings };
      },
      'ocr.report': () => ({
        packs: [],
        osdAvailable: false,
        osdLayer: null,
        activeFolder: '',
        customFolder: '',
        customFolderIssue: null,
        passedOver: [],
      }),
    });
    const ctx = await makeContext({ rpc: rpc.client });
    const canCloseRef = { current: true };
    let closed = false;

    const user = userEvent.setup();
    render(
      <BatchConverterDialog
        ctx={ctx}
        cpuCores={4}
        initialSettings={null}
        initialOcrReport={{
          packs: [],
          osdAvailable: false,
          osdLayer: null,
          activeFolder: '',
          customFolder: '',
          customFolderIssue: null,
          passedOver: [],
        }}
        canCloseRef={canCloseRef}
        onClose={() => {
          closed = true;
        }}
      />,
    );

    const modeSelect = screen.getByTestId('batch-naming-mode') as HTMLSelectElement;
    const translitSelect = screen.getByTestId('batch-naming-transliteration') as HTMLSelectElement;
    const patternInput = screen.getByTestId('batch-naming-pattern') as HTMLInputElement;

    // Default Option 1: Keep source file name -> pattern disabled, Auto selected & disabled.
    expect(modeSelect.value).toBe('source');
    expect(patternInput).toBeDisabled();
    expect(translitSelect.value).toBe('auto');
    expect(translitSelect).toBeDisabled();
    expect(modeSelect.getAttribute('title')).toContain('Keep source file name');

    // Visible on To FB2 tab as well.
    await user.click(screen.getByTestId('batch-dir-import'));
    expect(screen.getByTestId('batch-naming-fieldset')).toBeVisible();
    await user.click(screen.getByTestId('batch-dir-export'));

    // Switch to Option 2: Custom pattern -> pattern enabled, transliteration enabled with No transliteration default.
    await user.selectOptions(modeSelect, 'custom');
    expect(patternInput).toBeEnabled();
    expect(translitSelect).toBeEnabled();
    expect(translitSelect.value).toBe('none');
    expect(translitSelect.querySelector<HTMLOptionElement>('option[value="auto"]')?.disabled).toBe(
      true,
    );
    expect(patternInput.getAttribute('title')).toContain('%t%');
    expect(patternInput.getAttribute('title')).toContain('%st%');

    // Typing forbidden characters is blocked and shows the invalid-char notice.
    await user.clear(patternInput);
    await user.type(patternInput, '%t%/:*?"<>|\\ by %a%');
    expect(patternInput.value).toBe('%t% by %a%');

    // Pasting forbidden characters + newlines via change event strips them and surfaces notice.
    fireEvent.change(patternInput, {
      target: { value: '%t% by %a%\n - %s% (%sn%):*?' },
    });
    expect(patternInput.value).toBe('%t% by %a% - %s% (%sn%)');
    expect(screen.getByTestId('batch-naming-invalid-char-notice')).toBeVisible();

    // Selecting Transliterate, toggling back to source (Auto locked), and back to custom remembers Transliterate.
    await user.selectOptions(translitSelect, 'transliterate');
    expect(translitSelect.value).toBe('transliterate');
    await user.selectOptions(modeSelect, 'source');
    expect(translitSelect.value).toBe('auto');
    expect(translitSelect).toBeDisabled();
    await user.selectOptions(modeSelect, 'custom');
    expect(translitSelect.value).toBe('transliterate');
    expect(translitSelect).toBeEnabled();

    // Close dialog persists namingMode, namingPattern, namingTransliteration.
    await user.click(screen.getByTestId('dialog-batch-converter-button-close'));
    await waitFor(() => expect(closed).toBe(true));
    expect(savedPayloads.at(-1)?.namingMode).toBe('custom');
    expect(savedPayloads.at(-1)?.namingPattern).toBe('%t% by %a% - %s% (%sn%)');
    expect(savedPayloads.at(-1)?.namingTransliteration).toBe('transliterate');
  });
});
