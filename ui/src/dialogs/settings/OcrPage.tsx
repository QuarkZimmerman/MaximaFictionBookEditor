/**
 * Feature 020 (T043, US3): Settings -> OCR page. Manages custom OCR language-files folder
 * (`Settings.ocr.folder`), *Open OCR folder* (`resources.openOcrFolder`), download note with
 * clickable `ExternalLink` to Tesseract tessdata files, *Auto-detect language* (`Settings.ocr.autoDetect`),
 * enabled-languages checklist (`Settings.ocr.enabledLanguages`) with layer/size/`overridesBundled`
 * badges, and `passedOver` / missing-folder diagnostics.
 */
import type { TFunction } from 'i18next';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import type { CommandContext } from '@/app/commands';
import { tip } from '@/app/tooltips';
import { ExternalLink } from '@/dialogs/ExternalLink';
import { OCR_TESSDATA_BEST_URL, ocrLanguageDisplayName } from '@/features/ocr/ocrLanguageDisplay';
import { RpcError } from '@/rpc/client';
import {
  RpcErrorCode,
  type OcrCatalogReport,
  type OcrDefaultPageView,
  type OcrLanguagePack,
  type Settings,
} from '@/rpc/types';

import { CheckField, GroupBox } from './controls';
import { OCR_IMPORT_DPI_RANGE, parseIntegerField } from './model';

export const OCR_DOWNLOAD_URL = OCR_TESSDATA_BEST_URL;

export interface OcrPageProps {
  draft: Settings;
  onChange: (patch: Partial<NonNullable<Settings['ocr']>>) => void;
  ctx: CommandContext;
  report: OcrCatalogReport | null;
  reportKnown: boolean;
  onRefreshReport?: () => Promise<void> | void;
}

type PrecisionBadgeKind = 'best' | 'fast' | 'legacy' | 'unknown';

function packPrecisionKind(pack: OcrLanguagePack): PrecisionBadgeKind | null {
  if (pack.trainable === true || pack.modelPrecision === 'best') return 'best';
  if (pack.modelPrecision === 'fast') return 'fast';
  if (pack.modelPrecision === 'legacy') return 'legacy';
  if (pack.modelPrecision === 'unknown') return 'unknown';
  if (pack.trainable === false) return 'fast';
  return null;
}

function fileNameOf(filePath: string): string {
  const parts = filePath.split(/[\\/]/);
  return parts[parts.length - 1] || filePath;
}

function formatPackSize(bytes: number, t: TFunction): string {
  if (bytes >= 1024 * 1024) {
    return t('ocr.settings.packSizeMb', { size: (bytes / (1024 * 1024)).toFixed(1) });
  }
  if (bytes >= 1024) {
    return t('ocr.settings.packSizeKb', { size: String(Math.round(bytes / 1024)) });
  }
  return t('ocr.settings.packSizeB', { size: String(bytes) });
}

