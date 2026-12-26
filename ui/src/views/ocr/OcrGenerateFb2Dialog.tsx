/**
 * Compact **Generate FB2** summary and cross-page assembly options dialog
 * (feature 025, T053; FR-026, FR-027).
 *
 * Lives exclusively inside the lazy `ocr-editor` chunk (`src/views/ocr/`). Displays included
 * pages, Text / Notes / Image counts, remaining unrecognized areas, Cover status, and persistent
 * `rejoinHyphens` / `mergeParagraphs` toggles backed by `settings.ocrEditor.*`.
 */

import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { tip } from '@/app/tooltips';
import { Dialog, type DialogButton } from '@/dialogs/Dialog';
import { summarizeOcrProjectForGenerate } from '@/features/ocr/workspace/ocrTemplatesHelper';
import type { OcrProjectDocument } from '@/rpc/types';

import './ocrWorkspace.css';

export interface OcrGenerateFb2DialogResult {
  rejoinHyphens: boolean;
  mergeParagraphs: boolean;
  linkSuperscriptNotes: boolean;
}

export interface OcrGenerateFb2DialogProps {
  project: OcrProjectDocument;
  initialRejoinHyphens: boolean;
  initialMergeParagraphs: boolean;
  initialLinkSuperscriptNotes?: boolean;
  onResolve: (result: OcrGenerateFb2DialogResult | null) => void;
}

export function OcrGenerateFb2Dialog({
  project,
  initialRejoinHyphens,
  initialMergeParagraphs,
  initialLinkSuperscriptNotes = true,
  onResolve,
}: OcrGenerateFb2DialogProps) {
  const { t } = useTranslation();
  const [rejoinHyphens, setRejoinHyphens] = useState(initialRejoinHyphens);
  const [mergeParagraphs, setMergeParagraphs] = useState(initialMergeParagraphs);
  const [linkSuperscriptNotes, setLinkSuperscriptNotes] = useState(initialLinkSuperscriptNotes);

  const summary = useMemo(() => summarizeOcrProjectForGenerate(project), [project]);

  const coverLabel = useMemo(() => {
    if (!summary.coverKind || summary.coverPageNumber === null) {
      return t('ocrEditor.generateDialog.summaryCoverNone');
    }
    const target = t(
      summary.coverKind === 'page'
        ? 'ocrEditor.coverPreview.fromPage'
        : 'ocrEditor.coverPreview.fromArea',
      { page: summary.coverPageNumber },
    );
    return t('ocrEditor.generateDialog.summaryCoverSet', { target });
  }, [summary.coverKind, summary.coverPageNumber, t]);

  const buttons: DialogButton[] = [
    {
      id: 'generate',
      testId: 'ocr-generate-confirm',
      label: t('ocrEditor.generateDialog.generate'),
      title: t('tip.ocrEditor.generate'),
      onClick: () => onResolve({ rejoinHyphens, mergeParagraphs, linkSuperscriptNotes }),
    },
    {
      id: 'cancel',
      testId: 'ocr-generate-cancel',
      label: t('ocrEditor.generateDialog.cancel'),
      title: t('ocrEditor.generateDialog.cancel'),
      onClick: () => onResolve(null),
    },
  ];

  return (
    <Dialog
      title={t('ocrEditor.generateDialog.caption')}
      buttons={buttons}
      defaultButtonId="generate"
      cancelButtonId="cancel"
      testId="ocr-generate-fb2-dialog"
      closeLabel={t('dialog.buttons.close')}
      className="mfbe-ocr-modal-dialog"
    >
      <ul className="mfbe-ocr-summary-list" data-testid="ocr-generate-summary">
        <li data-testid="ocr-generate-summary-pages">
          {t('ocrEditor.generateDialog.summaryPages', { count: summary.includedPages })}
        </li>
        <li data-testid="ocr-generate-summary-text">
          {t('ocrEditor.generateDialog.summaryTextAreas', {
            text: summary.textAreas,
            notes: summary.notesAreas,
          })}
        </li>
        <li data-testid="ocr-generate-summary-images">
          {t('ocrEditor.generateDialog.summaryImageAreas', { count: summary.imageAreas })}
        </li>
        <li data-testid="ocr-generate-summary-unrecognized">
          {t('ocrEditor.generateDialog.summaryUnrecognized', { count: summary.unrecognizedAreas })}
        </li>
        <li data-testid="ocr-generate-summary-cover">{coverLabel}</li>
      </ul>

      <div className="mfbe-ocr-dialog-section mfbe-ocr-dialog-divider">
        <label className="mfbe-ocr-checkbox-row" {...tip(t('tip.ocrEditor.generateOption'))}>
          <input
            type="checkbox"
            checked={rejoinHyphens}
            data-testid="ocr-generate-rejoin-hyphens"
            {...tip(t('tip.ocrEditor.generateOption'))}
            onChange={(event) => setRejoinHyphens(event.target.checked)}
          />
          <span>{t('ocrEditor.generateDialog.rejoinHyphens')}</span>
        </label>

        <label className="mfbe-ocr-checkbox-row" {...tip(t('tip.ocrEditor.generateOption'))}>
          <input
            type="checkbox"
            checked={mergeParagraphs}
            data-testid="ocr-generate-merge-paragraphs"
            {...tip(t('tip.ocrEditor.generateOption'))}
            onChange={(event) => setMergeParagraphs(event.target.checked)}
          />
          <span>{t('ocrEditor.generateDialog.mergeParagraphs')}</span>
        </label>

        <label
          className="mfbe-ocr-checkbox-row"
          {...tip(t('tip.ocrEditor.linkSuperscriptNotes'))}
        >
          <input
            type="checkbox"
            checked={linkSuperscriptNotes}
            data-testid="ocr-generate-link-superscript-notes"
            {...tip(t('tip.ocrEditor.linkSuperscriptNotes'))}
            onChange={(event) => setLinkSuperscriptNotes(event.target.checked)}
          />
          <span>{t('ocrEditor.generateDialog.linkSuperscriptNotes')}</span>
        </label>
      </div>
    </Dialog>
  );
}

