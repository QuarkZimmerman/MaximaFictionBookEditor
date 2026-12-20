/**
 * Manual OCR missing / installed-but-disabled / non-trainable language pack prompt dialog
 * (feature 027, T019, US3; FR-015..FR-020).
 *
 * Lives exclusively inside the lazy `ocr-editor` chunk (`src/views/ocr/`). Never performs any
 * background network request: external downloads open only on explicit click via `ExternalLink`.
 */

import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import type { CommandContext } from '@/app/commands';
import { tip } from '@/app/tooltips';
import { Dialog, type DialogButton } from '@/dialogs/Dialog';
import { ExternalLink } from '@/dialogs/ExternalLink';
import { formatOcrLanguageLabel, OCR_TESSDATA_BEST_URL } from '@/features/ocr/ocrLanguageDisplay';
import {
  applyOcrCatalogReport,
  getOcrCatalogReport,
} from '@/features/ocr/workspace/ocrCatalogStore';
import { actions } from '@/model/store';
import { RpcError } from '@/rpc/client';
import { RpcErrorCode, type OcrLanguagePack, type SettingsPatch } from '@/rpc/types';

import './ocrWorkspace.css';

export type OcrLanguagePackDialogMode = 'missing' | 'disabled' | 'notTrainable';

export type OcrLanguagePackDialogOutcome =
  'enabled' | 'imported' | 'recheckOk' | 'continueEnabled' | 'cancel';

export interface OcrLanguagePackDialogOptions {
  mode: OcrLanguagePackDialogMode;
  code: string;
  source?: 'explicit' | 'auto';
  detectedScript?: string;
  candidateCodes?: string[];
  affectedAreas?: number;
}

export interface OcrLanguagePackDialogProps extends OcrLanguagePackDialogOptions {
  ctx: CommandContext;
  onResolve: (outcome: OcrLanguagePackDialogOutcome) => void;
}