export function OcrPage({
  draft,
  onChange,
  ctx,
  report,
  reportKnown,
  onRefreshReport,
}: OcrPageProps) {
  const { t, i18n } = useTranslation();
  const rpc = ctx.rpc;
  const [refreshing, setRefreshing] = useState(false);
  const folder = draft.ocr?.folder ?? '';
  const autoDetect = draft.ocr?.autoDetect ?? true;
  const autoDetectTitles = draft.ocr?.autoDetectTitles ?? true;
  const autoDetectInlineStyles = draft.ocr?.autoDetectInlineStyles ?? true;
  const autoDetectScripts = draft.ocr?.autoDetectScripts ?? true;
  const enabledLanguages = draft.ocr?.enabledLanguages ?? ['eng', 'rus'];
  const importDpiMode = draft.ocr?.importDpiMode ?? 'current';
  const importDpi = draft.ocr?.importDpi ?? 300;
  const defaultPageView: OcrDefaultPageView = draft.ocr?.defaultPageView ?? 'fitPage';
  const [dpiText, setDpiText] = useState(String(importDpi));
  const [prevImportDpi, setPrevImportDpi] = useState(importDpi);
  if (importDpi !== prevImportDpi) {
    setPrevImportDpi(importDpi);
    if (!Number.isNaN(importDpi)) {
      setDpiText(String(importDpi));
    }
  }

  const [custom, setCustom] = useState(folder !== '');
  const useDefault = !custom && folder === '';
  const defaultFolderPath =
    report?.defaultFolder || (!report?.customFolder ? report?.activeFolder : '') || '';

  const reportFolderError = async (error: unknown) => {
    if (error instanceof RpcError) {
      if (error.code === RpcErrorCode.dialogUnavailable) {
        await ctx.dialogs.showMessage({
          text: t('msg.openFolderUnavailable', { path: folder || '—' }),
          caption: t('app.name'),
          icon: 'info',
          testId: 'dialog-folder-unavailable',
        });
        return;
      }
      if (error.code === RpcErrorCode.methodNotFound || error.code === RpcErrorCode.docIoError) {
        const data = error.data as { reason?: string } | undefined;
        await ctx.dialogs.showMessage({
          text: t('msg.openFolderFailed', { reason: data?.reason ?? error.message }),
          caption: t('dialog.error.caption'),
          icon: 'error',
          testId: 'dialog-folder-failed',
        });
        return;
      }
    }
    throw error;
  };

  const browseFolder = async () => {
    if (!rpc) return;
    try {
      const { path } = await rpc.call('dialog.pickFolder', {
        title: t('ocr.settings.chooseFolder'),
      });
      if (path) {
        setCustom(true);
        onChange({ folder: path });
      }
    } catch (error) {
      await reportFolderError(error);
    }
  };

  const openOcrFolder = async () => {
    if (!rpc) return;
    try {
      await rpc.call('resources.openOcrFolder');
    } catch (error) {
      await reportFolderError(error);
    }
  };

  const refreshCatalog = async () => {
    if (!rpc || !onRefreshReport || refreshing) return;
    setRefreshing(true);
    try {
      await onRefreshReport();
    } finally {
      setRefreshing(false);
    }
  };

  const toggleLanguage = (code: string, checked: boolean) => {
    const next = checked
      ? [...enabledLanguages.filter((c) => c !== code), code]
      : enabledLanguages.filter((c) => c !== code);
    onChange({ enabledLanguages: next });
  };

  const folderProblem =
    report?.customFolderIssue === 'missing'
      ? t('ocr.settings.folderMissing', { path: folder })
      : report?.customFolderIssue === 'unreadable'
        ? t('ocr.settings.folderUnreadable', { path: folder })
        : null;

  return (
    <div className="mfbe-settings-page" data-testid="settings-page-ocr">
      <GroupBox title={t('ocr.settings.folderGroup')}>
        <div className="mfbe-settings-row">
          <label className="mfbe-check-field" htmlFor="settings-ocr-folder-default">
            <input
              id="settings-ocr-folder-default"
              type="radio"
              name="settings-ocr-folder-mode"
              checked={useDefault}
              onChange={() => {
                setCustom(false);
                onChange({ folder: '' });
              }}
              data-testid="settings-ocr-folder-default"
              {...tip(t('tip.settings.ocr.folderDefault'))}
            />
            <span>{t('ocr.settings.folderDefault')}</span>
          </label>
          <label className="mfbe-check-field" htmlFor="settings-ocr-folder-custom">
            <input
              id="settings-ocr-folder-custom"
              type="radio"
              name="settings-ocr-folder-mode"
              checked={!useDefault}
              onChange={() => setCustom(true)}
              data-testid="settings-ocr-folder-custom"
              {...tip(t('tip.settings.ocr.folderCustom'))}
            />
            <span>{t('ocr.settings.folderCustom')}</span>
          </label>
        </div>
        <div className="mfbe-settings-row">
          <input
            id="settings-ocr-folder-path"
            className="mfbe-inputdialog-input"
            type="text"
            value={useDefault ? defaultFolderPath : folder}
            readOnly={useDefault}
            spellCheck={false}
            aria-label={
              useDefault ? t('ocr.settings.folderDefault') : t('ocr.settings.folderCustom')
            }
            onChange={(event) => {
              if (!useDefault) onChange({ folder: event.target.value });
            }}
            data-testid="settings-ocr-folder-path"
            {...tip(t('tip.settings.ocr.folderPath'))}
          />
          <button
            type="button"
            className="mfbe-button mfbe-settings-browse"
            disabled={!rpc || useDefault}
            title={t('dialog.settings.browse')}
            onClick={() => void browseFolder()}
            data-testid="settings-ocr-folder-browse"
          >
            ...
          </button>
          <button
            type="button"
            className="mfbe-button"
            disabled={!rpc}
            onClick={() => void openOcrFolder()}
            data-testid="settings-ocr-open-folder"
            {...tip(t('tip.settings.ocr.openFolder'))}
          >
            {t('ocr.settings.openFolder')}
          </button>
          {onRefreshReport ? (
            <button
              type="button"
              className="mfbe-button"
              disabled={!rpc || refreshing}
              onClick={() => void refreshCatalog()}
              data-testid="settings-ocr-refresh"
              {...tip(t('tip.settings.ocr.refresh'))}
            >
              {t('ocr.settings.refresh')}
            </button>
          ) : null}
        </div>
        {folderProblem ? (
          <div className="mfbe-settings-ai-warning" data-testid="settings-ocr-folder-problem">
            {folderProblem}
          </div>
        ) : null}
        <div className="mfbe-settings-note">
          {t('ocr.settings.downloadNote')}{' '}
          <ExternalLink url={OCR_DOWNLOAD_URL} rpc={rpc} testId="settings-ocr-download-link">
            {t('ocr.settings.downloadLink')}
          </ExternalLink>
        </div>
      </GroupBox>

      <GroupBox title={t('ocr.settings.importDpiGroup')}>
        <div className="mfbe-settings-row">
          <label className="mfbe-check-field" htmlFor="settings-ocr-dpi-current">
            <input
              id="settings-ocr-dpi-current"
              type="radio"
              name="settings-ocr-dpi-mode"
              checked={importDpiMode !== 'fixed'}
              onChange={() => onChange({ importDpiMode: 'current' })}
              data-testid="settings-ocr-dpi-current"
              {...tip(t('tip.settings.ocr.importDpiCurrent'))}
            />
            <span>{t('ocr.settings.importDpiCurrent')}</span>
          </label>
          <label className="mfbe-check-field" htmlFor="settings-ocr-dpi-fixed">
            <input
              id="settings-ocr-dpi-fixed"
              type="radio"
              name="settings-ocr-dpi-mode"
              checked={importDpiMode === 'fixed'}
              onChange={() => onChange({ importDpiMode: 'fixed' })}
              data-testid="settings-ocr-dpi-fixed"
              {...tip(t('tip.settings.ocr.importDpiFixed'))}
            />
            <span>{t('ocr.settings.importDpiFixed')}</span>
          </label>
          <input
            id="settings-ocr-dpi-value"
            className="mfbe-inputdialog-input mfbe-settings-number"
            type="number"
            min={OCR_IMPORT_DPI_RANGE.min}
            max={OCR_IMPORT_DPI_RANGE.max}
            step={10}
            value={dpiText}
            disabled={importDpiMode !== 'fixed'}
            aria-label={t('ocr.settings.importDpiFixed')}
            onChange={(event) => {
              const raw = event.target.value;
              setDpiText(raw);
              onChange({ importDpi: parseIntegerField(raw) });
            }}
            data-testid="settings-ocr-dpi-value"
            {...tip(t('tip.settings.ocr.importDpiValue'))}
          />
          <span className="mfbe-settings-unit">{t('ocr.settings.importDpiUnit')}</span>
        </div>
        <div className="mfbe-settings-note">{t('ocr.settings.importDpiHint')}</div>
        <div className="mfbe-settings-row">
          <label className="mfbe-settings-label" htmlFor="settings-ocr-default-page-view">
            {t('ocr.settings.defaultPageViewLabel')}
          </label>
          <select
            id="settings-ocr-default-page-view"
            className="mfbe-settings-select"
            value={defaultPageView}
            onChange={(event) =>
              onChange({ defaultPageView: event.target.value as OcrDefaultPageView })
            }
            data-testid="settings-ocr-default-page-view"
            {...tip(t('tip.settings.ocr.defaultPageView'))}
          >
            <option value="fitPage">{t('ocr.settings.defaultPageViewFitPage')}</option>
            <option value="fitWidth">{t('ocr.settings.defaultPageViewFitWidth')}</option>
            <option value="actualSize">{t('ocr.settings.defaultPageViewActualSize')}</option>
          </select>
        </div>
      </GroupBox>

      <GroupBox title={t('ocr.settings.recognitionGroup')}>
        <CheckField
          label={t('ocr.settings.autoDetect')}
          tooltip={t('ocr.settings.autoDetectHint')}
          checked={autoDetect}
          onChange={(checked) => onChange({ autoDetect: checked })}
          testId="settings-ocr-auto-detect"
        />
        <div className="mfbe-settings-note">{t('ocr.settings.autoDetectHint')}</div>
        <CheckField
          label={t('ocr.settings.autoDetectTitles')}
          tooltip={t('tip.settings.ocr.autoDetectTitles')}
          checked={autoDetectTitles}
          onChange={(checked) => onChange({ autoDetectTitles: checked })}
          testId="settings-ocr-auto-detect-titles"
        />
        <CheckField
          label={t('ocr.settings.autoDetectInlineStyles')}
          tooltip={t('tip.settings.ocr.autoDetectInlineStyles')}
          checked={autoDetectInlineStyles}
          onChange={(checked) => onChange({ autoDetectInlineStyles: checked })}
          testId="settings-ocr-auto-detect-inline-styles"
        />
        <CheckField
          label={t('ocr.settings.autoDetectScripts')}
          tooltip={t('tip.settings.ocr.autoDetectScripts')}
          checked={autoDetectScripts}
          onChange={(checked) => onChange({ autoDetectScripts: checked })}
          testId="settings-ocr-auto-detect-scripts"
        />
        <div className="mfbe-settings-note">{t('ocr.settings.languagesLabel')}</div>
        <div className="mfbe-settings-note">{t('ocr.settings.languagesHint')}</div>

        {report ? (
          <>
            {report.packs.length > 0 ? (
              <ul className="mfbe-settings-ocr-list" data-testid="settings-ocr-languages-list">
                {report.packs.map((pack) => {
                  const label = ocrLanguageDisplayName(t, i18n, pack.code, pack.fb2Lang);
                  const checked = enabledLanguages.includes(pack.code);
                  const precision = packPrecisionKind(pack);
                  return (
                    <li
                      key={pack.code}
                      className="mfbe-settings-ocr-item"
                      data-testid={`settings-ocr-lang-row-${pack.code}`}
                    >
                      <label className="mfbe-check-field">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={(event) => toggleLanguage(pack.code, event.target.checked)}
                          data-testid={`settings-ocr-lang-${pack.code}`}
                          {...tip(t('tip.settings.ocr.language'))}
                        />
                        <span>
                          {label} ({pack.code})
                        </span>
                      </label>
                      <span className="mfbe-settings-ocr-meta">
                        {precision ? (
                          <span
                            className={`mfbe-settings-ocr-precision mfbe-settings-ocr-precision-${precision}`}
                            data-role="precision"
                            data-precision={precision}
                            data-testid={`settings-ocr-precision-${pack.code}`}
                            title={t(`tip.settings.ocr.precision.${precision}`)}
                          >
                            {t(`ocr.settings.precision.${precision}`)}
                          </span>
                        ) : null}
                        <span className="mfbe-settings-note" data-role="layer">
                          {t(`ocr.settings.layer.${pack.layer}`, { defaultValue: pack.layer })}
                        </span>
                        <span className="mfbe-settings-note" data-role="size">
                          {formatPackSize(pack.sizeBytes, t)}
                        </span>
                        {pack.overridesBundled ? (
                          <span
                            className="mfbe-settings-ocr-override"
                            data-role="override"
                            data-testid={`settings-ocr-override-${pack.code}`}
                          >
                            {t('ocr.settings.overridesBundled')}
                          </span>
                        ) : null}
                      </span>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <div className="mfbe-settings-note" data-testid="settings-ocr-empty">
                {t('ocr.settings.noPacksInstalled')}
              </div>
            )}
            {!report.osdAvailable ? (
              <div className="mfbe-settings-ai-warning" data-testid="settings-ocr-osd-missing">
                {t('ocr.settings.osdMissing')}
              </div>
            ) : null}
            {report.passedOver.length > 0 ? (
              <>
                <div className="mfbe-settings-note">{t('ocr.settings.passedOverHeading')}</div>
                <ul className="mfbe-settings-list" data-testid="settings-ocr-passed-over">
                  {report.passedOver.map((item) => (
                    <li key={`${item.layer}:${item.path}`}>
                      {t('ocr.settings.passedOverItem', {
                        name: fileNameOf(item.path),
                        reason: t(`ocr.settings.passedOverReason.${item.reason}`, {
                          defaultValue: item.reason,
                        }),
                      })}
                    </li>
                  ))}
                </ul>
              </>
            ) : null}
          </>
        ) : (
          <div className="mfbe-settings-note" data-testid="settings-ocr-unavailable">
            {reportKnown || !rpc ? t('ocr.settings.unavailable') : t('dialog.settings.loading')}
          </div>
        )}
      </GroupBox>
    </div>
  );
}
