/**
 * Auto-Analyze Layout existing-areas conflict confirmation dialog
 * (feature 025, T068; FR-013a).
 *
 * Lives exclusively inside the lazy `ocr-editor` chunk (`src/views/ocr/`). Displayed whenever one
 * or more targeted pages already contain areas, offering **Replace existing areas** selected by
 * default (with explicit warning that all existing areas and recognized/edited text on targeted
 * pages will be cleared), **Skip pages with existing areas**, or **Cancel**.
 */

import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { tip } from '@/app/tooltips';
import { Dialog, type DialogButton } from '@/dialogs/Dialog';

import './ocrWorkspace.css';

export type OcrAnalyzeConflictChoice = 'replace' | 'skip' | 'cancel';

export interface OcrAutoAnalyzeConflictDialogProps {
  conflictPageCount: number;
  onResolve: (choice: OcrAnalyzeConflictChoice) => void;
}

export function OcrAutoAnalyzeConflictDialog({
  conflictPageCount,
  onResolve,
}: OcrAutoAnalyzeConflictDialogProps) {
  const { t } = useTranslation();
  const [mode, setMode] = useState<'replace' | 'skip'>('replace');

  const buttons: DialogButton[] = [
    {
      id: 'proceed',
      testId: 'ocr-analyze-conflict-proceed',
      label: t('ocrEditor.autoAnalyzeConflict.proceed'),
      title: t('tip.ocrEditor.analyze'),
      onClick: () => onResolve(mode),
    },
    {
      id: 'cancel',
      testId: 'ocr-analyze-conflict-cancel',
      label: t('ocrEditor.autoAnalyzeConflict.cancel'),
      title: t('ocrEditor.autoAnalyzeConflict.cancel'),
      onClick: () => onResolve('cancel'),
    },
  ];

  return (
    <Dialog
      title={t('ocrEditor.autoAnalyzeConflict.caption')}
      buttons={buttons}
      defaultButtonId="proceed"
      cancelButtonId="cancel"
      testId="ocr-analyze-conflict-dialog"
      closeLabel={t('dialog.buttons.close')}
      className="mfbe-ocr-modal-dialog"
    >
      <p className="mfbe-ocr-dialog-lead" data-testid="ocr-analyze-conflict-message">
        {t('ocrEditor.autoAnalyzeConflict.message', { count: conflictPageCount })}
      </p>

      <div className="mfbe-ocr-dialog-section">
        <label
          className="mfbe-ocr-radio-row mfbe-ocr-radio-row-warn"
          {...tip(t('tip.ocrEditor.scopeOption'))}
        >
          <input
            type="radio"
            name="ocr-analyze-conflict-mode"
            value="replace"
            checked={mode === 'replace'}
            data-testid="ocr-analyze-conflict-replace"
            {...tip(t('tip.ocrEditor.scopeOption'))}
            onChange={() => setMode('replace')}
          />
          <span>{t('ocrEditor.autoAnalyzeConflict.replace')}</span>
        </label>

        <label className="mfbe-ocr-radio-row" {...tip(t('tip.ocrEditor.scopeOption'))}>
          <input
            type="radio"
            name="ocr-analyze-conflict-mode"
            value="skip"
            checked={mode === 'skip'}
            data-testid="ocr-analyze-conflict-skip"
            {...tip(t('tip.ocrEditor.scopeOption'))}
            onChange={() => setMode('skip')}
          />
          <span>{t('ocrEditor.autoAnalyzeConflict.skip')}</span>
        </label>
      </div>
    </Dialog>
  );
}
