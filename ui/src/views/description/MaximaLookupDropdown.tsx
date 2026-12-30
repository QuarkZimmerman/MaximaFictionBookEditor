/**
 * Shared accessible paged/tabbed autocomplete dropdown for Maxima Library Lookup Service v2 in
 * Description view (feature 021, FR-017..FR-023, contracts/lookup-v2.md §4).
 *
 * Prevents premature blur dismissal on mouse interaction (`onMouseDown={(e) => e.preventDefault()}`)
 * so clicking tabs, pagination buttons, suggestion items, or external site links registers cleanly
 * before focus leaves the input.
 */

import { useEffect, useRef, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { tip } from '@/app/tooltips';
import { ExternalLink } from '@/dialogs/ExternalLink';
import type { RpcClient } from '@/rpc/client';

import './maximaLookup.css';

export interface MaximaLookupTabOption {
  id: string;
  label: string;
}

export type MaximaLookupRowHighlight = 'none' | 'authors' | 'makers' | 'linked' | 'nameMatch';

export interface MaximaLookupDropdownItem<T = unknown> {
  id: number;
  title: string;
  /** Optional plain-text catalog disambiguation note rendered dimmed in brackets after title (features 031, 032). */
  shortDescription?: string;
  /** Optional rich dimmed inline single-bracket hint rendered immediately after title (feature 032). */
  inlineHint?: ReactNode;
  subtitle?: ReactNode;
  meta?: string;
  url: string;
  highlight?: MaximaLookupRowHighlight;
  /** Secondary role slug when this row belongs to a dimmed non-primary section (feature 030). */
  sectionKey?: string;
  /** Localized header shown on the dimmed divider above this secondary section (feature 030). */
  sectionLabel?: string;
  /** True when the entry belongs to a dimmed secondary role section (feature 030). */
  dimmed?: boolean;
  data: T;
}

export interface MaximaLookupDropdownProps<T> {
  testIdPrefix: string;
  open: boolean;
  loading: boolean;
  /** Local empty-input prompt shown on `All` tab when narrowed tabs are available (0 network calls). */
  typeToSearchPrompt?: boolean;
  /** Advisory multi-match disambiguation header shown after blur `exists`. */
  disambiguationPrompt?: boolean;
  errorMessage?: string | null;
  items: readonly MaximaLookupDropdownItem<T>[];
  activeIndex: number;
  page: number;
  hasMore: boolean;
  /** Exact total pages computed against display pageSize; null/undefined falls back to legacy `Page X`. */
  totalPages?: number | null;
  tabs?: readonly MaximaLookupTabOption[];
  activeTabId?: string;
  rpc: RpcClient | null;
  onSelectTab?: (tabId: string) => void;
  onHighlightIndex: (index: number) => void;
  onPick: (item: MaximaLookupDropdownItem<T>) => void;
  onPrevPage: () => void;
  onNextPage: () => void;
  onClose: () => void;
}

export function MaximaLookupDropdown<T>({
  testIdPrefix,
  open,
  loading,
  typeToSearchPrompt = false,
  disambiguationPrompt = false,
  errorMessage = null,
  items,
  activeIndex,
  page,
  hasMore,
  totalPages = null,
  tabs,
  activeTabId,
  rpc,
  onSelectTab,
  onHighlightIndex,
  onPick,
  onPrevPage,
  onNextPage,
  onClose,
}: MaximaLookupDropdownProps<T>) {
  const { t } = useTranslation();
  const listRef = useRef<HTMLUListElement | null>(null);
  // Skip auto-scrolling when activeIndex changed from pointer hover so the list never jumps under the cursor.
  const pointerHighlightRef = useRef(false);
  // Track last real pointer coordinates so scroll or layout shifts under a stationary cursor cannot steal highlight.
  const lastPointerRef = useRef<{ x: number; y: number } | null>(null);

  useEffect(() => {
    if (!open) {
      pointerHighlightRef.current = false;
      lastPointerRef.current = null;
      return;
    }
    if (loading || items.length === 0) return;
    if (pointerHighlightRef.current) {
      pointerHighlightRef.current = false;
      return;
    }
    const option = listRef.current?.querySelector<HTMLElement>(
      `[role="option"][data-item-index="${activeIndex}"]`,
    );
    if (option && typeof option.scrollIntoView === 'function') {
      option.scrollIntoView({ block: 'nearest' });
    }
  }, [activeIndex, items.length, loading, open]);

  if (!open) return null;

  const keepFocus = (event: React.MouseEvent) => {
    // Prevent input blur before clicks on tabs, items, pagination, or external links register.
    event.preventDefault();
  };

  const handlePointerOption = (idx: number, event: React.MouseEvent) => {
    const hasCoords = event.clientX !== 0 || event.clientY !== 0;
    if (hasCoords) {
      const prev = lastPointerRef.current;
      if (prev && prev.x === event.clientX && prev.y === event.clientY) {
        return;
      }
      lastPointerRef.current = { x: event.clientX, y: event.clientY };
    }
    if (idx === activeIndex) return;
    pointerHighlightRef.current = true;
    onHighlightIndex(idx);
  };

  const renderedRows: ReactNode[] = [];
  let currentSectionKey: string | null = null;
  items.forEach((item, idx) => {
    if (item.dimmed && item.sectionKey) {
      if (item.sectionKey !== currentSectionKey) {
        renderedRows.push(
          <li
            key={`divider-${item.sectionKey}-${idx}`}
            role="presentation"
            className="mfbe-ml-section-divider"
            data-testid={`${testIdPrefix}-divider-${item.sectionKey}`}
            data-section-role={item.sectionKey}
            onMouseDown={keepFocus}
          >
            <span className="mfbe-ml-section-divider-label">
              {item.sectionLabel ?? item.sectionKey}
            </span>
          </li>,
        );
        currentSectionKey = item.sectionKey;
      }
    } else if (!item.dimmed) {
      currentSectionKey = null;
    }

    const isHighlighted = idx === activeIndex;
    const markClass =
      item.highlight && item.highlight !== 'none' ? ` is-mark-${item.highlight}` : '';
    const secondaryClass = item.dimmed ? ' is-secondary-role' : '';
    const trimmedShortDesc =
      typeof item.shortDescription === 'string' ? item.shortDescription.trim() : '';
    renderedRows.push(
      <li
        {...tip(t('tip.settings.maximaLookup.pickItem'))}
        key={`${item.id}-${item.sectionKey ?? 'primary'}-${idx}`}
        role="option"
        aria-selected={isHighlighted}
        className={`mfbe-ml-item${isHighlighted ? ' is-active' : ''}${secondaryClass}${markClass}`}
        data-testid={`${testIdPrefix}-item-${item.id}`}
        data-section-role={item.sectionKey ?? ''}
        data-dimmed={item.dimmed ? 'true' : 'false'}
        data-item-index={idx}
        data-highlight={item.highlight ?? 'none'}
        onMouseEnter={(event) => handlePointerOption(idx, event)}
        onMouseMove={(event) => handlePointerOption(idx, event)}
        onClick={() => onPick(item)}
      >
        <div className="mfbe-ml-item-main">
          <span className="mfbe-ml-item-title">{item.title}</span>
          {trimmedShortDesc.length > 0 && (
            <span
              className="mfbe-ml-item-short-desc"
              data-testid={`${testIdPrefix}-item-short-desc-${item.id}`}
            >
              {` (${trimmedShortDesc})`}
            </span>
          )}
          {item.inlineHint !== undefined && item.inlineHint !== null && (
            <span
              className="mfbe-ml-item-inline-hint"
              data-testid={`${testIdPrefix}-item-hint-${item.id}`}
            >
              {item.inlineHint}
            </span>
          )}
          <span className="mfbe-ml-item-id">[{item.id}]</span>
          {item.meta && <span className="mfbe-ml-item-meta">{item.meta}</span>}
          {item.subtitle !== undefined && item.subtitle !== null && item.subtitle !== '' && (
            <div className="mfbe-ml-item-subtitle">{item.subtitle}</div>
          )}
        </div>
        {item.url && (
          <span
            className="mfbe-ml-item-link"
            onClick={(e) => e.stopPropagation()}
            onMouseDown={keepFocus}
          >
            <ExternalLink url={item.url} rpc={rpc} testId={`${testIdPrefix}-item-link-${item.id}`}>
              {t('maximaLibrary.lookup.openOnSiteShort')}
            </ExternalLink>
          </span>
        )}
      </li>,
    );
  });

  const hasExactTotals =
    typeof totalPages === 'number' && Number.isInteger(totalPages) && totalPages >= 0;
  const showPager =
    !loading &&
    !errorMessage &&
    !typeToSearchPrompt &&
    !disambiguationPrompt &&
    items.length > 0 &&
    (hasExactTotals ? totalPages > 1 : page > 0 || hasMore);

  return (
    <div
      className="mfbe-ml-dropdown"
      data-testid={`${testIdPrefix}-dropdown`}
      onMouseDown={keepFocus}
    >
      {tabs && tabs.length > 1 && (
        <div className="mfbe-ml-dropdown-tabs" role="tablist" data-testid={`${testIdPrefix}-tabs`}>
          {tabs.map((tab) => {
            const active = tab.id === activeTabId;
            return (
              <button
                {...tip(t('tip.settings.maximaLookup.tab', { tab: tab.label }))}
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                className={`mfbe-ml-tab${active ? ' is-active' : ''}`}
                data-testid={`${testIdPrefix}-tab-${tab.id}`}
                onClick={() => onSelectTab?.(tab.id)}
              >
                {tab.label}
              </button>
            );
          })}
        </div>
      )}

      {disambiguationPrompt && (
        <div
          className="mfbe-ml-dropdown-notice is-advisory"
          data-testid={`${testIdPrefix}-disambiguation`}
        >
          {t('maximaLibrary.lookup.pickOnePrompt')}
        </div>
      )}

      {errorMessage ? (
        <div className="mfbe-ml-dropdown-status is-error" data-testid={`${testIdPrefix}-error`}>
          {errorMessage}
        </div>
      ) : loading ? (
        <div className="mfbe-ml-dropdown-status" data-testid={`${testIdPrefix}-loading`}>
          {t('maximaLibrary.lookup.searching')}
        </div>
      ) : typeToSearchPrompt ? (
        <div className="mfbe-ml-dropdown-status" data-testid={`${testIdPrefix}-type-prompt`}>
          {t('maximaLibrary.lookup.typeToSearch')}
        </div>
      ) : items.length === 0 ? (
        <div className="mfbe-ml-dropdown-status" data-testid={`${testIdPrefix}-empty`}>
          {t('maximaLibrary.lookup.noMatches')}
        </div>
      ) : (
        <ul
          ref={listRef}
          className="mfbe-ml-dropdown-list"
          role="listbox"
          data-testid={`${testIdPrefix}-list`}
        >
          {renderedRows}
        </ul>
      )}

      <div className="mfbe-ml-dropdown-footer">
        {showPager && (
          <div className="mfbe-ml-pager">
            <button
              {...tip(t('tip.settings.maximaLookup.prevPage'))}
              type="button"
              className="mfbe-ml-btn"
              disabled={loading || page <= 0}
              data-testid={`${testIdPrefix}-prev`}
              onClick={onPrevPage}
            >
              {t('maximaLibrary.lookup.prevPage')}
            </button>
            <span className="mfbe-ml-page-label" data-testid={`${testIdPrefix}-page`}>
              {hasExactTotals
                ? t('maximaLibrary.lookup.pageOfTotal', { page: page + 1, totalPages })
                : t('maximaLibrary.lookup.pageLabel', { page: page + 1 })}
            </span>
            <button
              {...tip(t('tip.settings.maximaLookup.nextPage'))}
              type="button"
              className="mfbe-ml-btn"
              disabled={loading || !hasMore}
              data-testid={`${testIdPrefix}-next`}
              onClick={onNextPage}
            >
              {t('maximaLibrary.lookup.nextPage')}
            </button>
          </div>
        )}
        <button
          {...tip(t('tip.settings.maximaLookup.close'))}
          type="button"
          className="mfbe-ml-btn mfbe-ml-close-btn"
          data-testid={`${testIdPrefix}-close`}
          onClick={onClose}
        >
          {t('maximaLibrary.lookup.close')}
        </button>
      </div>
    </div>
  );
}
