/**
 * Feature 019 (T036, T053) + Feature 028 (US5, T049): lazy entry point of the `batch-converter`
 * chunk. Queries `app.info` (for `cpuCores`), ensures `settings` are populated, and loads
 * persisted Batch Converter settings fresh from disk (`batch.settings.get`) before opening the
 * strictly modal `BatchConverterDialog`.
 */

import { createElement } from 'react';

import type { CommandContext } from '@/app/commands';
import { actions } from '@/model/store';

import { BatchConverterDialog } from './BatchConverterDialog';
import type { BatchReport } from './engine/types';

export interface OpenBatchConverterDialogOptions {
  /** Feature 028 US5: immediately triggers the non-interactive batch run once the modal opens. */
  autoStart?: boolean;
  /** Feature 028 US5: invoked when the modal run finishes (or aborts with `null`). */
  onReportReady?: (report: BatchReport | null) => void;
}

export async function openBatchConverterDialog(
  ctx: CommandContext,
  options: OpenBatchConverterDialogOptions = {},
): Promise<void> {
  const { rpc, store } = ctx;
  if (!rpc) return;

  const [info, loadedSettings, batchPersisted, ocrReport] = await Promise.all([
    rpc.call('app.info').catch(() => null),
    store.getState().settings
      ? Promise.resolve(store.getState().settings)
      : rpc
          .call('settings.get')
          .then((s) => {
            actions.setSettings(store, s);
            return s;
          })
          .catch(() => null),
    rpc.call('batch.settings.get', {}).catch(() => null),
    rpc.call('ocr.report').catch(() => null),
  ]);

  const cpuCores = info?.cpuCores ?? 1;
  const canCloseRef = { current: true };

  // Strictly modal: `canClose` blocks dismissal while scanning, converting, or cancelling.
  await ctx.dialogs.openCustom<void>(
    (close) =>
      createElement(BatchConverterDialog, {
        ctx,
        cpuCores,
        initialSettings: loadedSettings,
        initialPersisted: batchPersisted?.settings ?? null,
        initialOcrReport: ocrReport,
        canCloseRef,
        ...(options.autoStart ? { autoStart: true } : {}),
        ...(options.onReportReady ? { onReportReady: options.onReportReady } : {}),
        onClose: () => close(),
      }),
    { canClose: () => canCloseRef.current },
  );
}