export type OcrEmptyProjectChoice = 'autoAnalyze' | 'cancel';

/**
 * Empty-project guard modal shown when Generate FB2 finds zero content areas across included
 * pages (FR-027, T054). Exposes stable `data-testid="ocr-empty-auto-analyze"` for E2E tests.
 */
export function OcrEmptyProjectDialog({
  onResolve,
}: {
  onResolve: (choice: OcrEmptyProjectChoice) => void;
}) {
  const { t } = useTranslation();
  const buttons: DialogButton[] = [
    {
      id: 'autoAnalyze',
      testId: 'ocr-empty-auto-analyze',
      label: t('ocrEditor.dialogs.emptyProjectAuto'),
      title: t('tip.ocrEditor.analyze'),
      onClick: () => onResolve('autoAnalyze'),
    },
    {
      id: 'cancel',
      testId: 'ocr-empty-cancel',
      label: t('ocrEditor.dialogs.choiceCancel'),
      title: t('ocrEditor.dialogs.choiceCancel'),
      onClick: () => onResolve('cancel'),
    },
  ];
  return (
    <Dialog
      title={t('ocrEditor.dialogs.emptyProjectCaption')}
      buttons={buttons}
      defaultButtonId="autoAnalyze"
      cancelButtonId="cancel"
      testId="ocr-empty-project-dialog"
      closeLabel={t('dialog.buttons.close')}
      className="mfbe-ocr-modal-dialog"
    >
      <p className="mfbe-ocr-dialog-lead" data-testid="ocr-empty-project-text">
        {t('ocrEditor.dialogs.emptyProjectText')}
      </p>
    </Dialog>
  );
}
