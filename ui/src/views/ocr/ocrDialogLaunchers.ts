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
import { OcrScanCleanupPopover, type OcrScanCleanupPopoverProps } from './OcrScanCleanupPopover';
import {
  OcrScopeDialog,
  type OcrScopeDialogOptions,
  type OcrScopeDialogResult,
} from './OcrScopeDialog';
import { OcrTemplatesDialog, type OcrTemplatesDialogProps } from './OcrTemplatesDialog';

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
  defaults: { rejoinHyphens: boolean; mergeParagraphs: boolean },
): Promise<OcrGenerateFb2DialogResult | null> {
  return dialogs.openCustom<OcrGenerateFb2DialogResult | null>((close) =>
    createElement(OcrGenerateFb2Dialog, {
      project,
      initialRejoinHyphens: defaults.rejoinHyphens,
      initialMergeParagraphs: defaults.mergeParagraphs,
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
