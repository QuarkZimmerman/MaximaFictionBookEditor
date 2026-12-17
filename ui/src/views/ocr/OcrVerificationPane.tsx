/**
 * Docked, collapsible **Verification Pane** for Manual OCR Editor mode
 * (feature 025, T040 & T041; FR-021, FR-023).
 *
 * Lives exclusively inside the lazy `ocr-editor` chunk (`src/views/ocr/`). Lists all `Text` and
 * `Notes` areas of the active page in ascending reading order with numbered headers, status and
 * missing-language-pack badges, single-area Recognize / Extract Embedded Text buttons, editable
 * plain-text textarea fields with synchronized low-confidence (`conf < 75`) highlight
 * backdrops, bi-directional area focus sync with `OcrPageView`, and cross-area/cross-page
 * **Next uncertain word** stepping.
 */

import { Fragment, useEffect, useMemo, useRef, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { useAppServices, useCommandContext } from '@/app/services';
import { tip } from '@/app/tooltips';
import { activeOcrPage, countOcrUncertainWords } from '@/features/ocr/ocrSessionModel';
import {
  editAreaRecognitionText,
  extractEmbeddedText,
  getLastUncertainFocus,
  jumpToNextUncertainWord,
  recognizeArea,
  selectArea,
  subscribeUncertainFocus,
  toggleVerificationDock,
  useInstalledOcrPacks,
  type OcrUncertainFocusTarget,
} from '@/features/ocr/workspace/ocrWorkspaceCommands';
import { isRunLocked, useAppState } from '@/model/store';
import type { OcrPageArea, OcrUncertainWord } from '@/rpc/types';

import './ocrWorkspace.css';

function renderHighlightedText(
  areaId: string,
  text: string,
  uncertainWords: readonly OcrUncertainWord[],
): ReactNode {
  if (!text) return '\u200B';
  const sorted = [...uncertainWords]
    .filter((w) => w.start >= 0 && w.end > w.start && w.start < text.length)
    .sort((a, b) => a.start - b.start);

  const nodes: ReactNode[] = [];
  let cursor = 0;
  let markIdx = 0;

  for (const word of sorted) {
    const start = Math.max(cursor, Math.min(text.length, word.start));
    const end = Math.max(start, Math.min(text.length, word.end));
    if (end <= start) continue;
    if (start > cursor) {
      nodes.push(<Fragment key={`t-${cursor}`}>{text.slice(cursor, start)}</Fragment>);
    }
    nodes.push(
      <mark
        key={`m-${markIdx}`}
        className="mfbe-ocr-uncertain-mark"
        data-testid={`ocr-uncertain-mark-${areaId}-${markIdx}`}
        data-start={start}
        data-end={end}
        data-conf={word.conf}
      >
        {text.slice(start, end)}
      </mark>,
    );
    markIdx += 1;
    cursor = end;
  }

  if (cursor < text.length) {
    nodes.push(<Fragment key={`t-${cursor}`}>{text.slice(cursor)}</Fragment>);
  }
  // Trailing zero-width space keeps backdrop line height aligned when text ends with a newline.
  if (text.endsWith('\n')) {
    nodes.push(<Fragment key="eof">{'\u200B'}</Fragment>);
  }
  return nodes;
}

interface VerificationCardProps {
  area: OcrPageArea;
  pageId: string;
  hasEmbeddedText: boolean;
  isSelected: boolean;
  langMissing: boolean;
  runLocked: boolean;
  registerCard: (areaId: string, el: HTMLDivElement | null) => void;
  registerTextarea: (areaId: string, el: HTMLTextAreaElement | null) => void;
}

function VerificationCard({
  area,
  pageId,
  hasEmbeddedText,
  isSelected,
  langMissing,
  runLocked,
  registerCard,
  registerTextarea,
}: VerificationCardProps) {
  const { t } = useTranslation();
  const services = useAppServices();
  const ctx = useCommandContext();
  const backdropRef = useRef<HTMLDivElement>(null);

  const text = area.recognition?.text ?? '';
  const uncertainWords = useMemo(
    () => area.recognition?.uncertainWords ?? [],
    [area.recognition?.uncertainWords],
  );
  const langLabel =
    !area.language || area.language === 'auto'
      ? t('ocrEditor.area.languageAuto')
      : langMissing
        ? t('ocrEditor.area.languageMissing', { code: area.language })
        : area.language;

  const highlighted = useMemo(
    () => renderHighlightedText(area.id, text, uncertainWords),
    [area.id, text, uncertainWords],
  );

  return (
    <div
      ref={(el) => registerCard(area.id, el)}
      className={`mfbe-ocr-verify-card${isSelected ? ' mfbe-ocr-verify-card-selected' : ''}`}
      data-testid={`ocr-verify-card-${area.id}`}
      data-area-id={area.id}
      data-selected={isSelected ? 'true' : 'false'}
      onMouseDown={() => selectArea(services.store, area.id)}
    >
      <div className="mfbe-ocr-verify-card-header">
        <div className="mfbe-ocr-verify-card-badges">
          <span className="mfbe-ocr-badge mfbe-ocr-badge-order">{area.order}</span>
          <span className="mfbe-ocr-badge mfbe-ocr-badge-type">
            {t(`ocrEditor.area.types.${area.type}`)}
          </span>
          {area.type === 'text' && area.sectionTitle ? (
            <span className="mfbe-ocr-badge mfbe-ocr-badge-section-title">
              {t('ocrEditor.area.sectionTitleBadge')}
            </span>
          ) : null}
          <span
            className={`mfbe-ocr-badge${langMissing ? ' mfbe-ocr-badge-warn' : ''}`}
            data-testid={`ocr-verify-lang-${area.id}`}
          >
            {langLabel}
          </span>
          {area.recognition?.userEdited ? (
            <span
              className="mfbe-ocr-badge mfbe-ocr-badge-edited"
              data-testid={`ocr-verify-edited-${area.id}`}
            >
              {t('ocrEditor.area.editedBadge')}
            </span>
          ) : null}
          {area.recognition?.stale ? (
            <span
              className="mfbe-ocr-badge mfbe-ocr-badge-stale"
              data-testid={`ocr-verify-stale-${area.id}`}
            >
              {t('ocrEditor.area.staleBadge')}
            </span>
          ) : null}
          {uncertainWords.length > 0 ? (
            <span
              className="mfbe-ocr-badge mfbe-ocr-badge-warn"
              data-testid={`ocr-verify-uncertain-${area.id}`}
            >
              {t('ocrEditor.verification.uncertainCount', { count: uncertainWords.length })}
            </span>
          ) : null}
        </div>

        <div className="mfbe-ocr-verify-card-actions">
          <button
            type="button"
            className="mfbe-ocr-tb-btn mfbe-ocr-tb-btn-compact"
            disabled={runLocked}
            data-testid={`ocr-verify-recognize-${area.id}`}
            {...tip(t('tip.ocrEditor.recognize'))}
            onClick={(event) => {
              event.stopPropagation();
              selectArea(services.store, area.id);
              void recognizeArea(ctx, pageId, area.id, { reRecognize: area.recognition !== null });
            }}
          >
            {t(
              area.recognition
                ? 'ocrEditor.area.context.reRecognize'
                : 'ocrEditor.verification.recognizeNow',
            )}
          </button>
          <button
            type="button"
            className="mfbe-ocr-tb-btn mfbe-ocr-tb-btn-compact"
            disabled={runLocked || !hasEmbeddedText}
            data-testid={`ocr-verify-extract-${area.id}`}
            {...tip(t('ocrEditor.area.context.extractEmbedded'))}
            onClick={(event) => {
              event.stopPropagation();
              selectArea(services.store, area.id);
              void extractEmbeddedText(ctx, pageId, area.id);
            }}
          >
            {t('ocrEditor.area.context.extractEmbedded')}
          </button>
        </div>
      </div>

      <div className="mfbe-ocr-verify-editor-wrap">
        <div
          ref={backdropRef}
          className="mfbe-ocr-verify-backdrop"
          aria-hidden="true"
          data-testid={`ocr-verify-backdrop-${area.id}`}
        >
          {highlighted}
        </div>
        <textarea
          ref={(el) => registerTextarea(area.id, el)}
          className="mfbe-ocr-verify-textarea"
          rows={Math.max(3, Math.min(10, text.split('\n').length + 1))}
          disabled={runLocked}
          value={text}
          placeholder={
            area.recognition
              ? t('ocrEditor.verification.textPlaceholder')
              : t('ocrEditor.verification.unrecognizedHint')
          }
          data-testid={`ocr-verify-textarea-${area.id}`}
          {...tip(t('tip.ocrEditor.verificationText'))}
          onFocus={() => selectArea(services.store, area.id)}
          onScroll={(event) => {
            if (backdropRef.current) {
              backdropRef.current.scrollTop = event.currentTarget.scrollTop;
              backdropRef.current.scrollLeft = event.currentTarget.scrollLeft;
            }
          }}
          onChange={(event) => editAreaRecognitionText(ctx, pageId, area.id, event.target.value)}
        />
      </div>
    </div>
  );
}

export function OcrVerificationPane() {
  const { t } = useTranslation();
  const services = useAppServices();
  const ctx = useCommandContext();
  const ocrState = useAppState((s) => s.ocrState, services.store);
  const runLocked = useAppState(isRunLocked, services.store);
  const installedPacks = useInstalledOcrPacks(services.rpc, services.store);

  const cardRefs = useRef(new Map<string, HTMLDivElement>());
  const textareaRefs = useRef(new Map<string, HTMLTextAreaElement>());
  const handledFocusSeqRef = useRef(0);

  const page = activeOcrPage(ocrState);
  const dock = ocrState?.verificationDock ?? 'hidden';
  const selectedAreaId = ocrState?.selectedAreaId ?? null;

  const installedCodeSet = useMemo(
    () => new Set(installedPacks.map((pack) => pack.code)),
    [installedPacks],
  );

  const textualAreas = useMemo(() => {
    if (!page) return [];
    return page.areas
      .filter((a) => a.type === 'text' || a.type === 'notes')
      .sort((a, b) => a.order - b.order);
  }, [page]);

  const pageUncertainTotal = useMemo(
    () => textualAreas.reduce((sum, a) => sum + (a.recognition?.uncertainWords.length ?? 0), 0),
    [textualAreas],
  );
  const projectUncertainTotal = useMemo(() => countOcrUncertainWords(ocrState), [ocrState]);

  // Sync selection from OcrPageView -> scroll corresponding card into view.
  useEffect(() => {
    if (!selectedAreaId) return;
    const card = cardRefs.current.get(selectedAreaId);
    if (card && typeof card.scrollIntoView === 'function') {
      card.scrollIntoView({ block: 'nearest' });
    }
  }, [selectedAreaId, page?.id]);

  // Apply Next Uncertain Word focus + text range selection whenever emitted.
  useEffect(() => {
    const applyFocus = (target: OcrUncertainFocusTarget | null) => {
      if (!target || !page || target.pageId !== page.id) return;
      if (target.seq === handledFocusSeqRef.current) return;
      handledFocusSeqRef.current = target.seq;
      const run = () => {
        const card = cardRefs.current.get(target.areaId);
        if (card && typeof card.scrollIntoView === 'function') {
          card.scrollIntoView({ block: 'nearest' });
        }
        const textarea = textareaRefs.current.get(target.areaId);
        if (textarea) {
          textarea.focus();
          const len = textarea.value.length;
          const start = Math.max(0, Math.min(len, target.start));
          const end = Math.max(start, Math.min(len, target.end));
          textarea.setSelectionRange(start, end);
        }
      };
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(run);
      } else {
        run();
      }
    };

    applyFocus(getLastUncertainFocus(services.store));
    return subscribeUncertainFocus(services.store, applyFocus);
  }, [page, services.store]);

  if (!ocrState || !page || dock === 'hidden') return null;

  const registerCard = (areaId: string, el: HTMLDivElement | null) => {
    if (el) cardRefs.current.set(areaId, el);
    else cardRefs.current.delete(areaId);
  };

  const registerTextarea = (areaId: string, el: HTMLTextAreaElement | null) => {
    if (el) textareaRefs.current.set(areaId, el);
    else textareaRefs.current.delete(areaId);
  };

  return (
    <aside
      className={`mfbe-ocr-verify-pane mfbe-ocr-verify-pane-${dock}`}
      aria-label={t('ocrEditor.verification.title')}
      data-testid="ocr-verification-pane"
      data-dock={dock}
    >
      <div className="mfbe-ocr-verify-header">
        <div className="mfbe-ocr-verify-title-group">
          <span className="mfbe-ocr-verify-title">{t('ocrEditor.verification.title')}</span>
          {pageUncertainTotal > 0 ? (
            <span
              className="mfbe-ocr-pill mfbe-ocr-pill-transform"
              data-testid="ocr-verify-page-uncertain"
            >
              {t('ocrEditor.verification.uncertainCount', { count: pageUncertainTotal })}
            </span>
          ) : null}
        </div>

        <div className="mfbe-ocr-verify-controls">
          <button
            type="button"
            className="mfbe-ocr-tb-btn mfbe-ocr-tb-btn-compact"
            disabled={runLocked || projectUncertainTotal === 0}
            data-testid="ocr-next-uncertain"
            {...tip(
              projectUncertainTotal > 0
                ? t('tip.ocrEditor.nextUncertain')
                : `${t('tip.ocrEditor.nextUncertain')} ${t('ocrEditor.unavailable.noUncertainWords')}`,
            )}
            onClick={() => jumpToNextUncertainWord(ctx)}
          >
            {t('ocrEditor.verification.nextUncertain')}
          </button>
          <div
            className="mfbe-ocr-segmented"
            role="group"
            aria-label={t('ocrEditor.verification.title')}
          >
            <button
              type="button"
              className={`mfbe-ocr-seg-btn${dock === 'side' ? ' mfbe-ocr-seg-btn-active' : ''}`}
              aria-pressed={dock === 'side'}
              data-testid="ocr-dock-side"
              {...tip(t('tip.ocrEditor.dockSide'))}
              onClick={() => toggleVerificationDock(services.store, 'side')}
            >
              {t('ocrEditor.verification.dockSide')}
            </button>
            <button
              type="button"
              className={`mfbe-ocr-seg-btn${dock === 'bottom' ? ' mfbe-ocr-seg-btn-active' : ''}`}
              aria-pressed={dock === 'bottom'}
              data-testid="ocr-dock-bottom"
              {...tip(t('tip.ocrEditor.dockBottom'))}
              onClick={() => toggleVerificationDock(services.store, 'bottom')}
            >
              {t('ocrEditor.verification.dockBottom')}
            </button>
            <button
              type="button"
              className="mfbe-ocr-seg-btn"
              data-testid="ocr-dock-hide"
              {...tip(t('tip.ocrEditor.dockHide'))}
              onClick={() => toggleVerificationDock(services.store, 'hidden')}
            >
              {t('ocrEditor.verification.dockHide')}
            </button>
          </div>
        </div>
      </div>

      <div className="mfbe-ocr-verify-body" data-testid="ocr-verify-body">
        {textualAreas.length === 0 ? (
          <p className="mfbe-ocr-muted-hint" data-testid="ocr-verify-empty">
            {t('ocrEditor.verification.emptyNoAreas')}
          </p>
        ) : (
          textualAreas.map((area) => {
            const langMissing =
              area.language !== '' &&
              area.language !== 'auto' &&
              installedPacks.length > 0 &&
              !installedCodeSet.has(area.language);
            return (
              <VerificationCard
                key={area.id}
                area={area}
                pageId={page.id}
                hasEmbeddedText={page.hasEmbeddedText}
                isSelected={area.id === selectedAreaId}
                langMissing={langMissing}
                runLocked={runLocked}
                registerCard={registerCard}
                registerTextarea={registerTextarea}
              />
            );
          })
        )}
      </div>
    </aside>
  );
}

export default OcrVerificationPane;
