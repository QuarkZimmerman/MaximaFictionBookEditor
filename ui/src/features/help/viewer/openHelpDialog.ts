/**
 * Feature 028 (US2, T028): lazy dialog launcher for the built-in offline Help viewer.
 */

import { createElement } from 'react';

import type { CommandContext } from '@/app/commands';
import type { HelpContextTag } from '@/features/help/search';

import { HelpDialog } from './HelpDialog';

export interface OpenHelpDialogOptions {
  initialTopicId?: string;
  initialContext?: HelpContextTag;
}

function activeHelpContextOf(ctx: CommandContext): HelpContextTag {
  const state = ctx.store.getState();
  if (state.ai.panelContext === 'batch') return 'batch';
  if (state.editorMode === 'package') return 'package';
  if (state.editorMode === 'ocr') return 'ocr';
  return 'fb2';
}

export async function openHelpDialog(
  ctx: CommandContext,
  options: OpenHelpDialogOptions = {},
): Promise<void> {
  const initialContext = options.initialContext ?? activeHelpContextOf(ctx);
  await ctx.dialogs.openCustom<void>((close) =>
    createElement(HelpDialog, {
      ...(options.initialTopicId ? { initialTopicId: options.initialTopicId } : {}),
      initialContext,
      onClose: () => close(undefined),
    }),
  );
}
