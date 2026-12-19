/**
 * RPC-backed word checker shared by the live highlighter and the Spelling dialog (T088/T089,
 * rpc-api.md §3.4): batched `spell.check` (at most `BATCH_SIZE` words per call), a per-word
 * result cache keyed by the active dictionaries, `spell.suggest` with a small cache, the custom
 * dictionary operations (`spell.addWord` / `spell.removeWord`) and the dictionary list.
 *
 * Active languages: the session override when the user picked dictionaries, otherwise the base
 * dictionary followed by the extra ones of Settings (feature 008, FR-030 to FR-035): the base is
 * the book's language (`title-info/lang`) when a dictionary serves it, else the interface
 * language's; the extras are `view.spellExtraDictionaries` (English and Russian by default),
 * those not installed skipped. Tags are resolved against `spell.dictionaries()`
 * (`ru` -> `ru_RU`, `de-AT` -> `de_DE`) when the list is known, the core resolves them too.
 * Error 1020 (`spell.dictionaryUnavailable`) marks the language combination unavailable -
 * reported once through `onUnavailable` - and every word counts as correct until the languages
 * change.
 *
 * Dictionaries folder (feature 003 US4): `refreshDictionaries()` re-reads
 * `spell.dictionaryReport` - the core rescans its folders first - and forgets every cached
 * verdict when the set of dictionaries in effect changed, so a pair copied into a folder is
 * used as soon as Settings are applied; the report (rejected files, folders) is kept for the
 * Settings page.
 */

import i18next from 'i18next';

import type { AppStore } from '@/model/store';
import { RpcError, type RpcClient } from '@/rpc/client';
import { RpcErrorCode, type RpcParams, type SpellDictionaryReport } from '@/rpc/types';

import type { SpellSession } from './session';

export const BATCH_SIZE = 500;

/**
 * `results`: new verdicts are cached; `invalidate`: every verdict must be re-evaluated;
 * `report`: a new dictionary report arrived (`report` getter).
 */
export type SpellCheckerEvent = 'results' | 'invalidate' | 'report';
const SUGGESTION_CACHE_LIMIT = 200;

/** `spell.dictionaries()` entry (the contract's full shape; `rpc/types.ts` declares a subset). */
export interface SpellDictionaryInfo {
  tag: string;
  lang: string;
  name: string;
  path?: string;
  dicPath?: string;
  readmePath?: string;
  source: string;
}

export interface SpellCheckerOptions {
  store: AppStore;
  session: SpellSession;
  getRpc: () => RpcClient | null;
  /** Called once per unavailable language combination. */
  onUnavailable?: (lang: string) => void;
}

/** Normalises a language tag for matching (`ru-RU` -> `ru_ru`). */
export function normalizeTag(tag: string): string {
  return tag.trim().toLowerCase().replace(/-/g, '_');
}

/** `ru` -> `ru_RU` through the dictionary list (exact tag first, then prefix); null when none. */
export function resolveDictionaryTag(
  lang: string,
  dictionaries: readonly SpellDictionaryInfo[],
): string | null {
  const wanted = normalizeTag(lang);
  if (!wanted) return null;
  const exact = dictionaries.find((d) => normalizeTag(d.tag) === wanted);
  if (exact) return exact.tag;
  const base = wanted.split('_')[0]!;
  const prefix = dictionaries.find(
    (d) => normalizeTag(d.tag) === base || normalizeTag(d.tag).startsWith(`${base}_`),
  );
  return prefix ? prefix.tag : null;
}

/** Identity of the set of dictionaries in effect: tags, files and origins. */
export function dictionarySignature(dictionaries: readonly SpellDictionaryInfo[]): string {
  return dictionaries
    .map((d) => `${d.tag}\u0001${d.path ?? ''}\u0001${d.dicPath ?? ''}\u0001${d.source}`)
    .join('\n');
}

export class SpellChecker {
  private readonly store: AppStore;
  readonly session: SpellSession;
  private readonly getRpc: () => RpcClient | null;
  private readonly onUnavailable: (lang: string) => void;
  /** Book and language pairs whose missing dictionary was reported (FR-033). */
  private readonly bookLanguageNoticed = new Set<string>();
  /** `${langsKey}\u0000${word}` -> misspelled? */
  private readonly cache = new Map<string, boolean>();
  private readonly suggestions = new Map<string, string[]>();
  private readonly unavailable = new Set<string>();
  private readonly listeners = new Set<(event: SpellCheckerEvent) => void>();
  private dictionariesValue: SpellDictionaryInfo[] | null = null;
  private dictionariesPromise: Promise<SpellDictionaryInfo[]> | null = null;
  private reportValue: SpellDictionaryReport | null = null;
  private reportPromise: Promise<SpellDictionaryReport | null> | null = null;
  private inflight = new Map<string, Promise<void>>();

