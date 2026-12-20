/**
 * Modeless **Scan Cleanup Filters** popover/panel for Manual OCR Editor mode
 * (feature 025, T068 & T069; FR-020a).
 *
 * Lives exclusively inside the lazy `ocr-editor` chunk (`src/views/ocr/`). Exposes non-destructive
 * toggles and sliders for Background normalization, Despeckle, Brightness (`-50..+50`), Contrast
 * (`-50..+50`), Invert, Sauvola Adaptive Binarization + Threshold (`-50..+50`), Stroke Weight
 * (`-2..+2`), Apply to Scope, and Reset Cleanup.
 */

import { useTranslation } from 'react-i18next';

import { useAppServices } from '@/app/services';
import { tip } from '@/app/tooltips';
import { Dialog, type DialogButton } from '@/dialogs/Dialog';
import { activeOcrPage } from '@/features/ocr/ocrSessionModel';
import { isRunLocked, useAppState } from '@/model/store';
import type { OcrScanCleanup } from '@/rpc/types';

import './ocrWorkspace.css';

export interface OcrScanCleanupPopoverProps {
  onChangeCleanup: (pageId: string, patch: Partial<OcrScanCleanup>, immediate: boolean) => void;
  onResetCleanup: (pageId: string) => void;
  onApplyToScope: (cleanup: OcrScanCleanup) => void;
  onClose: () => void;
}

