/**
 * Static coordination channel between the Manual OCR views (`OcrPageView`, `OcrVerificationPane`)
 * and the lazy `AiPanel` (feature 025).
 *
 * Keeps zero imports on `ai/chunk` so the AI bundle never loads when `settings.ai.mode === 'disabled'`.
 */

import type { CommandContext, CommandRegistry } from '@/app/commands';
import { actions, type AppStore } from '@/model/store';

import { pruneOcrAiAreaRefs, type OcrAiAreaRef } from './ocrSessionModel';

export interface OcrAiPromptRequest {
  seq: number;
  /** Optional pre-filled or auto-sent instruction for the AI composer. */
  instruction?: string;
  /** When true, `AiPanel` sends the instruction immediately after focusing/mounting. */
  autoSend?: boolean;
  /** Optional plain-text excerpt selected by the user inside a recognized textarea. */
  selectionExcerpt?: string;
}

type PromptListener = (req: OcrAiPromptRequest) => void;

interface ChannelState {
  seq: number;
  pending: OcrAiPromptRequest | null;
  listeners: Set<PromptListener>;
}

const channels = new WeakMap<AppStore, ChannelState>();

function channelFor(store: AppStore): ChannelState {
  let ch = channels.get(store);
  if (!ch) {
    ch = { seq: 0, pending: null, listeners: new Set() };
    channels.set(store, ch);
  }
  return ch;
}

/** True iff AI Assistant is enabled in Settings (strictly false in Disabled mode). */
export function isOcrAiEnabled(store: AppStore): boolean {
  const mode = store.getState().settings?.ai?.mode;
  return mode !== undefined && mode !== 'disabled';
}

/** Pins a Text/Notes area as an explicit reference chip in the AI Assistant panel. */
export function addOcrAiAreaRef(store: AppStore, ref: OcrAiAreaRef): void {
  actions.updateOcrState(store, (prev) => {
    const exists = prev.aiReferencedAreas.some(
      (item) => item.pageId === ref.pageId && item.areaId === ref.areaId,
    );
    if (exists) return prev;
    const next = pruneOcrAiAreaRefs(prev.project, [...prev.aiReferencedAreas, ref]);
    return { ...prev, aiReferencedAreas: next };
  });
}

/** Removes a single referenced area chip from the AI Assistant panel. */
export function removeOcrAiAreaRef(store: AppStore, ref: OcrAiAreaRef): void {
  actions.updateOcrState(store, (prev) => {
    const next = prev.aiReferencedAreas.filter(
      (item) => !(item.pageId === ref.pageId && item.areaId === ref.areaId),
    );
    return next.length === prev.aiReferencedAreas.length
      ? prev
      : { ...prev, aiReferencedAreas: next };
  });
}

/** Clears all explicitly attached OCR area reference chips. */
export function clearOcrAiAreaRefs(store: AppStore): void {
  actions.updateOcrState(store, (prev) =>
    prev.aiReferencedAreas.length === 0 ? prev : { ...prev, aiReferencedAreas: [] },
  );
}

/**
 * Opens (if hidden) and focuses the AI Assistant panel for Manual OCR mode, optionally attaching
 * a referenced area, pre-filling/auto-sending an instruction, or passing a selected text excerpt.
 */
export function requestOcrAiPrompt(
  ctx: CommandContext,
  commands: CommandRegistry,
  options: {
    target?: OcrAiAreaRef;
    instruction?: string;
    autoSend?: boolean;
    selectionExcerpt?: string;
  },
): void {
  if (!isOcrAiEnabled(ctx.store)) return;
  if (options.target) {
    addOcrAiAreaRef(ctx.store, options.target);
  }
  const ch = channelFor(ctx.store);
  ch.seq += 1;
  const req: OcrAiPromptRequest = {
    seq: ch.seq,
    ...(options.instruction !== undefined ? { instruction: options.instruction } : {}),
    ...(options.autoSend ? { autoSend: true } : {}),
    ...(options.selectionExcerpt !== undefined
      ? { selectionExcerpt: options.selectionExcerpt }
      : {}),
  };
  ch.pending = req;
  for (const listener of [...ch.listeners]) {
    listener(req);
  }
  if (!ctx.store.getState().ai.visible) {
    void commands.execute('ai.toggle', ctx);
  }
}

/** Consumes the most recent pending OCR AI prompt once `AiPanel` handles it. */
export function consumePendingOcrAiPrompt(store: AppStore): OcrAiPromptRequest | null {
  const ch = channelFor(store);
  const req = ch.pending;
  ch.pending = null;
  return req;
}

/** Subscribes `AiPanel` to incoming Manual OCR AI prompt requests. */
export function subscribeOcrAiPrompts(store: AppStore, listener: PromptListener): () => void {
  const ch = channelFor(store);
  ch.listeners.add(listener);
  return () => {
    ch.listeners.delete(listener);
  };
}
