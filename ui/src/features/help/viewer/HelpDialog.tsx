/**
 * Feature 028 (US2, T028; FR-009, FR-012): built-in offline localized Help viewer (`Help -> Help
 * Contents...`, `F1`). Lives in the lazy `help-viewer` chunk independent of `ai-assistant` so it
 * works offline even when `settings.ai.mode === 'disabled'`.
 *
 * All content renders strictly through React text nodes with safe inline `code` / `strong` token
 * splitting — zero HTML injection or `dangerouslySetInnerHTML`.
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { useTranslation } from 'react-i18next';

import { tip } from '@/app/tooltips';
import { Dialog } from '@/dialogs/Dialog';
import {
  loadHelpCategories,
  loadHelpIndex,
  normalizeHelpLanguage,
  rankHelpIndex,
  readHelpTopicsByIds,
  type HelpCategoryInfo,
  type HelpContextTag,
  type HelpIndexEntry,
  type HelpTopicChunk,
} from '@/features/help/search';

import './HelpDialog.css';
import { renderSafeInlineText } from './renderInlineText';

const DETAIL_LINE_SCROLL_PX = 48;
const FALLBACK_LIST_PAGE_STEP = 5;

function computeListPageStep(container: HTMLElement | null, item: HTMLElement | null): number {
  if (container && item && container.clientHeight > 0 && item.offsetHeight > 0) {
    return Math.max(1, Math.floor(container.clientHeight / item.offsetHeight) - 1);
  }
  return FALLBACK_LIST_PAGE_STEP;
}

function scrollIntoViewNearest(element: HTMLElement | null | undefined): void {
  element?.scrollIntoView?.({ block: 'nearest' });
}

export interface HelpDialogProps {
  initialTopicId?: string;
  initialContext?: HelpContextTag;
  onClose: () => void;
}

export function HelpDialog({
  initialTopicId,
  initialContext = 'global',
  onClose,
}: HelpDialogProps) {
  const { t, i18n } = useTranslation();
  const language = normalizeHelpLanguage(i18n.language);

  const [categories, setCategories] = useState<HelpCategoryInfo[]>([]);
  const [entries, setEntries] = useState<HelpIndexEntry[]>([]);
  const [selectedCategory, setSelectedCategory] = useState<string>('all');
  const [query, setQuery] = useState('');
  const [selectedTopicId, setSelectedTopicId] = useState<string | null>(initialTopicId ?? null);
  const [topic, setTopic] = useState<HelpTopicChunk | null>(null);
  const [relatedFocus, setRelatedFocus] = useState<{ topicId: string | null; index: number }>({
    topicId: null,
    index: 0,
  });

  const categoriesRef = useRef<HTMLElement>(null);
  const topicsRef = useRef<HTMLDivElement>(null);
  const detailRef = useRef<HTMLElement>(null);
  const categoryBtnRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const topicBtnRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const relatedBtnRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    let cancelled = false;
    void Promise.all([loadHelpCategories(language), loadHelpIndex(language)]).then(
      ([cats, idx]) => {
        if (cancelled) return;
        setCategories(cats);
        setEntries(idx);
        setSelectedTopicId((prev) => {
          if (prev && idx.some((e) => e.id === prev)) return prev;
          const contextMatch = idx.find((e) => e.contexts.includes(initialContext));
          return contextMatch?.id ?? idx[0]?.id ?? null;
        });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [initialContext, language]);

  const categoryIds = useMemo(() => ['all', ...categories.map((cat) => cat.id)], [categories]);
  const activeCategoryId = categoryIds.includes(selectedCategory) ? selectedCategory : 'all';

  const entryById = useMemo(() => {
    const map = new Map<string, HelpIndexEntry>();
    for (const e of entries) map.set(e.id, e);
    return map;
  }, [entries]);

  const visibleEntries = useMemo(() => {
    const categoryArg = activeCategoryId === 'all' ? undefined : activeCategoryId;
    const result = rankHelpIndex(entries, categories, {
      ...(query.trim() ? { query } : {}),
      ...(categoryArg ? { category: categoryArg } : {}),
      context: initialContext,
      language,
      limit: Math.max(entries.length, 100),
      unbounded: true,
    });
    return result.matches
      .map((m) => entryById.get(m.id))
      .filter((e): e is HelpIndexEntry => e !== undefined);
  }, [activeCategoryId, categories, entries, entryById, initialContext, language, query]);

  const activeTopicId = useMemo(() => {
    if (visibleEntries.length === 0) return selectedTopicId;
    if (selectedTopicId && visibleEntries.some((e) => e.id === selectedTopicId)) {
      return selectedTopicId;
    }
    return visibleEntries[0]!.id;
  }, [selectedTopicId, visibleEntries]);

  useEffect(() => {
    if (!activeTopicId) return;
    let cancelled = false;
    void readHelpTopicsByIds([activeTopicId], language).then((res) => {
      if (!cancelled) setTopic(res.topics[0] ?? null);
    });
    return () => {
      cancelled = true;
    };
  }, [activeTopicId, language]);

  useEffect(() => {
    if (detailRef.current) {
      detailRef.current.scrollTop = 0;
      detailRef.current.scrollLeft = 0;
    }
  }, [activeTopicId]);

  useEffect(() => {
    scrollIntoViewNearest(categoryBtnRefs.current.get(activeCategoryId));
  }, [activeCategoryId]);

  useEffect(() => {
    if (!activeTopicId) return;
    scrollIntoViewNearest(topicBtnRefs.current.get(activeTopicId));
  }, [activeTopicId, activeCategoryId, query]);

  const activeTopic = activeTopicId && topic?.id === activeTopicId ? topic : null;
  const relatedIds = activeTopic?.related ?? [];
  const safeRelatedIndex =
    relatedIds.length > 0 && relatedFocus.topicId === activeTopicId
      ? Math.min(relatedFocus.index, relatedIds.length - 1)
      : 0;

  const focusCategory = useCallback((catId: string) => {
    const btn = categoryBtnRefs.current.get(catId);
    btn?.focus();
    scrollIntoViewNearest(btn);
  }, []);

  const focusTopic = useCallback((topicId: string) => {
    const btn = topicBtnRefs.current.get(topicId);
    btn?.focus();
    scrollIntoViewNearest(btn);
  }, []);

  const jumpToRelated = useCallback((relatedId: string) => {
    setQuery('');
    setSelectedCategory('all');
    setSelectedTopicId(relatedId);
    setRelatedFocus({ topicId: relatedId, index: 0 });
    // Keep keyboard focus on the topic reader when the clicked related pill unmounts.
    detailRef.current?.focus();
  }, []);

  const handleSearchKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLInputElement>) => {
      if (event.ctrlKey || event.altKey || event.metaKey) return;
      if (event.key === 'Enter' && (event.nativeEvent.isComposing || event.keyCode === 229)) {
        return;
      }
      if ((event.key === 'ArrowDown' || event.key === 'Enter') && visibleEntries.length > 0) {
        const targetId = activeTopicId ?? visibleEntries[0]!.id;
        event.preventDefault();
        focusTopic(targetId);
      }
    },
    [activeTopicId, focusTopic, visibleEntries],
  );

  const handleCategoryKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLElement>) => {
      if (event.ctrlKey || event.altKey || event.metaKey) return;
      if (event.key === 'ArrowRight') {
        event.preventDefault();
        if (visibleEntries.length > 0) {
          focusTopic(activeTopicId ?? visibleEntries[0]!.id);
        } else {
          detailRef.current?.focus();
        }
        return;
      }
      const currentIndex = Math.max(0, categoryIds.indexOf(activeCategoryId));
      const activeBtn = categoryBtnRefs.current.get(activeCategoryId) ?? null;
      let nextIndex: number | null = null;
      if (event.key === 'ArrowDown') {
        nextIndex = Math.min(categoryIds.length - 1, currentIndex + 1);
      } else if (event.key === 'ArrowUp') {
        nextIndex = Math.max(0, currentIndex - 1);
      } else if (event.key === 'Home') {
        nextIndex = 0;
      } else if (event.key === 'End') {
        nextIndex = categoryIds.length - 1;
      } else if (event.key === 'PageDown') {
        const step = computeListPageStep(categoriesRef.current, activeBtn);
        nextIndex = Math.min(categoryIds.length - 1, currentIndex + step);
      } else if (event.key === 'PageUp') {
        const step = computeListPageStep(categoriesRef.current, activeBtn);
        nextIndex = Math.max(0, currentIndex - step);
      }
      if (nextIndex === null) return;
      event.preventDefault();
      const nextId = categoryIds[nextIndex]!;
      setSelectedCategory(nextId);
      focusCategory(nextId);
    },
    [activeCategoryId, activeTopicId, categoryIds, focusCategory, focusTopic, visibleEntries],
  );

  const handleTopicKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (event.ctrlKey || event.altKey || event.metaKey) return;
      if (event.key === 'ArrowLeft') {
        event.preventDefault();
        focusCategory(activeCategoryId);
        return;
      }
      if (event.key === 'ArrowRight') {
        event.preventDefault();
        detailRef.current?.focus();
        return;
      }
      if (visibleEntries.length === 0) return;
      const foundIndex = visibleEntries.findIndex((entry) => entry.id === activeTopicId);
      const currentIndex = foundIndex >= 0 ? foundIndex : 0;
      const activeBtn =
        (activeTopicId ? topicBtnRefs.current.get(activeTopicId) : undefined) ?? null;
      let nextIndex: number | null = null;
      if (event.key === 'ArrowDown') {
        nextIndex = Math.min(visibleEntries.length - 1, currentIndex + 1);
      } else if (event.key === 'ArrowUp') {
        nextIndex = Math.max(0, currentIndex - 1);
      } else if (event.key === 'Home') {
        nextIndex = 0;
      } else if (event.key === 'End') {
        nextIndex = visibleEntries.length - 1;
      } else if (event.key === 'PageDown') {
        const step = computeListPageStep(topicsRef.current, activeBtn);
        nextIndex = Math.min(visibleEntries.length - 1, currentIndex + step);
      } else if (event.key === 'PageUp') {
        const step = computeListPageStep(topicsRef.current, activeBtn);
        nextIndex = Math.max(0, currentIndex - step);
      }
      if (nextIndex === null) return;
      event.preventDefault();
      const nextId = visibleEntries[nextIndex]!.id;
      setSelectedTopicId(nextId);
      focusTopic(nextId);
    },
    [activeCategoryId, activeTopicId, focusCategory, focusTopic, visibleEntries],
  );

  const handleDetailKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLElement>) => {
      // Let interactive descendants (related topic buttons) handle their own arrow/space keys.
      if (event.target !== event.currentTarget) return;
      if (event.ctrlKey || event.altKey || event.metaKey) return;
      const el = event.currentTarget;
      const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
      const pageStep = Math.max(DETAIL_LINE_SCROLL_PX, Math.floor(el.clientHeight * 0.85));

      if (event.key === ' ') {
        event.preventDefault();
        el.scrollTop = event.shiftKey
          ? Math.max(0, el.scrollTop - pageStep)
          : Math.min(maxScroll, el.scrollTop + pageStep);
        return;
      }
      if (event.shiftKey) return;

      if (event.key === 'ArrowDown') {
        event.preventDefault();
        el.scrollTop = Math.min(maxScroll, el.scrollTop + DETAIL_LINE_SCROLL_PX);
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        el.scrollTop = Math.max(0, el.scrollTop - DETAIL_LINE_SCROLL_PX);
      } else if (event.key === 'PageDown') {
        event.preventDefault();
        el.scrollTop = Math.min(maxScroll, el.scrollTop + pageStep);
      } else if (event.key === 'PageUp') {
        event.preventDefault();
        el.scrollTop = Math.max(0, el.scrollTop - pageStep);
      } else if (event.key === 'Home') {
        event.preventDefault();
        el.scrollTop = 0;
      } else if (event.key === 'End') {
        event.preventDefault();
        el.scrollTop = maxScroll;
      } else if (event.key === 'ArrowLeft') {
        if (el.scrollLeft > 0) {
          event.preventDefault();
          el.scrollLeft = Math.max(0, el.scrollLeft - DETAIL_LINE_SCROLL_PX);
        } else if (visibleEntries.length > 0) {
          event.preventDefault();
          focusTopic(activeTopicId ?? visibleEntries[0]!.id);
        }
      }
    },
    [activeTopicId, focusTopic, visibleEntries],
  );

  const handleRelatedKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (event.ctrlKey || event.altKey || event.metaKey || relatedIds.length === 0) return;
      let nextIndex: number | null = null;
      if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
        nextIndex = Math.min(relatedIds.length - 1, safeRelatedIndex + 1);
      } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
        nextIndex = Math.max(0, safeRelatedIndex - 1);
      } else if (event.key === 'Home') {
        nextIndex = 0;
      } else if (event.key === 'End') {
        nextIndex = relatedIds.length - 1;
      }
      if (nextIndex === null) return;
      event.preventDefault();
      event.stopPropagation();
      setRelatedFocus({ topicId: activeTopicId, index: nextIndex });
      const nextBtn = relatedBtnRefs.current[nextIndex];
      nextBtn?.focus();
      scrollIntoViewNearest(nextBtn);
    },
    [activeTopicId, relatedIds.length, safeRelatedIndex],
  );

  return (
    <Dialog
      title={t('dialog.help.title')}
      testId="help-dialog"
      className="mfbe-help-dialog"
      defaultButtonId={null}
      cancelButtonId="close"
      initialFocus="[data-testid='help-search-input']"
      buttons={[{ id: 'close', label: t('dialog.help.close'), onClick: onClose }]}
    >
      <div className="mfbe-help-toolbar">
        <input
          {...tip(t('tip.help.search'))}
          type="search"
          className="mfbe-help-search"
          data-testid="help-search-input"
          aria-label={t('dialog.help.searchLabel')}
          placeholder={t('dialog.help.searchPlaceholder')}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={handleSearchKeyDown}
        />
        {query ? (
          <button
            {...tip(t('tip.help.clearSearch'))}
            type="button"
            className="mfbe-button"
            data-testid="help-search-clear"
            onClick={() => setQuery('')}
          >
            {t('dialog.help.clearSearch')}
          </button>
        ) : null}
        <span className="mfbe-help-count" data-testid="help-topic-count">
          {t('dialog.help.topicCount', { count: visibleEntries.length })}
        </span>
      </div>

      <div className="mfbe-help-layout">
        <nav
          ref={categoriesRef}
          className="mfbe-help-categories"
          aria-label={t('dialog.help.categoriesLabel')}
          data-testid="help-category-list"
          onKeyDown={handleCategoryKeyDown}
        >
          <button
            {...tip(t('tip.help.category'))}
            ref={(el) => {
              if (el) categoryBtnRefs.current.set('all', el);
              else categoryBtnRefs.current.delete('all');
            }}
            type="button"
            className="mfbe-help-cat-btn"
            data-testid="help-category-all"
            tabIndex={activeCategoryId === 'all' ? 0 : -1}
            aria-pressed={activeCategoryId === 'all'}
            onClick={() => setSelectedCategory('all')}
          >
            {t('dialog.help.allCategories')}
          </button>
          {categories.map((cat) => (
            <button
              {...tip(t('tip.help.category'))}
              key={cat.id}
              ref={(el) => {
                if (el) categoryBtnRefs.current.set(cat.id, el);
                else categoryBtnRefs.current.delete(cat.id);
              }}
              type="button"
              className="mfbe-help-cat-btn"
              data-testid={`help-category-${cat.id}`}
              tabIndex={activeCategoryId === cat.id ? 0 : -1}
              aria-pressed={activeCategoryId === cat.id}
              onClick={() => setSelectedCategory(cat.id)}
            >
              {cat.title}
            </button>
          ))}
        </nav>

        <div
          ref={topicsRef}
          className="mfbe-help-topics"
          role="region"
          aria-label={t('dialog.help.topicsLabel')}
          data-testid="help-topic-list"
          onKeyDown={handleTopicKeyDown}
        >
          {visibleEntries.length === 0 ? (
            <p className="mfbe-help-empty" data-testid="help-no-results">
              {t('dialog.help.noResults')}
            </p>
          ) : (
            visibleEntries.map((entry) => (
              <button
                {...tip(t('tip.help.topic'))}
                key={entry.id}
                ref={(el) => {
                  if (el) topicBtnRefs.current.set(entry.id, el);
                  else topicBtnRefs.current.delete(entry.id);
                }}
                type="button"
                className="mfbe-help-topic-btn"
                data-testid={`help-topic-item-${entry.id}`}
                tabIndex={activeTopicId === entry.id ? 0 : -1}
                aria-pressed={activeTopicId === entry.id}
                onClick={() => setSelectedTopicId(entry.id)}
              >
                <span className="mfbe-help-topic-title">{entry.title}</span>
                <span className="mfbe-help-topic-summary">{entry.summary}</span>
              </button>
            ))
          )}
        </div>

        <article
          ref={detailRef}
          className="mfbe-help-detail"
          tabIndex={0}
          aria-label={t('dialog.help.detailLabel')}
          data-testid="help-topic-detail"
          onKeyDown={handleDetailKeyDown}
        >
          {!activeTopic ? (
            <p className="mfbe-help-empty">{t('dialog.help.emptyState')}</p>
          ) : (
            <>
              <h2 className="mfbe-help-detail-title" data-testid="help-topic-title">
                {activeTopic.title}
              </h2>
              <p className="mfbe-help-detail-summary" data-testid="help-topic-summary">
                {activeTopic.summary}
              </p>

              <section className="mfbe-help-section" data-testid="help-section-what-it-is">
                <h3>{t('dialog.help.sectionWhatItIs')}</h3>
                {activeTopic.whatItIs.map((para, idx) => (
                  <p key={idx}>{renderSafeInlineText(para)}</p>
                ))}
              </section>

              <section className="mfbe-help-section" data-testid="help-section-how-to-use">
                <h3>{t('dialog.help.sectionHowToUse')}</h3>
                <ol className="mfbe-help-steps">
                  {activeTopic.howToUse.map((step, idx) => (
                    <li key={idx}>{renderSafeInlineText(step)}</li>
                  ))}
                </ol>
              </section>

              {activeTopic.options && activeTopic.options.length > 0 ? (
                <section className="mfbe-help-section" data-testid="help-section-options">
                  <h3>{t('dialog.help.sectionOptions')}</h3>
                  <ul className="mfbe-help-options">
                    {activeTopic.options.map((opt, idx) => (
                      <li key={idx}>
                        <strong>{opt.name}</strong>
                        {': '}
                        {renderSafeInlineText(opt.description)}
                      </li>
                    ))}
                  </ul>
                </section>
              ) : null}

              {activeTopic.tips && activeTopic.tips.length > 0 ? (
                <section className="mfbe-help-section" data-testid="help-section-tips">
                  <h3>{t('dialog.help.sectionTips')}</h3>
                  <ul className="mfbe-help-tips">
                    {activeTopic.tips.map((tipItem, idx) => (
                      <li key={idx}>{renderSafeInlineText(tipItem)}</li>
                    ))}
                  </ul>
                </section>
              ) : null}

              {activeTopic.related.length > 0 ? (
                <section className="mfbe-help-section" data-testid="help-section-related">
                  <h3>{t('dialog.help.sectionRelated')}</h3>
                  <div className="mfbe-help-related-list" onKeyDown={handleRelatedKeyDown}>
                    {activeTopic.related.map((relId, idx) => {
                      const target = entryById.get(relId);
                      return (
                        <button
                          {...tip(t('tip.help.related'))}
                          key={relId}
                          ref={(el) => {
                            relatedBtnRefs.current[idx] = el;
                          }}
                          type="button"
                          className="mfbe-help-related-btn"
                          data-testid={`help-related-${relId}`}
                          tabIndex={idx === safeRelatedIndex ? 0 : -1}
                          onFocus={() => setRelatedFocus({ topicId: activeTopicId, index: idx })}
                          onClick={() => jumpToRelated(relId)}
                        >
                          {target?.title ?? relId}
                        </button>
                      );
                    })}
                  </div>
                </section>
              ) : null}
            </>
          )}
        </article>
      </div>
    </Dialog>
  );
}
