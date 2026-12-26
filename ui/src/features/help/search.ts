/**
 * Feature 028 (`FR-008`–`FR-012`, `contracts/help-format.md §4`): shared offline Help knowledge
 * base loader and Unicode NFC ranked search engine.
 *
 * Dynamically imports only the requested language's compiled virtual chunk (`help-data-<lang>`) so
 * startup bundle cost is zero and `Disabled` AI mode never loads `ai-assistant`.
 */

import type { UiLanguage } from '@/rpc/types';

export type HelpLanguage = UiLanguage;
export type HelpContextTag =
  'global' | 'fb2' | 'package' | 'ocr' | 'font_training' | 'batch' | 'settings';

export interface HelpCategoryInfo {
  id: string;
  order: number;
  title: string;
  description: string;
}

export interface HelpIndexEntry {
  id: string;
  category: string;
  order: number;
  contexts: HelpContextTag[];
  title: string;
  summary: string;
  keywords: string[];
  related: string[];
  chunkBytes: number;
}

export interface HelpOptionItem {
  name: string;
  description: string;
}

export interface HelpTopicChunk {
  id: string;
  language: HelpLanguage;
  category: string;
  contexts: HelpContextTag[];
  title: string;
  summary: string;
  keywords: string[];
  whatItIs: string[];
  howToUse: string[];
  options?: HelpOptionItem[];
  tips?: string[];
  related: string[];
}

export interface HelpSearchQuery {
  query?: string;
  category?: string;
  context?: HelpContextTag;
  language?: HelpLanguage;
  limit?: number;
}

export interface HelpSearchMatch {
  id: string;
  category: string;
  title: string;
  summary: string;
  contexts: HelpContextTag[];
  related: string[];
}

export interface HelpSearchResult {
  language: HelpLanguage;
  activeContext: HelpContextTag;
  categories?: HelpCategoryInfo[];
  matches: HelpSearchMatch[];
  totalMatches: number;
  truncated: boolean;
}

const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 20;
const MAX_SEARCH_BYTES = 8_192;

const utf8Encoder = new TextEncoder();

export function normalizeHelpLanguage(lang: string | undefined | null): HelpLanguage {
  if (lang === 'ru' || lang === 'uk' || lang === 'en') return lang;
  return 'en';
}

export async function loadHelpCategories(language: HelpLanguage): Promise<HelpCategoryInfo[]> {
  const mod = await import('virtual:mfbe-help/manifest');
  const manifest = mod.default;
  return [...manifest.categories]
    .sort((a, b) => a.order - b.order)
    .map((cat) => ({
      id: cat.id,
      order: cat.order,
      title: cat.titles[language] ?? cat.titles.en,
      description: cat.descriptions[language] ?? cat.descriptions.en,
    }));
}

export async function loadHelpIndex(language: HelpLanguage): Promise<HelpIndexEntry[]> {
  if (language === 'ru') return (await import('virtual:mfbe-help/index/ru')).default;
  if (language === 'uk') return (await import('virtual:mfbe-help/index/uk')).default;
  return (await import('virtual:mfbe-help/index/en')).default;
}

export async function loadHelpTopicsMap(
  language: HelpLanguage,
): Promise<Record<string, HelpTopicChunk>> {
  if (language === 'ru') return (await import('virtual:mfbe-help/topics/ru')).default;
  if (language === 'uk') return (await import('virtual:mfbe-help/topics/uk')).default;
  return (await import('virtual:mfbe-help/topics/en')).default;
}

export async function readHelpTopicsByIds(
  ids: readonly string[],
  language: HelpLanguage,
): Promise<{ language: HelpLanguage; topics: HelpTopicChunk[]; missingIds: string[] }> {
  const lang = normalizeHelpLanguage(language);
  const map = await loadHelpTopicsMap(lang);
  const topics: HelpTopicChunk[] = [];
  const missingIds: string[] = [];
  const seen = new Set<string>();
  for (const rawId of ids) {
    const id = rawId.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const topic = map[id];
    if (topic) topics.push(topic);
    else missingIds.push(id);
  }
  return { language: lang, topics, missingIds };
}

function normalizeTokenText(text: string): string {
  return text.normalize('NFC').toLocaleLowerCase();
}

function tokenizeQuery(query: string): string[] {
  const cleaned = normalizeTokenText(query);
  const rawTokens = cleaned.split(/[^\p{L}\p{N}_-]+/u).filter((tok) => tok.length >= 2);
  return [...new Set(rawTokens)];
}

/**
 * Pure ranked search over a loaded Help index (`contracts/help-format.md §4`). Exported separately
 * so unit tests can exercise ranking deterministically without virtual module mocks.
 */
