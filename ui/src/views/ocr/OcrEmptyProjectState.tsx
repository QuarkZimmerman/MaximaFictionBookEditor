/**
 * Empty 0-page Manual OCR workspace call-to-action (feature 026, T020; FR-003; contracts/rpc-api.md §3.2).
 *
 * Displayed in `OcrPageView` whenever a newly created Manual OCR project has zero pages (e.g.
 * after cancelling the auto-opened Add Pages dialog or undoing the initial import).
 */

import { useTranslation } from 'react-i18next';

import { tip } from '@/app/tooltips';

import './ocrWorkspace.css';

export interface OcrEmptyProjectStateProps {
  disabled: boolean;
  onAddPages: () => void;
  onPasteClipboard: () => void;
}

export function OcrEmptyProjectState({
  disabled,
  onAddPages,
  onPasteClipboard,
}: OcrEmptyProjectStateProps) {
  const { t } = useTranslation();

  return (
    <div className="mfbe-ocr-empty-state" data-testid="ocr-empty-state">
      <div className="mfbe-ocr-empty-card">
        <h2 className="mfbe-ocr-empty-title">{t('ocrEditor.emptyState.title')}</h2>
        <p className="mfbe-ocr-empty-hint">{t('ocrEditor.emptyState.description')}</p>
        <div className="mfbe-ocr-empty-actions">
          <button
            type="button"
            className="mfbe-ocr-tb-btn mfbe-ocr-tb-btn-primary"
            data-testid="ocr-empty-add-pages"
            disabled={disabled}
            {...tip(t('tip.ocrEditor.addPages'))}
            onClick={onAddPages}
          >
            {t('ocrEditor.emptyState.addPages')}
          </button>
          <button
            type="button"
            className="mfbe-ocr-tb-btn"
            data-testid="ocr-empty-paste-clipboard"
            disabled={disabled}
            {...tip(t('tip.ocrEditor.insertPageClipboard'))}
            onClick={onPasteClipboard}
          >
            {t('ocrEditor.emptyState.pasteClipboard')}
          </button>
        </div>
      </div>
    </div>
  );
}
