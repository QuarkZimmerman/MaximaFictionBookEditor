// @vitest-environment node
/**
 * Feature 028 (US2, T024; FR-008..FR-012, SC-002, SC-003): offline Help search ranking,
 * context boost, Unicode NFC Cyrillic search (`en`, `ru`, `uk`), `search_help` and
 * `read_help_topic` MCP tools across all 4 contexts, and <= 4 KB / <= 8 KB payload bounds.
 */

import { utf8ByteLength } from '@/ai/tools/payloadLimits';
import {
  loadHelpCategories,
  loadHelpIndex,
  rankHelpIndex,
  readHelpTopicsByIds,
  searchHelp,
} from '@/features/help/search';

import { harness } from '../ai/catalogueHarness';

describe('Feature 028 US2 — offline Help search engine and MCP tools', () => {
  it('ranks relevant English, Russian, and Ukrainian queries with active-context boost within <= 8 KB', async () => {
    const enIndex = await loadHelpIndex('en');
    expect(enIndex.length).toBeGreaterThanOrEqual(40);

    const scanRes = await searchHelp({
      query: 'scan cleanup despeckle',
      context: 'ocr',
      language: 'en',
    });
    expect(scanRes.matches.length).toBeGreaterThan(0);
    expect(scanRes.matches[0]?.id).toBe('manual-ocr-scan-cleanup');
    expect(utf8ByteLength(JSON.stringify(scanRes))).toBeLessThanOrEqual(8192);

    const ruRes = await searchHelp({ query: 'обучение шрифт', context: 'ocr', language: 'ru' });
    expect(ruRes.matches.length).toBeGreaterThan(0);
    expect(ruRes.matches.some((m) => m.id === 'ocr-font-training-workflow')).toBe(true);

    const ukRes = await searchHelp({
      query: 'пакетний конвертер',
      context: 'batch',
      language: 'uk',
    });
    expect(ukRes.matches.length).toBeGreaterThan(0);
    expect(ukRes.matches.some((m) => m.id === 'batch-converter-overview')).toBe(true);

    // Context boost favors batch topics when context === 'batch'.
    const enCategories = await loadHelpCategories('en');
    const boosted = rankHelpIndex(enIndex, enCategories, {
      query: 'converter',
      context: 'batch',
      language: 'en',
      limit: 5,
    });
    expect(boosted.matches[0]?.contexts).toContain('batch');
  });

  it('serves search_help and read_help_topic across fb2, package, ocr, and batch catalogues with <= 4 KB chunks', async () => {
    for (const mode of ['fb2', 'package', 'ocr', 'batch'] as const) {
      const h = await harness({ mode, helpLanguage: () => 'en' });
      try {
        const searchOut = await h.catalogue.call('search_help', {
          query: 'batch converter',
          limit: 3,
        });
        expect(searchOut.isError).toBe(false);
        const matches = searchOut.result.matches as { id: string }[];
        expect(matches.length).toBeGreaterThan(0);
        // Metadata only — never embeds topic bodies in search results.
        expect(matches[0]).not.toHaveProperty('whatItIs');
        expect(matches[0]).not.toHaveProperty('howToUse');

        const readOut = await h.catalogue.call('read_help_topic', {
          ids: [matches[0]!.id],
        });
        expect(readOut.isError).toBe(false);
        const topics = readOut.result.topics as {
          id: string;
          whatItIs: string[];
          howToUse: string[];
        }[];
        expect(topics).toHaveLength(1);
        expect(topics[0]!.whatItIs.length).toBeGreaterThan(0);
        expect(topics[0]!.howToUse.length).toBeGreaterThan(0);
        expect(utf8ByteLength(JSON.stringify(topics[0]!))).toBeLessThanOrEqual(4096);
      } finally {
        await h.catalogue.close();
      }
    }
  });

  it('reports missing topic IDs cleanly and deduplicates requested IDs up to max 3', async () => {
    const out = await readHelpTopicsByIds(
      ['overview-and-modes', 'overview-and-modes', 'nonexistent-topic-id'],
      'en',
    );
    expect(out.topics.map((t) => t.id)).toEqual(['overview-and-modes']);
    expect(out.missingIds).toEqual(['nonexistent-topic-id']);
  });

  it('includes top-level categories when search results are truncated and covers Data Locations / Portable / Troubleshooting', async () => {
    const truncated = await searchHelp({ query: 'ocr', context: 'ocr', language: 'en', limit: 2 });
    expect(truncated.truncated).toBe(true);
    expect(truncated.categories?.length).toBe(10);

    for (const [lang, query, expectedId] of [
      ['en', 'portable data locations', 'data-locations-and-portable'],
      ['ru', 'портативный режим', 'data-locations-and-portable'],
      ['uk', 'портативний режим', 'data-locations-and-portable'],
      ['en', 'troubleshooting error log', 'troubleshooting-and-diagnostics'],
      ['ru', 'устранение неполадок журнал', 'troubleshooting-and-diagnostics'],
      ['uk', 'усунення несправностей журнал', 'troubleshooting-and-diagnostics'],
    ] as const) {
      const res = await searchHelp({ query, language: lang });
      expect(res.matches.some((m) => m.id === expectedId)).toBe(true);
      const read = await readHelpTopicsByIds([expectedId], lang);
      expect(read.topics).toHaveLength(1);
      expect(utf8ByteLength(JSON.stringify(read.topics[0]!))).toBeLessThanOrEqual(4096);
    }
  });
});
