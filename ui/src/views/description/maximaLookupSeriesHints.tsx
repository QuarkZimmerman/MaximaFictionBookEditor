/**
 * Pure React builders for Maxima Library Lookup Service v2 series disambiguation hints and
 * publisher metadata tails in Description view autocomplete dropdowns (feature 032, FR-003..FR-007,
 * FR-011, data-model.md §1.2–§1.5 & §2.1).
 *
 * All dynamic strings render exclusively via React text nodes (never `innerHTML`) and embedded
 * entity links open through `ExternalLink` only when `isOpenableUrl` accepts the URL.
 */

import { Fragment, type ReactNode } from 'react';
import type { TFunction } from 'i18next';

import { ExternalLink } from '@/dialogs/ExternalLink';
import { isOpenableUrl } from '@/dialogs/externalUrl';
import type { RpcClient } from '@/rpc/client';
import type {
  MaximaAuthorSeriesItem,
  MaximaLinkedPublisher,
  MaximaPublisherSeriesItem,
  MaximaSeriesAncestor,
} from '@/rpc/types';

function renderInlineCatalogLink(
  label: string,
  url: string | undefined,
  rpc: RpcClient | null,
  testId: string,
): ReactNode {
  const trimmedUrl = typeof url === 'string' ? url.trim() : '';
  if (trimmedUrl.length > 0 && isOpenableUrl(trimmedUrl)) {
    return (
      <ExternalLink url={trimmedUrl} rpc={rpc} className="mfbe-ml-inline-link" testId={testId}>
        {label}
      </ExternalLink>
    );
  }
  return label;
}

function renderLinkedPublishers(
  publishers: readonly MaximaLinkedPublisher[],
  noteStyle: 'brackets' | 'parens',
  seriesId: number,
  rpc: RpcClient | null,
  testIdPrefix: string,
): ReactNode {
  return publishers.map((pub, idx) => {
    const label = pub.name.trim();
    const shortDesc = typeof pub.shortDescription === 'string' ? pub.shortDescription.trim() : '';
    return (
      <Fragment key={`pub-${pub.id}-${idx}`}>
        {idx > 0 ? ' | ' : null}
        {renderInlineCatalogLink(
          label,
          pub.url,
          rpc,
          `${testIdPrefix}-item-${seriesId}-publisher-${pub.id}`,
        )}
        {shortDesc.length > 0 ? (
          <span className="mfbe-ml-inline-note">
            {noteStyle === 'brackets' ? ` [${shortDesc}]` : ` (${shortDesc})`}
          </span>
        ) : null}
      </Fragment>
    );
  });
}

/**
 * Builds the unified single dimmed round-bracket hint displayed immediately after `<Series>` in
 * Author Series autocomplete (`0 books`, OR clickable top-3 authors with `[note]` + overflow, plus
 * clickable `root → … → parent` ancestor chain with legacy `parent.name` fallback).
 */
export function buildAuthorSeriesInlineHint(
  item: MaximaAuthorSeriesItem,
  rpc: RpcClient | null,
  testIdPrefix: string,
  t: TFunction,
): ReactNode | undefined {
  const sections: ReactNode[] = [];

  if (item.hasBooks === false) {
    sections.push(<span key="zero-books">{t('maximaLibrary.lookup.zeroBooks')}</span>);
  } else if (
    item.isDuplicateName === true &&
    Array.isArray(item.seriesAuthors) &&
    item.seriesAuthors.length > 0
  ) {
    const validAuthors = item.seriesAuthors
      .map((author) => {
        const displayName =
          typeof author?.displayName === 'string' ? author.displayName.trim() : '';
        const fallbackName = [author?.lastName, author?.firstName, author?.middleName]
          .map((part) => (typeof part === 'string' ? part.trim() : ''))
          .filter((part) => part.length > 0)
          .join(' ');
        const label = displayName || fallbackName;
        if (!label) return null;
        return {
          id: author.id,
          label,
          shortDesc:
            typeof author.shortDescription === 'string' ? author.shortDescription.trim() : '',
          url: author.url,
        };
      })
      .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
      .slice(0, 3);

    if (validAuthors.length > 0) {
      const totalAuthors =
        typeof item.totalAuthorCount === 'number' &&
        Number.isInteger(item.totalAuthorCount) &&
        item.totalAuthorCount > 0
          ? item.totalAuthorCount
          : 0;
      const remaining = totalAuthors > validAuthors.length ? totalAuthors - validAuthors.length : 0;
      sections.push(
        <Fragment key="authors">
          {validAuthors.map((author, idx) => (
            <Fragment key={`author-${author.id}-${idx}`}>
              {idx > 0 ? '; ' : null}
              {renderInlineCatalogLink(
                author.label,
                author.url,
                rpc,
                `${testIdPrefix}-item-${item.id}-author-${author.id}`,
              )}
              {author.shortDesc.length > 0 ? (
                <span className="mfbe-ml-inline-note">{` [${author.shortDesc}]`}</span>
              ) : null}
            </Fragment>
          ))}
          {remaining > 0
            ? `; ${t('maximaLibrary.lookup.seriesAuthorsMore', { count: remaining })}`
            : null}
        </Fragment>,
      );
    }
  }

  let ancestors: MaximaSeriesAncestor[] = [];
  if (Array.isArray(item.ancestors)) {
    ancestors = item.ancestors.filter(
      (anc): anc is MaximaSeriesAncestor =>
        Boolean(anc) && typeof anc.name === 'string' && anc.name.trim().length > 0,
    );
  }
  if (
    ancestors.length === 0 &&
    item.parent &&
    typeof item.parent.name === 'string' &&
    item.parent.name.trim().length > 0
  ) {
    ancestors = [{ id: item.parent.id, name: item.parent.name.trim() }];
  }

  if (ancestors.length > 0) {
    sections.push(
      <Fragment key="ancestors">
        {t('maximaLibrary.lookup.subseriesInPrefix')}{' '}
        {ancestors.map((anc, idx) => (
          <Fragment key={`ancestor-${anc.id}-${idx}`}>
            {idx > 0 ? ' → ' : null}
            {renderInlineCatalogLink(
              anc.name.trim(),
              anc.url,
              rpc,
              `${testIdPrefix}-item-${item.id}-ancestor-${anc.id}`,
            )}
          </Fragment>
        ))}
      </Fragment>,
    );
  }

  if (sections.length === 0) return undefined;

  return (
    <>
      {' ('}
      {sections.map((section, idx) => (
        <Fragment key={idx}>
          {idx > 0 ? '; ' : null}
          {section}
        </Fragment>
      ))}
      {')'}
    </>
  );
}

