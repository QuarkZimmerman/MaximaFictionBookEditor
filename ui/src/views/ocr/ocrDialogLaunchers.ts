/**
 * Imperative dialog and modeless popover launchers for Manual OCR Editor mode
 * (feature 025; mirrors `ui/src/dialogs/show.ts` so React component modules export only
 * components and stay Fast Refresh compatible).
 *
 * Lives exclusively inside the lazy `ocr-editor` chunk (`src/views/ocr/`).
 */

import { createElement } from 'react';

import type { Dialogs } from '@/dialogs/types';
import type { OcrProjectDocument } from '@/rpc/types';

import { OcrAccuracyDialog, type OcrAccuracyDialogProps } from './OcrAccuracyDialog';
import {
  OcrAddPagesDialog,
  type OcrAddPagesDialogOptions,
  type OcrAddPagesDialogResult,
} from './OcrAddPagesDialog';
import {
  OcrAutoAnalyzeConflictDialog,
  type OcrAnalyzeConflictChoice,
} from './OcrAutoAnalyzeConflictDialog';
import {
  OcrEmptyProjectDialog,
  OcrGenerateFb2Dialog,
  type OcrEmptyProjectChoice,
  type OcrGenerateFb2DialogResult,
} from './OcrGenerateFb2Dialog';
import { OcrFontTrainingDialog, type OcrFontTrainingDialogProps } from './OcrFontTrainingDialog';
import {
  OcrLanguagePackDialog,
  type OcrLanguagePackDialogOutcome,
  type OcrLanguagePackDialogProps,
} from './OcrLanguagePackDialog';
import {
  OcrMultiLanguageDialog,
  type OcrMultiLanguageDialogProps,
  type OcrMultiLanguageDialogResult,
} from './OcrMultiLanguageDialog';
import { OcrScanCleanupPopover, type OcrScanCleanupPopoverProps } from './OcrScanCleanupPopover';
import {
  OcrScopeDialog,
  type OcrScopeDialogOptions,
  type OcrScopeDialogResult,
} from './OcrScopeDialog';
import { OcrTemplatesDialog, type OcrTemplatesDialogProps } from './OcrTemplatesDialog';
import {
  OcrTrainedFontsDialog,
  type OcrTrainedFontsDialogProps,
  type OcrTrainedFontsDialogResult,
} from './OcrTrainedFontsDialog';

/** Opens the unified Add Pages modal dialog (folder, ZIP archive, or image/PDF files). */
export function showOcrAddPagesDialog(
  dialogs: Dialogs,
  options: OcrAddPagesDialogOptions,
): Promise<OcrAddPagesDialogResult | null> {
  return dialogs.openCustom<OcrAddPagesDialogResult | null>((close) =>
    createElement(OcrAddPagesDialog, { ...options, onResolve: close }),
  );
}

/** Opens the reusable modal Page Scope dialog and resolves to the chosen scope/options or `null`. */
export function showOcrScopeDialog(
  dialogs: Dialogs,
  options: OcrScopeDialogOptions,
): Promise<OcrScopeDialogResult | null> {
  return dialogs.openCustom<OcrScopeDialogResult | null>((close) =>
    createElement(OcrScopeDialog, { ...options, onResolve: close }),
  );
}

/** Opens the Auto-Analyze Layout existing-areas conflict confirmation dialog. */
export function showOcrAutoAnalyzeConflictDialog(
  dialogs: Dialogs,
  conflictPageCount: number,
): Promise<OcrAnalyzeConflictChoice> {
  return dialogs.openCustom<OcrAnalyzeConflictChoice>((close) =>
    createElement(OcrAutoAnalyzeConflictDialog, { conflictPageCount, onResolve: close }),
  );
}

/** Opens the compact Generate FB2 summary and cross-page assembly options dialog. */
export function showOcrGenerateFb2Dialog(
  dialogs: Dialogs,
  project: OcrProjectDocument,
  defaults: {
    rejoinHyphens: boolean;
    mergeParagraphs: boolean;
    linkSuperscriptNotes?: boolean;
  },
): Promise<OcrGenerateFb2DialogResult | null> {
  return dialogs.openCustom<OcrGenerateFb2DialogResult | null>((close) =>
    createElement(OcrGenerateFb2Dialog, {
      project,
      initialRejoinHyphens: defaults.rejoinHyphens,
      initialMergeParagraphs: defaults.mergeParagraphs,
      initialLinkSuperscriptNotes: defaults.linkSuperscriptNotes ?? true,
      onResolve: close,
    }),
  );
}