function errorDetail(error: unknown): string {
  if (error instanceof RpcError) {
    const data = error.data as { detail?: unknown; reason?: unknown } | undefined;
    if (typeof data?.detail === 'string' && data.detail) return data.detail;
    if (typeof data?.reason === 'string' && data.reason) return data.reason;
    return error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

function fileNameOf(filePath: string): string {
  const parts = filePath.split(/[\\/]/);
  return parts[parts.length - 1] || filePath;
}

function isPackTrainable(pack: OcrLanguagePack): boolean {
  return pack.trainable === true || pack.modelPrecision === 'best';
}

export function OcrLanguagePackDialog({
  mode,
  code,
  source = 'explicit',
  detectedScript,
  candidateCodes,
  affectedAreas,
  ctx,
  onResolve,
}: OcrLanguagePackDialogProps) {
  const { t, i18n } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  const report = getOcrCatalogReport(ctx.store);
  const primaryCode = code.trim() || candidateCodes?.[0]?.trim() || '';
  const knownMatch = report?.knownPacks?.find((kp) => kp.code === primaryCode);
  const installedMatch = report?.packs.find((p) => p.code === primaryCode);
  const fb2Lang = installedMatch?.fb2Lang ?? knownMatch?.fb2Lang;
  const languageLabel = primaryCode ? formatOcrLanguageLabel(t, i18n, primaryCode, fb2Lang) : '';
  const scriptLabel = detectedScript?.trim() ?? '';

  const showDownloadWorkflow = mode === 'missing' || mode === 'notTrainable';
  const showContinueEnabled = source === 'auto' && (mode === 'missing' || mode === 'disabled');

  const title =
    mode === 'missing'
      ? t('ocrTraining.langPrompt.titleMissing')
      : mode === 'disabled'
        ? t('ocrTraining.langPrompt.titleDisabled')
        : t('ocrTraining.langPrompt.titleNotTrainable');

  const leadMessage = (() => {
    if (mode === 'notTrainable') {
      return t('ocrTraining.langPrompt.messageNotTrainable', {
        language: languageLabel || primaryCode,
        fileName: `${primaryCode || 'lang'}.traineddata`,
      });
    }
    if (mode === 'disabled') {
      if (source === 'auto' && scriptLabel) {
        return languageLabel
          ? t('ocrTraining.langPrompt.messageDisabledAuto', {
              language: languageLabel,
              script: scriptLabel,
            })
          : t('ocrTraining.langPrompt.messageDisabledAutoScriptOnly', { script: scriptLabel });
      }
      return t('ocrTraining.langPrompt.messageDisabledExplicit', {
        language: languageLabel || primaryCode,
      });
    }
    if (source === 'auto' && scriptLabel) {
      return languageLabel
        ? t('ocrTraining.langPrompt.messageMissingAuto', {
            language: languageLabel,
            script: scriptLabel,
          })
        : t('ocrTraining.langPrompt.messageMissingAutoScriptOnly', { script: scriptLabel });
    }
    return t('ocrTraining.langPrompt.messageMissingExplicit', {
      language: languageLabel || primaryCode,
    });
  })();

  const formattedCandidates =
    candidateCodes && candidateCodes.length > 1
      ? candidateCodes
          .map((c) => {
            const match =
              report?.packs.find((p) => p.code === c)?.fb2Lang ??
              report?.knownPacks?.find((kp) => kp.code === c)?.fb2Lang;
            return formatOcrLanguageLabel(t, i18n, c, match);
          })
          .join(', ')
      : null;

  const enableCodesInSettings = async (codesToAdd: readonly string[]): Promise<void> => {
    const rpc = ctx.rpc;
    if (!rpc || codesToAdd.length === 0) return;
    let currentSettings = ctx.store.getState().settings;
    if (!currentSettings) {
      currentSettings = await rpc.call('settings.get');
      actions.setSettings(ctx.store, currentSettings);
    }
    const existing = currentSettings.ocr?.enabledLanguages ?? [];
    const next = [...existing];
    for (const c of codesToAdd) {
      if (c && !next.includes(c)) next.push(c);
    }
    // `DeepPartial` in `rpc/types.ts` does not unwrap optional sections (`ocr?: ...`), while core
    // `settings.set` merges individual leaves under `patch.ocr`.
    const patch = { ocr: { enabledLanguages: next } } as SettingsPatch;
    const res = await rpc.call('settings.set', { patch });
    actions.setSettings(ctx.store, res.settings);
  };

  const handleEnable = async () => {
    const rpc = ctx.rpc;
    if (!rpc || busy) return;
    setErrorText(null);
    setBusy(true);
    try {
      const currentReport = getOcrCatalogReport(ctx.store);
      const installedSet = currentReport ? new Set(currentReport.packs.map((p) => p.code)) : null;
      const rawCodes =
        candidateCodes && candidateCodes.length > 0
          ? candidateCodes
          : primaryCode
            ? [primaryCode]
            : [];
      const filtered =
        installedSet && installedSet.size > 0
          ? rawCodes.filter((c) => installedSet.has(c))
          : rawCodes;
      const codesToEnable = filtered.length > 0 ? filtered : rawCodes;
      await enableCodesInSettings(codesToEnable);
      onResolve('enabled');
    } catch (error) {
      setErrorText(t('ocrTraining.langPrompt.errorEnableFailed', { reason: errorDetail(error) }));
    } finally {
      setBusy(false);
    }
  };

  const handleImport = async () => {
    const rpc = ctx.rpc;
    if (!rpc || busy) return;
    setErrorText(null);
    setBusy(true);
    try {
      const picked = await rpc.call('dialog.openFile', {
        title: t('ocrTraining.langPrompt.importFileTitle'),
        filters: [
          {
            name: t('ocrTraining.langPrompt.traineddataFilter'),
            extensions: ['traineddata'],
          },
        ],
        multiple: false,
      });
      const sourcePath = picked.paths[0];
      if (!sourcePath) return;

      const targetCode =
        source === 'auto' && candidateCodes && candidateCodes.length > 1
          ? undefined
          : code.trim() || undefined;
      const requireTrainable = mode === 'notTrainable';

      const runImport = (overwrite: boolean) =>
        rpc.call('ocr.importPack', {
          sourcePath,
          ...(targetCode ? { targetCode } : {}),
          requireTrainable,
          overwrite,
        });

      let imported;
      try {
        imported = await runImport(false);
      } catch (error) {
        if (error instanceof RpcError && error.code === RpcErrorCode.ocrPackExists) {
          const data = error.data as { code?: string; existingPath?: string } | undefined;
          const conflictCode = data?.code ?? (targetCode || fileNameOf(sourcePath));
          const answer = await ctx.dialogs.showMessage({
            text: t('ocrTraining.langPrompt.overwriteConfirmText', { code: conflictCode }),
            caption: t('ocrTraining.langPrompt.overwriteConfirmCaption'),
            buttons: 'yesNo',
            defaultButton: 'no',
            icon: 'warning',
            testId: 'ocr-lang-prompt-overwrite-confirm',
          });
          if (answer !== 'yes') return;
          imported = await runImport(true);
        } else {
          throw error;
        }
      }

      if (imported.report) {
        applyOcrCatalogReport(ctx.store, imported.report);
      }
      const currentSettings = ctx.store.getState().settings;
      if (
        currentSettings?.ocr &&
        imported.enabled &&
        !currentSettings.ocr.enabledLanguages.includes(imported.code)
      ) {
        actions.setSettings(ctx.store, {
          ...currentSettings,
          ocr: {
            ...currentSettings.ocr,
            enabledLanguages: [...currentSettings.ocr.enabledLanguages, imported.code],
          },
        });
      }
      onResolve('imported');
    } catch (error) {
      if (error instanceof RpcError) {
        if (error.code === RpcErrorCode.ocrPackNotTrainable) {
          setErrorText(t('ocrTraining.langPrompt.errorNotTrainable'));
          return;
        }
        if (error.code === RpcErrorCode.ocrPackInvalid) {
          setErrorText(t('ocrTraining.langPrompt.errorInvalidPack'));
          return;
        }
      }
      setErrorText(t('ocrTraining.langPrompt.errorImportFailed', { reason: errorDetail(error) }));
    } finally {
      setBusy(false);
    }
  };

  const handleOpenFolder = async () => {
    const rpc = ctx.rpc;
    if (!rpc || busy) return;
    setErrorText(null);
    try {
      await rpc.call('resources.openOcrFolder');
    } catch (error) {
      if (error instanceof RpcError && error.code === RpcErrorCode.dialogUnavailable) {
        setErrorText(t('msg.openFolderUnavailable', { path: report?.activeFolder || '—' }));
        return;
      }
      setErrorText(t('msg.openFolderFailed', { reason: errorDetail(error) }));
    }
  };

  const handleRecheck = async () => {
    const rpc = ctx.rpc;
    if (!rpc || busy) return;
    setErrorText(null);
    setBusy(true);
    try {
      const nextReport = await rpc.call('ocr.report');
      applyOcrCatalogReport(ctx.store, nextReport);

      const targets =
        candidateCodes && candidateCodes.length > 0
          ? candidateCodes
          : primaryCode
            ? [primaryCode]
            : [];

      if (mode === 'notTrainable') {
        const found = nextReport.packs.find((p) => p.code === primaryCode);
        if (!found) {
          setErrorText(
            t('ocrTraining.langPrompt.recheckStillMissing', { code: primaryCode || '?' }),
          );
          return;
        }
        if (!isPackTrainable(found)) {
          setErrorText(t('ocrTraining.langPrompt.recheckStillNotTrainable', { code: found.code }));
          return;
        }
        const enabled = ctx.store.getState().settings?.ocr?.enabledLanguages;
        if (enabled && !enabled.includes(found.code)) {
          await enableCodesInSettings([found.code]).catch(() => undefined);
        }
        onResolve('recheckOk');
        return;
      }

      const matched =
        targets.length > 0
          ? nextReport.packs.find((p) => targets.includes(p.code))
          : nextReport.packs[0];
      if (!matched) {
        setErrorText(t('ocrTraining.langPrompt.recheckStillMissing', { code: primaryCode || '?' }));
        return;
      }
      const enabled = ctx.store.getState().settings?.ocr?.enabledLanguages;
      if (enabled && !enabled.includes(matched.code)) {
        await enableCodesInSettings([matched.code]).catch(() => undefined);
      }
      onResolve('recheckOk');
    } catch (error) {
      setErrorText(errorDetail(error));
    } finally {
      setBusy(false);
    }
  };

  const buttons: DialogButton[] = [];
  if (mode === 'disabled') {
    buttons.push({
      id: 'enable',
      testId: 'ocr-lang-prompt-enable',
      label: t('ocrTraining.langPrompt.enableButton'),
      title: t('tip.ocrTraining.langPromptEnable'),
      disabled: busy || !ctx.rpc,
      onClick: () => void handleEnable(),
    });
  }
  if (showContinueEnabled) {
    buttons.push({
      id: 'continueEnabled',
      testId: 'ocr-lang-prompt-continue-enabled',
      label: t('ocrTraining.langPrompt.continueEnabledButton'),
      title: t('tip.ocrTraining.langPromptContinueEnabled'),
      disabled: busy,
      onClick: () => onResolve('continueEnabled'),
    });
  }
  buttons.push({
    id: 'cancel',
    testId: 'ocr-lang-prompt-cancel',
    label: t('ocrTraining.langPrompt.cancelButton'),
    title: t('tip.ocrTraining.langPromptCancel'),
    disabled: busy,
    onClick: () => onResolve('cancel'),
  });

  return (
    <Dialog
      title={title}
      buttons={buttons}
      defaultButtonId={mode === 'disabled' ? 'enable' : null}
      cancelButtonId="cancel"
      initialFocus={showDownloadWorkflow ? '[data-testid="ocr-lang-prompt-import"]' : undefined}
      testId="ocr-language-pack-dialog"
      className="mfbe-ocr-modal-dialog mfbe-ocr-lang-prompt-dialog"
      closeLabel={t('dialog.buttons.close')}
      dataAttributes={{ 'data-mode': mode, 'data-code': code }}
    >
      <p className="mfbe-ocr-dialog-lead" data-testid="ocr-lang-prompt-message">
        {leadMessage}
      </p>

      {formattedCandidates ? (
        <p className="mfbe-ocr-muted-hint" data-testid="ocr-lang-prompt-candidates">
          {t('ocrTraining.langPrompt.candidatesHint', { codes: formattedCandidates })}
        </p>
      ) : null}

      {typeof affectedAreas === 'number' && affectedAreas > 0 ? (
        <p className="mfbe-ocr-muted-hint" data-testid="ocr-lang-prompt-affected">
          {t('ocrTraining.langPrompt.affectedAreas', { count: affectedAreas })}
        </p>
      ) : null}

      {showDownloadWorkflow ? (
        <div className="mfbe-ocr-lang-prompt-download">
          <p className="mfbe-ocr-lang-prompt-download-hint">
            {t('ocrTraining.langPrompt.downloadHint')}
          </p>
          <ExternalLink
            url={OCR_TESSDATA_BEST_URL}
            rpc={ctx.rpc}
            testId="ocr-lang-prompt-download-link"
            className="mfbe-ocr-lang-prompt-link"
          >
            {t('ocrTraining.langPrompt.downloadLink')}
          </ExternalLink>

          <div className="mfbe-ocr-lang-prompt-actions">
            <button
              type="button"
              className="mfbe-button mfbe-button-default"
              disabled={busy || !ctx.rpc}
              data-testid="ocr-lang-prompt-import"
              {...tip(t('tip.ocrTraining.langPromptImport'))}
              onClick={() => void handleImport()}
            >
              {t('ocrTraining.langPrompt.importButton')}
            </button>
            <button
              type="button"
              className="mfbe-button"
              disabled={busy || !ctx.rpc}
              data-testid="ocr-lang-prompt-open-folder"
              {...tip(t('tip.ocrTraining.langPromptOpenFolder'))}
              onClick={() => void handleOpenFolder()}
            >
              {t('ocrTraining.langPrompt.openFolderButton')}
            </button>
            <button
              type="button"
              className="mfbe-button"
              disabled={busy || !ctx.rpc}
              data-testid="ocr-lang-prompt-recheck"
              {...tip(t('tip.ocrTraining.langPromptRecheck'))}
              onClick={() => void handleRecheck()}
            >
              {t('ocrTraining.langPrompt.recheckButton')}
            </button>
          </div>
        </div>
      ) : null}

      {errorText ? (
        <div className="mfbe-ocr-inline-error" role="alert" data-testid="ocr-lang-prompt-error">
          {errorText}
        </div>
      ) : null}
    </Dialog>
  );
}