export interface PublisherSeriesClassification {
  linkedPubs: MaximaLinkedPublisher[];
  hasLinked: boolean;
  unlinkedText: string;
  hasUnlinked: boolean;
  isDuplicate: boolean;
  isEmpty: boolean;
}

/**
 * Classifies a publisher series item's publisher linkage, legacy text, duplicate status, and
 * visible-book presence (`data-model.md` §2.1).
 */
export function classifyPublisherSeries(
  item: MaximaPublisherSeriesItem,
): PublisherSeriesClassification {
  const linkedPubs = Array.isArray(item.publishers)
    ? item.publishers.filter(
        (pub): pub is MaximaLinkedPublisher =>
          Boolean(pub) && typeof pub.name === 'string' && pub.name.trim().length > 0,
      )
    : [];
  const hasLinked = linkedPubs.length > 0;
  const unlinkedText =
    !hasLinked && item.unset !== true && typeof item.text === 'string' ? item.text.trim() : '';
  return {
    linkedPubs,
    hasLinked,
    unlinkedText,
    hasUnlinked: unlinkedText.length > 0,
    isDuplicate: item.isDuplicateName === true,
    isEmpty: item.hasBooks === false,
  };
}

/**
 * Builds the inline single-bracket hint and optional second-line `Publisher:` metadata tail for a
 * Publisher Series suggestion row across all 12 classification states (`data-model.md` §2.1).
 */
export function buildPublisherSeriesHints(
  item: MaximaPublisherSeriesItem,
  rpc: RpcClient | null,
  testIdPrefix: string,
  t: TFunction,
): { inlineHint?: ReactNode; subtitle?: ReactNode } {
  const info = classifyPublisherSeries(item);

  const bracketParts: ReactNode[] = [];
  if (info.isDuplicate) {
    if (info.hasLinked) {
      bracketParts.push(
        <Fragment key="pubs">
          {renderLinkedPublishers(info.linkedPubs, 'brackets', item.id, rpc, testIdPrefix)}
        </Fragment>,
      );
    } else if (info.hasUnlinked) {
      bracketParts.push(<Fragment key="legacy">{`${info.unlinkedText}?`}</Fragment>);
    }
    if (info.isEmpty) {
      bracketParts.push(<Fragment key="empty">{t('maximaLibrary.lookup.zeroBooks')}</Fragment>);
    }
  } else if (info.isEmpty) {
    bracketParts.push(<Fragment key="empty">{t('maximaLibrary.lookup.zeroBooks')}</Fragment>);
  }

  const inlineHint =
    bracketParts.length > 0 ? (
      <>
        {' ('}
        {bracketParts.map((part, idx) => (
          <Fragment key={idx}>
            {idx > 0 ? ', ' : null}
            {part}
          </Fragment>
        ))}
        {')'}
      </>
    ) : undefined;

  const publisherInBrackets = info.isDuplicate && (info.hasLinked || info.hasUnlinked);
  let subtitle: ReactNode | undefined;
  if (!publisherInBrackets && (info.hasLinked || info.hasUnlinked)) {
    subtitle = (
      <>
        {t('maximaLibrary.lookup.publisherPrefix')}{' '}
        {info.hasLinked
          ? renderLinkedPublishers(info.linkedPubs, 'parens', item.id, rpc, testIdPrefix)
          : `${info.unlinkedText}?`}
      </>
    );
  }

  return { inlineHint, subtitle };
}
