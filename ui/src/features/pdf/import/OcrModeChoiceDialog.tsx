/**
 * Feature 025 (T024, FR-002): interactive PDF import Automatic-vs-Manual OCR prompt.
 *
 * Lives inside the lazy `pdf-import` chunk (`src/features/pdf/import/`) so `pdf-import` never
 * statically imports `ocr-editor`. Shown once after Pass 1 only when interactive PDF import has
 * *Use OCR* checked and at least one page requires full-page OCR.
 */

import { useTranslation } from 'react-i18next';

import { Dialog, type DialogButton } from '@/dialogs/Dialog';

export type OcrModeChoice = 'auto' | 'manual' | 'cancel';

export interface OcrModeChoiceDialogProps {
  fileName: string;
  ocrPages: number;
  totalPages: number;
  onChoose: (choice: OcrModeChoice) => void;
}

export function OcrModeChoiceDialog({
  fileName,
  ocrPages,
  totalPages,
  onChoose,
}: OcrModeChoiceDialogProps) {
  const { t } = useTranslation();

  const buttons: DialogButton[] = [
    {
      id: 'auto',
      testId: 'ocr-choice-auto',
      label: t('ocrEditor.dialogs.choiceAutomatic'),
      title: t('tip.ocrEditor.choiceAutomatic'),
      onClick: () => onChoose('auto'),
    },
    {
      id: 'manual',
      testId: 'ocr-choice-manual',
      label: t('ocrEditor.dialogs.choiceManual'),
      title: t('tip.ocrEditor.choiceManual'),
      onClick: () => onChoose('manual'),
    },
    {
      id: 'cancel',
      testId: 'ocr-choice-cancel',
      label: t('ocrEditor.dialogs.choiceCancel'),
      title: t('ocrEditor.dialogs.choiceCancel'),
      onClick: () => onChoose('cancel'),
    },
  ];

  return (
    <Dialog
      title={t('ocrEditor.dialogs.choiceCaption')}
      buttons={buttons}
      defaultButtonId="auto"
      cancelButtonId="cancel"
      testId="ocr-mode-choice-dialog"
      closeLabel={t('dialog.buttons.close')}
    >
      <p className="mfbe-inputdialog-prompt" data-testid="ocr-mode-choice-text">
        {t('ocrEditor.dialogs.choiceText', {
          name: fileName,
          ocrPages,
          totalPages,
        })}
      </p>
    </Dialog>
  );
}
