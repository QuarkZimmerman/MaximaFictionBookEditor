/**
 * Central Manual OCR editing mode command, view, and menu visibility policy
 * (feature 025; FR-005, FR-008, FR-009, FR-009a).
 *
 * Every menu item, toolbar button, and hotkey passes through `CommandRegistry.isEnabled` /
 * `isVisible`, which delegates to this policy so FB2-only commands and scripts cannot leak into
 * Manual OCR mode, OCR-only commands and menus stay completely absent outside Manual OCR mode,
 * and leaving Manual OCR mode restores 100% of the target mode's surface automatically.
 */

import type { CommandContext } from '@/app/commands';
import type { ViewId } from '@/rpc/types';

/** Main view tabs visible in Manual OCR mode (FR-005: Page and Description only). */
export const OCR_MODE_VIEWS: readonly ViewId[] = ['page', 'description'];

/** Non-`ocr.*` commands that remain available in Manual OCR mode (subject to their own predicates). */
export const OCR_MODE_ALLOWED_COMMANDS: ReadonlySet<string> = new Set([
  // File lifecycle (FR-009)
  'file.new',
  'file.newPackage',
  'file.newOcrProject',
  'file.open',
  'file.openOcrProject',
  'file.importPdfManualOcr',
  'file.save',
  'file.saveAs',
  'file.exit',

  // OCR Undo/Redo and standard clipboard operations inside text fields / Verification Pane
  'edit.undo',
  'edit.redo',
  'edit.cut',
  'edit.copy',
  'edit.paste',
  'edit.pastePlain',

  // Applicable View toggles (FR-005, FR-009, FR-009a)
  'view.toolbarCommands',
  'view.statusBar',
  'view.tree', // toggles the left PDF Pages sidebar in Manual OCR mode
  'view.page',
  'view.description',
  'ai.toggle',

  // Global tools that stay available in Manual OCR mode (FR-009)
  'tools.settings',
  'tools.batchConverter',

  // Help (FR-009, feature 028 US2)
  'help.open',
  'help.checkVersion',
  'help.about',
]);

/** View commands hidden from menus/views in Manual OCR mode (FR-005, FR-007, FR-009). */
export const OCR_MODE_HIDDEN_COMMANDS: ReadonlySet<string> = new Set([
  'view.body',
  'view.source',
  'view.styles',
  'view.preview',
  'view.toolbarScripts',
  'view.linksBar',
  'view.tableBar',
  'view.showIds',
  'view.showBookStyles',
  'view.fastMode',
]);

export function isCommandAllowedInOcrMode(commandId: string): boolean {
  // Dynamic Recent Files entries (`file.recent1`..`file.recent10`) remain usable to switch files/projects.
  if (/^file\.recent\d+$/.test(commandId)) return true;
  // User scripts (`script.*`, `scripts.*`) are unconditionally disabled in Manual OCR mode (FR-009).
  if (commandId.startsWith('script.') || commandId.startsWith('scripts.')) return false;
  // All Manual OCR workspace commands (`ocr.*`) belong exclusively to Manual OCR mode.
  if (commandId.startsWith('ocr.')) return true;
  return OCR_MODE_ALLOWED_COMMANDS.has(commandId);
}

export function isCommandVisibleInOcrMode(
  commandId: string,
  ctx: Pick<CommandContext, 'store'>,
): boolean {
  if (OCR_MODE_HIDDEN_COMMANDS.has(commandId)) return false;
  // FR-009a: when AI Assistant is disabled in Settings, it must be completely absent in OCR mode.
  if (commandId === 'ai.toggle') {
    const mode = ctx.store.getState().settings?.ai?.mode;
    return mode !== undefined && mode !== 'disabled';
  }
  return true;
}

/**
 * OCR-exclusive commands (`view.page` and `ocr.*`) must never appear in FB2 or Package mode
 * (FR-008, FR-009).
 */
export function isCommandVisibleOutsideOcrMode(commandId: string): boolean {
  if (commandId === 'view.page') return false;
  if (commandId.startsWith('ocr.')) return false;
  return true;
}

/** Top-level OCR menu visibility predicate (FR-008): visible exclusively in Manual OCR mode. */
export function isOcrMenuVisible(ctx: Pick<CommandContext, 'store'>): boolean {
  return ctx.store.getState().editorMode === 'ocr';
}