  constructor(options: SpellCheckerOptions) {
    this.store = options.store;
    this.session = options.session;
    this.getRpc = options.getRpc;
    this.onUnavailable = options.onUnavailable ?? (() => {});
    this.session.subscribe(() => this.emit('invalidate'));
    // Feature 008: the extra dictionaries of Settings and the interface language (the base when
    // the book's language has no dictionary) change the set in effect.
    const settingsKey = () => {
      const view = this.store.getState().settings?.view;
      return `${JSON.stringify(view?.spellExtraDictionaries ?? null)}|${view?.uiLanguage ?? ''}`;
    };
    let lastSettingsKey = settingsKey();
    this.store.subscribe(() => {
      const next = settingsKey();
      if (next === lastSettingsKey) return;
      lastSettingsKey = next;
      this.emit('invalidate');
    });
  }

  /** Fires when results arrived (`results`) or languages / dictionaries changed (`invalidate`). */
  subscribe(listener: (event: SpellCheckerEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: SpellCheckerEvent): void {
    for (const listener of [...this.listeners]) listener(event);
  }

  get available(): boolean {
    return this.getRpc() !== null && this.store.getState().connection === 'connected';
  }

  /* ------------------------------------------------------------ languages */

  /** The document's `lang` (title-info), or '' without a document. */
  documentLanguage(): string {
    return this.store.getState().document?.description.titleInfo.lang ?? '';
  }

  /** The interface language (`view.uiLanguage`, or the language i18next shows for `system`). */
  interfaceLanguage(): string {
    const setting = this.store.getState().settings?.view.uiLanguage;
    if (setting && setting !== 'system') return setting;
    return i18next.language || 'en';
  }

  /**
   * The base dictionary (feature 008, FR-031): the book's language when a dictionary serves it,
   * else the interface language's. Without the dictionary list the language itself.
   */
  baseLanguage(notice = true): string {
    const dictionaries = this.dictionariesValue;
    const book = this.documentLanguage();
    if (!dictionaries) return book || this.interfaceLanguage();
    if (book) {
      const resolved = resolveDictionaryTag(book, dictionaries);
      if (resolved) return resolved;
      const key = `${this.store.getState().docId ?? ''}\u0000${book}`;
      if (notice && !this.bookLanguageNoticed.has(key)) {
        this.bookLanguageNoticed.add(key);
        this.onUnavailable(book); // once per book and language (FR-033)
      }
    }
    return resolveDictionaryTag(this.interfaceLanguage(), dictionaries) ?? book;
  }

  /** Active dictionary tags / languages for `spell.check` (never empty when a document exists). */
  activeLangs(): string[] {
    const override = this.session.languageOverride;
    const dictionaries = this.dictionariesValue;
    const resolve = (lang: string) =>
      dictionaries ? resolveDictionaryTag(lang, dictionaries) : lang;
    if (override && override.length > 0) {
      return [...new Set(override.map((lang) => resolve(lang) ?? lang))];
    }
    return this.defaultLangs();
  }

  /** The set without the Spelling dialog's choice: the base, then the extras (FR-030). */
  defaultLangs(): string[] {
    const dictionaries = this.dictionariesValue;
    const resolve = (lang: string) =>
      dictionaries ? resolveDictionaryTag(lang, dictionaries) : lang;
    if (!this.store.getState().document) return [];
    const extras = this.store.getState().settings?.view.spellExtraDictionaries ?? [
      'en_US',
      'ru_RU',
    ];
    const base = this.baseLanguage();
    // Without the dictionary list tags stay unresolved: an extra of the base's own language
    // ('ru_RU' beside 'ru') would only be checked twice.
    const language = (tag: string) => tag.split(/[_-]/)[0]!.toLowerCase();
    const langs = [
      base,
      ...extras
        .map((tag) => resolve(tag) ?? '')
        .filter((tag) => dictionaries || language(tag) !== language(base)),
    ];
    return [...new Set(langs.filter((lang) => lang.length > 0))];
  }

  langsKey(): string {
    return this.activeLangs().join(',');
  }

  /** True when no dictionary serves the active languages (error 1020 seen, or no language). */
  isUnavailable(): boolean {
    const key = this.langsKey();
    return !key || this.unavailable.has(key);
  }

  get dictionaries(): readonly SpellDictionaryInfo[] | null {
    return this.dictionariesValue;
  }

  /** Loads `spell.dictionaries()` once (refresh with `force`). */
  async loadDictionaries(force = false): Promise<SpellDictionaryInfo[]> {
    if (this.dictionariesValue && !force) return this.dictionariesValue;
    if (this.dictionariesPromise && !force) return this.dictionariesPromise;
    const rpc = this.getRpc();
    if (!rpc) return [];
    this.dictionariesPromise = rpc
      .call('spell.dictionaries')
      .then((list) => {
        const before = this.dictionariesValue ? dictionarySignature(this.dictionariesValue) : null;
        const dictionaries = list as unknown as SpellDictionaryInfo[];
        this.dictionariesValue = dictionaries;
        if (before === null) {
          this.emit('invalidate');
        } else if (before !== dictionarySignature(dictionaries)) {
          this.invalidate();
        }
        return this.dictionariesValue;
      })
      .catch(() => [] as SpellDictionaryInfo[])
      .finally(() => {
        this.dictionariesPromise = null;
      });
    return this.dictionariesPromise;
  }

  /** The last `spell.dictionaryReport` answer (null before the first `refreshDictionaries`). */
  get report(): SpellDictionaryReport | null {
    return this.reportValue;
  }

  /**
   * Re-reads the dictionary report (the core rescans the dictionaries folders first - feature
   * 003 US4): the list used to resolve tags is replaced and, when the set of dictionaries in
   * effect changed (a pair added, removed or re-layered), every cached verdict and suggestion
   * is forgotten so the document is re-checked with the new dictionaries. `report` listeners
   * are told either way. Concurrent calls share one request. Resolves with null - the previous
   * report, if any, stays - when there is no client, the core has no such method or the call
   * fails.
   */
  async refreshDictionaries(): Promise<SpellDictionaryReport | null> {
    if (this.reportPromise) return this.reportPromise;
    const rpc = this.getRpc();
    if (!rpc) return null;
    this.reportPromise = rpc
      .call('spell.dictionaryReport')
      .then((report) => {
        const before = this.dictionariesValue ? dictionarySignature(this.dictionariesValue) : null;
        const dictionaries = report.dictionaries as unknown as SpellDictionaryInfo[];
        this.reportValue = report;
        this.dictionariesValue = dictionaries;
        if (before !== dictionarySignature(dictionaries)) this.invalidate();
        this.emit('report');
        return report;
      })
      .catch(() => null)
      .finally(() => {
        this.reportPromise = null;
      });
    return this.reportPromise;
  }

  /* ----------------------------------------------------------------- cache */

  private key(word: string, langsKey = this.langsKey()): string {
    return `${langsKey}\u0000${word}`;
  }

  /**
   * Synchronous verdict for a normalised word: true = misspelled, false = correct (or ignored,
   * or no dictionary), undefined = not checked yet.
   */
  lookup(check: string, langsOverride?: readonly string[]): boolean | undefined {
    if (this.session.isIgnored(check)) return false;
    const langsKey = langsOverride ? langsOverride.join(',') : this.langsKey();
    if (!langsKey || this.unavailable.has(langsKey)) return false;
    return this.cache.get(this.key(check, langsKey));
  }

  /** Words of `checks` that still need a `spell.check` round trip. */
  unknown(checks: Iterable<string>, langsOverride?: readonly string[]): string[] {
    const out = new Set<string>();
    for (const check of checks) if (this.lookup(check, langsOverride) === undefined) out.add(check);
    return [...out];
  }

  /**
   * Checks the given normalised words (unique, batched); resolves with the misspelled ones.
   * Rejects only on transport errors; an unavailable dictionary resolves with an empty set.
   */
  async check(checks: Iterable<string>, langsOverride?: readonly string[]): Promise<Set<string>> {
    const langs = langsOverride ? [...langsOverride] : this.activeLangs();
    const langsKey = langs.join(',');
    const misspelled = new Set<string>();
    if (!langsKey || this.unavailable.has(langsKey)) return misspelled;
    const unique = [...new Set(checks)];
    const pending: string[] = [];
    for (const word of unique) {
      if (this.session.isIgnored(word)) continue;
      const cached = this.cache.get(this.key(word, langsKey));
      if (cached === true) misspelled.add(word);
      else if (cached === undefined) pending.push(word);
    }
    const rpc = this.getRpc();
    if (pending.length === 0 || !rpc) return misspelled;
    for (let start = 0; start < pending.length; start += BATCH_SIZE) {
      const batch = pending.slice(start, start + BATCH_SIZE);
      const batchKey = `${langsKey}|${batch.join('\u0001')}`;
      let promise = this.inflight.get(batchKey);
      if (!promise) {
        promise = this.checkBatch(rpc, batch, langs, langsKey).finally(() => {
          this.inflight.delete(batchKey);
        });
        this.inflight.set(batchKey, promise);
      }
      await promise;
      for (const word of batch) if (this.cache.get(this.key(word, langsKey))) misspelled.add(word);
    }
    this.emit('results');
    return misspelled;
  }

  private async checkBatch(
    rpc: RpcClient,
    batch: string[],
    langs: string[],
    langsKey: string,
  ): Promise<void> {
    try {
      const result = (await rpc.call('spell.check', { words: batch, langs })) as {
        misspelled: string[];
      };
      const bad = new Set(result.misspelled);
      for (const word of batch) this.cache.set(this.key(word, langsKey), bad.has(word));
    } catch (error) {
      if (error instanceof RpcError && error.code === RpcErrorCode.spellDictionaryUnavailable) {
        this.unavailable.add(langsKey);
        const data = (error.data ?? {}) as { lang?: string };
        this.onUnavailable(data.lang ?? langs.join(', '));
        this.emit('invalidate');
        return;
      }
      throw error;
    }
  }

  /** Suggestions for a misspelled word (cached per word and languages). */
  async suggest(check: string, max = 10, langsOverride?: readonly string[]): Promise<string[]> {
    const langs = langsOverride ? [...langsOverride] : this.activeLangs();
    const langsKey = langs.join(',');
    const key = this.key(check, langsKey);
    const cached = this.suggestions.get(key);
    if (cached) return cached;
    const rpc = this.getRpc();
    if (!rpc || langs.length === 0) return [];
    try {
      const params = { word: check, langs, max } as RpcParams<'spell.suggest'>;
      const { suggestions } = await rpc.call('spell.suggest', params);
      if (this.suggestions.size >= SUGGESTION_CACHE_LIMIT) {
        const oldest = this.suggestions.keys().next().value;
        if (oldest !== undefined) this.suggestions.delete(oldest);
      }
      this.suggestions.set(key, suggestions);
      return suggestions;
    } catch {
      return [];
    }
  }

  /** Cached suggestions, if already fetched. */
  cachedSuggestions(check: string, langsOverride?: readonly string[]): string[] | undefined {
    const langsKey = langsOverride ? langsOverride.join(',') : this.langsKey();
    return this.suggestions.get(this.key(check, langsKey));
  }

  /* ----------------------------------------------------- custom dictionary */

  /** Adds a word to the persistent custom dictionary; it is accepted immediately everywhere. */
  async addWord(word: string): Promise<boolean> {
    const rpc = this.getRpc();
    if (!rpc) return false;
    await rpc.call('spell.addWord', { word });
    this.markCorrect(word);
    return true;
  }

  async removeWord(word: string): Promise<boolean> {
    const rpc = this.getRpc();
    if (!rpc) return false;
    await rpc.call('spell.removeWord', { word });
    this.forget(word);
    return true;
  }

  /** Marks `word` correct for every language combination (after Add). */
  markCorrect(word: string): void {
    for (const key of [...this.cache.keys()]) {
      if (key.endsWith(`\u0000${word}`)) this.cache.set(key, false);
    }
    this.cache.set(this.key(word), false);
    this.emit('invalidate');
  }

  /** Drops the cached verdicts of `word` (re-checked on the next pass). */
  forget(word: string): void {
    for (const key of [...this.cache.keys()]) {
      if (key.endsWith(`\u0000${word}`)) this.cache.delete(key);
    }
    for (const key of [...this.suggestions.keys()]) {
      if (key.endsWith(`\u0000${word}`)) this.suggestions.delete(key);
    }
    this.emit('invalidate');
  }

  /** Forgets every verdict (dictionaries changed on disk, custom dictionary path changed). */
  invalidate(): void {
    this.cache.clear();
    this.suggestions.clear();
    this.unavailable.clear();
    this.emit('invalidate');
  }
}
