/**
 * Lightweight read-only cover preview shown inside Description -> Title Info while in Manual OCR
 * mode (feature 025, T029; FR-006, FR-014).
 *
 * Lives in the main bundle (`index-*.js`) and uses only static `ocrPreviewUrls.ts` + store state,
 * never importing the lazy `ocr-editor` workspace chunk.
 */

import { useTranslation } from 'react-i18next';

import { useAppServices } from '@/app/services';
import { ocrRenderUrl } from '@/features/ocr/ocrPreviewUrls';
import { useAppState } from '@/model/store';

import { EmptyHint, SubSection } from './fields';

export function OcrCoverPreview() {
  const { t } = useTranslation();
  const { store } = useAppServices();
  const ocrState = useAppState((s) => s.ocrState, store);
  const cover = ocrState?.project.cover ?? null;

  if (!ocrState || !cover) {
    return (
      <SubSection id="description-ocr-cover" title={t('ocrEditor.coverPreview.label')}>
        <div data-testid="ocr-cover-preview">
          <EmptyHint>
            <span data-testid="ocr-cover-preview-empty">{t('ocrEditor.coverPreview.none')}</span>
          </EmptyHint>
        </div>
      </SubSection>
    );
  }

  const pageIndex = ocrState.project.pages.findIndex((p) => p.id === cover.pageId);
  const page = pageIndex >= 0 ? ocrState.project.pages[pageIndex] : null;
  const pageNum = pageIndex >= 0 ? pageIndex + 1 : 1;
  const rev = ocrState.renderRevisionByPage[cover.pageId] ?? 0;
  const coverArea =
    cover.kind === 'area' && cover.areaId && page
      ? (page.areas.find((a) => a.id === cover.areaId) ?? null)
      : null;
  const applyCleanup =
    cover.kind === 'area' ? Boolean(coverArea?.applyPageCleanup) : Boolean(cover.applyPageCleanup);
  const url = ocrRenderUrl(ocrState.sessionId, cover.pageId, 'cover', rev, {
    cleanup: applyCleanup,
  });
  const sourceLabel =
    cover.kind === 'area'
      ? t('ocrEditor.coverPreview.fromArea', { page: pageNum })
      : t('ocrEditor.coverPreview.fromPage', { page: pageNum });

  return (
    <SubSection id="description-ocr-cover" title={t('ocrEditor.coverPreview.label')}>
      <div className="mfbe-desc-row mfbe-desc-cover" data-testid="ocr-cover-preview">
        <img
          className="mfbe-desc-thumb"
          src={url}
          alt={sourceLabel}
          draggable={false}
          data-testid="ocr-cover-preview-image"
        />
        <span data-testid="ocr-cover-preview-source">{sourceLabel}</span>
      </div>
    </SubSection>
  );
}