export function rankHelpIndex(
  entries: readonly HelpIndexEntry[],
  categories: readonly HelpCategoryInfo[],
  params: HelpSearchQuery & { unbounded?: boolean },
): HelpSearchResult {
  const language = normalizeHelpLanguage(params.language);
  const activeContext: HelpContextTag = params.context ?? 'global';
  const queryText = (params.query ?? '').trim();
  const requestedLimit =
    typeof params.limit === 'number' ? Math.floor(params.limit) : DEFAULT_LIMIT;
  const limit = params.unbounded
    ? Math.max(1, requestedLimit)
    : Math.max(1, Math.min(MAX_LIMIT, requestedLimit));
  const categoryOrder = new Map(categories.map((cat) => [cat.id, cat.order]));

  const filtered = params.category
    ? entries.filter((entry) => entry.category === params.category)
    : [...entries];

  let ranked: HelpIndexEntry[];
  if (!queryText) {
    ranked = [...filtered].sort((a, b) => {
      const aCtx = a.contexts.includes(activeContext) ? 0 : a.contexts.includes('global') ? 1 : 2;
      const bCtx = b.contexts.includes(activeContext) ? 0 : b.contexts.includes('global') ? 1 : 2;
      if (aCtx !== bCtx) return aCtx - bCtx;
      const aCat = categoryOrder.get(a.category) ?? 999;
      const bCat = categoryOrder.get(b.category) ?? 999;
      if (aCat !== bCat) return aCat - bCat;
      return a.order - b.order;
    });
  } else {
    const qNorm = normalizeTokenText(queryText);
    const tokens = tokenizeQuery(queryText);
    const scored: { entry: HelpIndexEntry; score: number }[] = [];
    for (const entry of filtered) {
      let score = 0;
      const idNorm = normalizeTokenText(entry.id);
      const titleNorm = normalizeTokenText(entry.title);
      const summaryNorm = normalizeTokenText(entry.summary);
      const keywordsNorm = entry.keywords.map(normalizeTokenText);

      if (idNorm === qNorm) score += 100;
      else if (idNorm.includes(qNorm)) score += 35;

      if (titleNorm === qNorm) score += 50;
      else if (titleNorm.includes(qNorm)) score += 35;

      for (const tok of tokens) {
        if (idNorm.includes(tok)) score += 15;
        if (titleNorm.includes(tok)) score += 25;
        if (keywordsNorm.some((kw) => kw.includes(tok))) score += 20;
        if (summaryNorm.includes(tok)) score += 10;
      }

      if (score > 0) {
        if (entry.contexts.includes(activeContext)) score += 8;
        scored.push({ entry, score });
      }
    }
    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      const aCat = categoryOrder.get(a.entry.category) ?? 999;
      const bCat = categoryOrder.get(b.entry.category) ?? 999;
      if (aCat !== bCat) return aCat - bCat;
      return a.entry.order - b.entry.order;
    });
    ranked = scored.map((item) => item.entry);
  }

  const totalMatches = ranked.length;
  let matches: HelpSearchMatch[] = ranked.slice(0, limit).map((entry) => ({
    id: entry.id,
    category: entry.category,
    title: entry.title,
    summary: entry.summary,
    contexts: entry.contexts,
    related: entry.related,
  }));
  let truncated = totalMatches > matches.length;

  const buildPayload = (slice: HelpSearchMatch[]): HelpSearchResult => {
    const isTruncated = truncated || slice.length < totalMatches;
    // Include top-level categories whenever browsing, finding zero matches, or returning a truncated slice.
    const includeCategories = !queryText || totalMatches === 0 || isTruncated;
    return {
      language,
      activeContext,
      ...(includeCategories ? { categories: [...categories] } : {}),
      matches: slice,
      totalMatches,
      truncated: isTruncated,
    };
  };

  // Enforce <= 8 KB ceiling on AI search responses (contracts/help-format.md §4); local viewer is unbounded.
  while (
    !params.unbounded &&
    matches.length > 1 &&
    utf8Encoder.encode(JSON.stringify(buildPayload(matches))).length > MAX_SEARCH_BYTES
  ) {
    matches = matches.slice(0, matches.length - 1);
    truncated = true;
  }

  return buildPayload(matches);
}

export async function searchHelp(params: HelpSearchQuery = {}): Promise<HelpSearchResult> {
  const language = normalizeHelpLanguage(params.language);
  const [entries, categories] = await Promise.all([
    loadHelpIndex(language),
    loadHelpCategories(language),
  ]);
  return rankHelpIndex(entries, categories, { ...params, language });
}