/** Opens the empty-project guard dialog offering Auto-Analyze & Recognize All or Cancel. */
export function showOcrEmptyProjectDialog(dialogs: Dialogs): Promise<OcrEmptyProjectChoice> {
  return dialogs.openCustom<OcrEmptyProjectChoice>((close) =>
    createElement(OcrEmptyProjectDialog, { onResolve: close }),
  );
}

/** Opens the missing / disabled / non-trainable OCR language pack prompt dialog (feature 027 US3). */
export function showOcrLanguagePackDialog(
  dialogs: Dialogs,
  props: Omit<OcrLanguagePackDialogProps, 'onResolve'>,
): Promise<OcrLanguagePackDialogOutcome> {
  return dialogs.openCustom<OcrLanguagePackDialogOutcome>((close) =>
    createElement(OcrLanguagePackDialog, { ...props, onResolve: close }),
  );
}

/** Opens the multi-language / project default OCR languages picker dialog (feature 027 T072). */
export function showOcrMultiLanguageDialog(
  dialogs: Dialogs,
  props: Omit<OcrMultiLanguageDialogProps, 'onResolve'>,
): Promise<OcrMultiLanguageDialogResult | null> {
  return dialogs.openCustom<OcrMultiLanguageDialogResult | null>((close) =>
    createElement(OcrMultiLanguageDialog, { ...props, onResolve: close }),
  );
}

/** Opens the interactive multi-iteration Font Training dialog (feature 027 US1 & US2). */
export function showOcrFontTrainingDialog(
  dialogs: Dialogs,
  props: Omit<OcrFontTrainingDialogProps, 'onClose'>,
): Promise<void> {
  return dialogs.openCustom<void>((close) =>
    createElement(OcrFontTrainingDialog, { ...props, onClose: () => close(undefined) }),
  );
}

/** Opens the Project Trained Fonts Manager dialog (feature 027 US1 & US2). */
export function showOcrTrainedFontsDialog(
  dialogs: Dialogs,
  props: Omit<OcrTrainedFontsDialogProps, 'onResolve'>,
): Promise<OcrTrainedFontsDialogResult> {
  return dialogs.openCustom<OcrTrainedFontsDialogResult>((close) =>
    createElement(OcrTrainedFontsDialog, { ...props, onResolve: close }),
  );
}

/** Opens the Project or Global OCR Word List & Substitution Rules dialog (feature 027 US4). */
export function showOcrAccuracyDialog(
  dialogs: Dialogs,
  props: Omit<OcrAccuracyDialogProps, 'onClose'>,
): Promise<void> {
  return dialogs.openCustom<void>((close) =>
    createElement(OcrAccuracyDialog, { ...props, onClose: () => close(undefined) }),
  );
}

/** Opens the modal Templates Manager dialog and resolves when the user closes it. */
export function showOcrTemplatesDialog(
  dialogs: Dialogs,
  props: Omit<OcrTemplatesDialogProps, 'onClose'>,
): Promise<void> {
  return dialogs.openCustom<void>((close) =>
    createElement(OcrTemplatesDialog, { ...props, onClose: () => close(undefined) }),
  );
}

/** Opens the modeless Scan Cleanup Filters popover and returns a handle with a programmatic closer. */
export function openOcrScanCleanupPopover(
  dialogs: Dialogs,
  props: Omit<OcrScanCleanupPopoverProps, 'onClose'>,
): { closed: Promise<void>; close: () => void } {
  let closeFn: (() => void) | null = null;
  const closed = dialogs.openCustom<void>(
    (close) => {
      closeFn = () => close(undefined);
      return createElement(OcrScanCleanupPopover, {
        ...props,
        onClose: () => close(undefined),
      });
    },
    { modeless: true },
  );
  return {
    closed,
    close: () => closeFn?.(),
  };
}