export function OcrScanCleanupPopover({
  onChangeCleanup,
  onResetCleanup,
  onApplyToScope,
  onClose,
}: OcrScanCleanupPopoverProps) {
  const { t } = useTranslation();
  const services = useAppServices();
  const ocrState = useAppState((s) => s.ocrState, services.store);
  const runLocked = useAppState(isRunLocked, services.store);
  const page = activeOcrPage(ocrState);

  const buttons: DialogButton[] = [
    {
      id: 'applyScope',
      testId: 'ocr-cleanup-apply-scope',
      label: t('ocrEditor.cleanupPopover.applyScope'),
      title: t('tip.ocrEditor.scopeOption'),
      disabled: runLocked || !page,
      onClick: () => {
        if (page) onApplyToScope(page.cleanup);
      },
    },
    {
      id: 'reset',
      testId: 'ocr-cleanup-reset',
      label: t('ocrEditor.cleanupPopover.reset'),
      title: t('tip.ocrEditor.cleanup'),
      disabled: runLocked || !page,
      onClick: () => {
        if (page) onResetCleanup(page.id);
      },
    },
    {
      id: 'close',
      testId: 'ocr-cleanup-close',
      label: t('ocrEditor.cleanupPopover.close'),
      title: t('ocrEditor.cleanupPopover.close'),
      onClick: onClose,
    },
  ];

  const cleanup = page?.cleanup ?? {
    backgroundNorm: false,
    despeckle: false,
    brightness: 0,
    contrast: 0,
    invert: false,
    adaptiveBinarize: false,
    binarizeThreshold: 0,
    strokeWeight: 0,
  };
  const adaptiveBinarize = Boolean(cleanup.adaptiveBinarize);
  const binarizeThreshold = cleanup.binarizeThreshold ?? 0;
  const strokeWeight = cleanup.strokeWeight ?? 0;
  const strokeWeightLabel =
    strokeWeight < 0
      ? t('ocrEditor.cleanupPopover.strokeWeightThinVal', { value: strokeWeight })
      : strokeWeight > 0
        ? t('ocrEditor.cleanupPopover.strokeWeightThickenVal', { value: `+${strokeWeight}` })
        : t('ocrEditor.cleanupPopover.strokeWeightNormalVal');

  return (
    <Dialog
      title={t('ocrEditor.cleanupPopover.title')}
      buttons={buttons}
      defaultButtonId="close"
      cancelButtonId="close"
      modeless
      testId="ocr-scan-cleanup-popover"
      closeLabel={t('dialog.buttons.close')}
      className="mfbe-ocr-cleanup-dialog"
    >
      <div className="mfbe-ocr-dialog-section">
        <label className="mfbe-ocr-checkbox-row" {...tip(t('tip.ocrEditor.cleanupToggle'))}>
          <input
            type="checkbox"
            disabled={runLocked || !page}
            checked={cleanup.backgroundNorm}
            data-testid="ocr-cleanup-bg-norm"
            {...tip(t('tip.ocrEditor.cleanupToggle'))}
            onChange={(event) => {
              if (page) onChangeCleanup(page.id, { backgroundNorm: event.target.checked }, true);
            }}
          />
          <span>{t('ocrEditor.cleanupPopover.backgroundNorm')}</span>
        </label>

        <label className="mfbe-ocr-checkbox-row" {...tip(t('tip.ocrEditor.cleanupToggle'))}>
          <input
            type="checkbox"
            disabled={runLocked || !page}
            checked={cleanup.despeckle}
            data-testid="ocr-cleanup-despeckle"
            {...tip(t('tip.ocrEditor.cleanupToggle'))}
            onChange={(event) => {
              if (page) onChangeCleanup(page.id, { despeckle: event.target.checked }, true);
            }}
          />
          <span>{t('ocrEditor.cleanupPopover.despeckle')}</span>
        </label>

        <label className="mfbe-ocr-checkbox-row" {...tip(t('tip.ocrEditor.cleanupToggle'))}>
          <input
            type="checkbox"
            disabled={runLocked || !page}
            checked={cleanup.invert}
            data-testid="ocr-cleanup-invert"
            {...tip(t('tip.ocrEditor.cleanupToggle'))}
            onChange={(event) => {
              if (page) onChangeCleanup(page.id, { invert: event.target.checked }, true);
            }}
          />
          <span>{t('ocrEditor.cleanupPopover.invert')}</span>
        </label>
      </div>

      <div className="mfbe-ocr-dialog-section mfbe-ocr-dialog-divider">
        <label className="mfbe-ocr-slider-row" {...tip(t('tip.ocrEditor.cleanupSlider'))}>
          <span className="mfbe-ocr-slider-header">
            <span>{t('ocrEditor.cleanupPopover.brightness')}</span>
            <span className="mfbe-ocr-slider-value" data-testid="ocr-cleanup-brightness-val">
              {cleanup.brightness}
            </span>
          </span>
          <input
            type="range"
            min={-50}
            max={50}
            step={1}
            disabled={runLocked || !page}
            value={cleanup.brightness}
            data-testid="ocr-cleanup-brightness"
            {...tip(t('tip.ocrEditor.cleanupSlider'))}
            onChange={(event) => {
              if (page) {
                onChangeCleanup(page.id, { brightness: Number(event.target.value) }, false);
              }
            }}
          />
        </label>

        <label className="mfbe-ocr-slider-row" {...tip(t('tip.ocrEditor.cleanupSlider'))}>
          <span className="mfbe-ocr-slider-header">
            <span>{t('ocrEditor.cleanupPopover.contrast')}</span>
            <span className="mfbe-ocr-slider-value" data-testid="ocr-cleanup-contrast-val">
              {cleanup.contrast}
            </span>
          </span>
          <input
            type="range"
            min={-50}
            max={50}
            step={1}
            disabled={runLocked || !page}
            value={cleanup.contrast}
            data-testid="ocr-cleanup-contrast"
            {...tip(t('tip.ocrEditor.cleanupSlider'))}
            onChange={(event) => {
              if (page) {
                onChangeCleanup(page.id, { contrast: Number(event.target.value) }, false);
              }
            }}
          />
        </label>
      </div>

      <div className="mfbe-ocr-dialog-section mfbe-ocr-dialog-divider">
        <label
          className="mfbe-ocr-checkbox-row"
          {...tip(t('tip.ocrEditor.cleanupAdaptiveBinarize'))}
        >
          <input
            type="checkbox"
            disabled={runLocked || !page}
            checked={adaptiveBinarize}
            data-testid="ocr-cleanup-adaptive-binarize"
            {...tip(t('tip.ocrEditor.cleanupAdaptiveBinarize'))}
            onChange={(event) => {
              if (page) {
                onChangeCleanup(page.id, { adaptiveBinarize: event.target.checked }, true);
              }
            }}
          />
          <span>{t('ocrEditor.cleanupPopover.adaptiveBinarize')}</span>
        </label>

        <label
          className={`mfbe-ocr-slider-row${!adaptiveBinarize ? ' mfbe-ocr-row-disabled' : ''}`}
          {...tip(t('tip.ocrEditor.cleanupBinarizeThreshold'))}
        >
          <span className="mfbe-ocr-slider-header">
            <span>{t('ocrEditor.cleanupPopover.binarizeThreshold')}</span>
            <span
              className="mfbe-ocr-slider-value"
              data-testid="ocr-cleanup-binarize-threshold-val"
            >
              {binarizeThreshold}
            </span>
          </span>
          <input
            type="range"
            min={-50}
            max={50}
            step={1}
            disabled={runLocked || !page || !adaptiveBinarize}
            value={binarizeThreshold}
            data-testid="ocr-cleanup-binarize-threshold"
            {...tip(t('tip.ocrEditor.cleanupBinarizeThreshold'))}
            onChange={(event) => {
              if (page) {
                onChangeCleanup(page.id, { binarizeThreshold: Number(event.target.value) }, false);
              }
            }}
          />
        </label>

        <label className="mfbe-ocr-slider-row" {...tip(t('tip.ocrEditor.cleanupStrokeWeight'))}>
          <span className="mfbe-ocr-slider-header">
            <span>{t('ocrEditor.cleanupPopover.strokeWeight')}</span>
            <span className="mfbe-ocr-slider-value" data-testid="ocr-cleanup-stroke-weight-val">
              {strokeWeightLabel}
            </span>
          </span>
          <input
            type="range"
            min={-2}
            max={2}
            step={1}
            disabled={runLocked || !page}
            value={strokeWeight}
            data-testid="ocr-cleanup-stroke-weight"
            {...tip(t('tip.ocrEditor.cleanupStrokeWeight'))}
            onChange={(event) => {
              if (page) {
                onChangeCleanup(page.id, { strokeWeight: Number(event.target.value) }, false);
              }
            }}
          />
          <span className="mfbe-ocr-slider-scale" aria-hidden="true">
            <span>{t('ocrEditor.cleanupPopover.strokeWeightThin')}</span>
            <span>{t('ocrEditor.cleanupPopover.strokeWeightNormal')}</span>
            <span>{t('ocrEditor.cleanupPopover.strokeWeightThicken')}</span>
          </span>
        </label>
      </div>
    </Dialog>
  );
}
