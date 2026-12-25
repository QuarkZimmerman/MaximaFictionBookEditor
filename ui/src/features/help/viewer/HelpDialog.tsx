/**
 * Feature 028 (US2, T028; FR-009, FR-012): built-in offline localized Help viewer (`Help -> Help
 * Contents...`, `F1`). Lives in the lazy `help-viewer` chunk independent of `ai-assistant` so it
 * works offline even when `settings.ai.mode === 'disabled'`.
 *
 * All content renders strictly through React text nodes with safe inline `code` / `strong` token
 * splitting — zero HTML injection or `dangerouslySetInnerHTML`.
 */

import { Fragment, useEffect, useMemo, useState, type ReactNode } from 'react';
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

export interface HelpDialogProps {
  initialTopicId?: string;
  initialContext?: HelpContextTag;
  onClose: () => void;
}

/**
 * Renders plain text with safe inline `` `code` `` and `**bold**` spans only (never HTML).
 */
export function renderSafeInlineText(text: string): ReactNode[] {
  const parts: ReactNode[] = [];
  const tokenRe = /`([^`\n]+)`|\*\*([^*\n]+)\*\*/g;
  let lastIndex = 0;
  let key = 0;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      parts.push(<Fragment key={key++}>{text.slice(lastIndex, match.index)}</Fragment>);
    }
    if (match[1] !== undefined) {
      parts.push(
        <code key={key++} className="mfbe-help-code">
          {match[1]}
        </code>,
      );
    } else if (match[2] !== undefined) {
      parts.push(<strong key={key++}>{match[2]}</strong>);
    }
    lastIndex = tokenRe.lastIndex;
  }
  if (lastIndex < text.length) {
    parts.push(<Fragment key={key++}>{text.slice(lastIndex)}</Fragment>);
  }
  return parts;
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

  const entryById = useMemo(() => {
    const map = new Map<string, HelpIndexEntry>();
    for (const e of entries) map.set(e.id, e);
    return map;
  }, [entries]);

  const visibleEntries = useMemo(() => {
    const categoryArg = selectedCategory === 'all' ? undefined : selectedCategory;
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
  }, [categories, entries, entryById, initialContext, language, query, selectedCategory]);

  useEffect(() => {
    if (visibleEntries.length === 0) return;
    if (!selectedTopicId || !visibleEntries.some((e) => e.id === selectedTopicId)) {
      setSelectedTopicId(visibleEntries[0]!.id);
    }
  }, [selectedTopicId, visibleEntries]);

  useEffect(() => {
    if (!selectedTopicId) {
      setTopic(null);
      return;
    }
    let cancelled = false;
    void readHelpTopicsByIds([selectedTopicId], language).then((res) => {
      if (!cancelled) setTopic(res.topics[0] ?? null);
    });
    return () => {
      cancelled = true;
    };
  }, [language, selectedTopicId]);

  const jumpToRelated = (relatedId: string) => {
    setQuery('');
    setSelectedCategory('all');
    setSelectedTopicId(relatedId);
  };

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
          className="mfbe-help-categories"
          aria-label={t('dialog.help.categoriesLabel')}
          data-testid="help-category-list"
        >
          <button
            {...tip(t('tip.help.category'))}
            type="button"
            className="mfbe-help-cat-btn"
            data-testid="help-category-all"
            aria-pressed={selectedCategory === 'all'}
            onClick={() => setSelectedCategory('all')}
          >
            {t('dialog.help.allCategories')}
          </button>
          {categories.map((cat) => (
            <button
              {...tip(t('tip.help.category'))}
              key={cat.id}
              type="button"
              className="mfbe-help-cat-btn"
              data-testid={`help-category-${cat.id}`}
              aria-pressed={selectedCategory === cat.id}
              onClick={() => setSelectedCategory(cat.id)}
            >
              {cat.title}
            </button>
          ))}
        </nav>

        <div
          className="mfbe-help-topics"
          role="region"
          aria-label={t('dialog.help.topicsLabel')}
          data-testid="help-topic-list"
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
                type="button"
                className="mfbe-help-topic-btn"
                data-testid={`help-topic-item-${entry.id}`}
                aria-pressed={selectedTopicId === entry.id}
                onClick={() => setSelectedTopicId(entry.id)}
              >
                <span className="mfbe-help-topic-title">{entry.title}</span>
                <span className="mfbe-help-topic-summary">{entry.summary}</span>
              </button>
            ))
          )}
        </div>

        <article className="mfbe-help-detail" data-testid="help-topic-detail">
          {!topic ? (
            <p className="mfbe-help-empty">{t('dialog.help.emptyState')}</p>
          ) : (
            <>
              <h2 className="mfbe-help-detail-title" data-testid="help-topic-title">
                {topic.title}
              </h2>
              <p className="mfbe-help-detail-summary" data-testid="help-topic-summary">
                {topic.summary}
              </p>

              <section className="mfbe-help-section" data-testid="help-section-what-it-is">
                <h3>{t('dialog.help.sectionWhatItIs')}</h3>
                {topic.whatItIs.map((para, idx) => (
                  <p key={idx}>{renderSafeInlineText(para)}</p>
                ))}
              </section>

              <section className="mfbe-help-section" data-testid="help-section-how-to-use">
                <h3>{t('dialog.help.sectionHowToUse')}</h3>
                <ol className="mfbe-help-steps">
                  {topic.howToUse.map((step, idx) => (
                    <li key={idx}>{renderSafeInlineText(step)}</li>
                  ))}
                </ol>
              </section>

              {topic.options && topic.options.length > 0 ? (
                <section className="mfbe-help-section" data-testid="help-section-options">
                  <h3>{t('dialog.help.sectionOptions')}</h3>
                  <ul className="mfbe-help-options">
                    {topic.options.map((opt, idx) => (
                      <li key={idx}>
                        <strong>{opt.name}</strong>
                        {': '}
                        {renderSafeInlineText(opt.description)}
                      </li>
                    ))}
                  </ul>
                </section>
              ) : null}

              {topic.tips && topic.tips.length > 0 ? (
                <section className="mfbe-help-section" data-testid="help-section-tips">
                  <h3>{t('dialog.help.sectionTips')}</h3>
                  <ul className="mfbe-help-tips">
                    {topic.tips.map((tipItem, idx) => (
                      <li key={idx}>{renderSafeInlineText(tipItem)}</li>
                    ))}
                  </ul>
                </section>
              ) : null}

              {topic.related.length > 0 ? (
                <section className="mfbe-help-section" data-testid="help-section-related">
                  <h3>{t('dialog.help.sectionRelated')}</h3>
                  <div className="mfbe-help-related-list">
                    {topic.related.map((relId) => {
                      const target = entryById.get(relId);
                      return (
                        <button
                          {...tip(t('tip.help.related'))}
                          key={relId}
                          type="button"
                          className="mfbe-help-related-btn"
                          data-testid={`help-related-${relId}`}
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
