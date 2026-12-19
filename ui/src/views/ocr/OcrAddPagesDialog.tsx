/**
 * Unified **Add Pages** modal dialog for Manual OCR Editor mode (feature 026, T015/T027/T032–T034;
 * FR-001..FR-008, FR-011; data-model.md §2.2; contracts/rpc-api.md §3.2).
 *
 * Used identically for populating a newly created 0-page Manual OCR project and for appending or
 * inserting pages (At end / At start / Before page N / After page N) into an existing project.
 * Each dialog open represents a single atomic source (Folder, ZIP Archive, or Image/PDF Files).
 */

import { useCallback, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { tip } from '@/app/tooltips';
import { Dialog, type DialogButton } from '@/dialogs/Dialog';
import type { Dialogs } from '@/dialogs/types';
import { RpcError, type RpcClient } from '@/rpc/client';
import type { OcrImportCandidate, OcrImportScanResult } from '@/rpc/types';

import {
  getOcrAddPagesSessionPrefs,
  sortImportCandidates,
  type OcrAddPagesSortDirection,
  type OcrAddPagesSortKey,
  type OcrInsertPlacement,
} from './ocrAddPagesOrdering';
import './ocrWorkspace.css';

export interface OcrAddPagesDialogOptions {
  rpc: RpcClient;
  dialogs: Dialogs;
  /** Number of pages currently in the active OCR project (0 for a brand-new empty project). */
  existingPageCount: number;
  /** Initial insertion placement when `existingPageCount > 0`. */
  initialPlacement: OcrInsertPlacement;
  caption?: string;
}

export interface OcrAddPagesDialogResult {
  source: OcrImportScanResult;
  /** Checked items in the exact sorted order displayed in the preview list. */
  selectedItems: OcrImportCandidate[];
  /** Per-PDF verified passwords collected during Choose Files inspection. */
  pdfPasswords: Record<string, string>;
  placement: OcrInsertPlacement;
  sortKey: OcrAddPagesSortKey;
  sortDirection: OcrAddPagesSortDirection;
  includeSubfolders: boolean;
}

export interface OcrAddPagesDialogProps extends OcrAddPagesDialogOptions {
  onResolve: (result: OcrAddPagesDialogResult | null) => void;
}

function formatMtime(mtimeMs: number | null, unknownLabel: string): string {
  if (mtimeMs === null || !Number.isFinite(mtimeMs)) return unknownLabel;
  try {
    const d = new Date(mtimeMs);
    if (Number.isNaN(d.getTime())) return unknownLabel;
    return d.toLocaleString(undefined, {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return unknownLabel;
  }
}

function scanErrorReason(error: unknown): { reason: string; detail: string } {
  if (error instanceof RpcError) {
    const data = error.data as { reason?: unknown; detail?: unknown } | undefined;
    return {
      reason: typeof data?.reason === 'string' ? data.reason : '',
      detail: typeof data?.detail === 'string' && data.detail ? data.detail : error.message,
    };
  }
  return {
    reason: '',
    detail: error instanceof Error ? error.message : String(error),
  };
}

export function OcrAddPagesDialog({
  rpc,
  dialogs,
  existingPageCount,
  initialPlacement,
  caption,
  onResolve,
}: OcrAddPagesDialogProps) {
  const { t } = useTranslation();
  const initialPrefs = useMemo(() => getOcrAddPagesSessionPrefs(), []);

  const [source, setSource] = useState<OcrImportScanResult | null>(null);
  const [checkedIds, setCheckedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [sortKey, setSortKey] = useState<OcrAddPagesSortKey>(initialPrefs.sortKey);
  const [sortDirection, setSortDirection] = useState<OcrAddPagesSortDirection>(
    initialPrefs.sortDirection,
  );
  const [includeSubfolders, setIncludeSubfolders] = useState<boolean>(
    initialPrefs.includeSubfolders,
  );
  const [placementKind, setPlacementKind] = useState<OcrInsertPlacement['kind']>(
    existingPageCount > 0 ? initialPlacement.kind : 'end',
  );
  const [placementPageText, setPlacementPageText] = useState<string>(() => {
    const safeMax = Math.max(1, existingPageCount);
    if (initialPlacement.kind === 'before' || initialPlacement.kind === 'after') {
      return String(Math.max(1, Math.min(safeMax, initialPlacement.pageNumber)));
    }
    return String(safeMax);
  });
  const [pdfPasswords, setPdfPasswords] = useState<Record<string, string>>({});
  const [scanning, setScanning] = useState(false);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);

  const showScanFailure = useCallback(
    async (error: unknown) => {
      const { reason, detail } = scanErrorReason(error);
      let text: string;
      if (reason === 'encrypted') {
        text = t('ocrEditor.addPages.errors.encryptedZip');
      } else if (reason === 'notZip') {
        text = t('ocrEditor.addPages.errors.notZip');
      } else if (reason === 'multiVolume') {
        text = t('ocrEditor.addPages.errors.multiVolumeZip');
      } else if (reason === 'tooManyEntries') {
        text = t('ocrEditor.addPages.errors.tooManyEntries');
      } else if (reason === 'damaged') {
        text = t('ocrEditor.addPages.errors.damagedSource', { reason: detail });
      } else {
        text = t('ocrEditor.addPages.errors.scanFailed', { reason: detail });
      }
      await dialogs.showMessage({
        text,
        caption: t('dialog.error.caption'),
        icon: 'error',
        testId: 'ocr-add-pages-scan-error',
      });
    },
    [dialogs, t],
  );

  const applyScanResult = useCallback(
    (result: OcrImportScanResult, passwords: Record<string, string>, subEnabled: boolean) => {
      setSource(result);
      setPdfPasswords(passwords);
      setCheckedIds(new Set(result.items.map((item) => item.id)));
      if (result.items.length === 0) {
        if (result.sourceKind === 'folder' && !subEnabled) {
          setStatusNotice(t('ocrEditor.addPages.notices.noImagesFolderTopLevel'));
        } else {
          setStatusNotice(t('ocrEditor.addPages.notices.noImagesFound'));
        }
      } else if (result.skippedCount > 0) {
        setStatusNotice(
          t('ocrEditor.addPages.notices.skippedFiles', { count: result.skippedCount }),
        );
      } else {
        setStatusNotice(null);
      }
    },
    [t],
  );

  const runFolderScan = useCallback(
    async (folderPath: string, recursive: boolean) => {
      setScanning(true);
      try {
        const result = await rpc.runJob('ocrProject.inspectImportSource', {
          kind: 'folder',
          path: folderPath,
          includeSubfolders: recursive,
        });
        applyScanResult(result, {}, recursive);
      } catch (error) {
        await showScanFailure(error);
      } finally {
        setScanning(false);
      }
    },
    [applyScanResult, rpc, showScanFailure],
  );

  const handleChooseFolder = useCallback(async () => {
    if (scanning) return;
    const picked = await rpc.call('dialog.pickFolder', {
      title: t('ocrEditor.addPages.pickFolderTitle'),
      ...(source?.sourceKind === 'folder' && source.sourcePath
        ? { folder: source.sourcePath }
        : {}),
    });
    if (!picked.path) return;
    await runFolderScan(picked.path, includeSubfolders);
  }, [includeSubfolders, rpc, runFolderScan, scanning, source, t]);

  const handleChooseZip = useCallback(async () => {
    if (scanning) return;
    const { paths } = await rpc.call('dialog.openFile', {
      title: t('ocrEditor.addPages.pickZipTitle'),
      multiple: false,
      filters: [{ name: t('ocrEditor.addPages.filters.zipArchives'), extensions: ['zip'] }],
      selectedFilter: 0,
      role: 'document',
    });
    const zipPath = paths[0];
    if (!zipPath) return;
    setScanning(true);
    try {
      const result = await rpc.runJob('ocrProject.inspectImportSource', {
        kind: 'zip',
        path: zipPath,
      });
      applyScanResult(result, {}, includeSubfolders);
    } catch (error) {
      await showScanFailure(error);
    } finally {
      setScanning(false);
    }
  }, [applyScanResult, includeSubfolders, rpc, scanning, showScanFailure, t]);

  const handleChooseFiles = useCallback(async () => {
    if (scanning) return;
    const { paths } = await rpc.call('dialog.openFile', {
      title: t('ocrEditor.addPages.pickFilesTitle'),
      multiple: true,
      filters: [
        {
          name: t('ocrEditor.filters.insertPagesAll'),
          extensions: ['png', 'jpg', 'jpeg', 'tif', 'tiff', 'webp', 'bmp', 'pdf'],
        },
        {
          name: t('ocrEditor.filters.insertImages'),
          extensions: ['png', 'jpg', 'jpeg', 'tif', 'tiff', 'webp', 'bmp'],
        },
        {
          name: t('ocrEditor.filters.pdfFiles'),
          extensions: ['pdf'],
        },
      ],
      selectedFilter: 0,
      role: 'document',
    });
    if (!paths || paths.length === 0) return;

    setScanning(true);
    const passwords: Record<string, string> = {};
    try {
      for (;;) {
        const result = await rpc.runJob('ocrProject.inspectImportSource', {
          kind: 'files',
          paths,
          pdfPasswords: passwords,
        });
        if (result.gifRejectedName) {
          setScanning(false);
          await dialogs.showMessage({
            text: t('ocrEditor.dialogs.gifUnsupported', { name: result.gifRejectedName }),
            caption: t('dialog.error.caption'),
            icon: 'error',
            testId: 'ocr-gif-unsupported',
          });
          return;
        }
        const lockedPdf = result.items.find((item) => item.kind === 'pdf' && item.needsPassword);
        if (lockedPdf) {
          setScanning(false);
          const answer = await dialogs.showInput({
            caption: t('pdfImport.passwordCaption'),
            prompt: lockedPdf.wrongPassword
              ? t('pdfImport.wrongPassword')
              : t(
                  lockedPdf.ownerPassword
                    ? 'pdfImport.ownerPasswordPrompt'
                    : 'pdfImport.passwordPrompt',
                  { name: lockedPdf.name },
                ),
            buttons: 'okCancel',
            password: true,
            testId: 'dialog-ocr-pdf-password',
          });
          if (answer.button === 'cancel' || !answer.value) {
            // Keep prior loaded source intact when cancelling a password prompt.
            return;
          }
          passwords[lockedPdf.path] = answer.value;
          setScanning(true);
          continue;
        }
        applyScanResult(result, passwords, includeSubfolders);
        return;
      }
    } catch (error) {
      await showScanFailure(error);
    } finally {
      setScanning(false);
    }
  }, [applyScanResult, dialogs, includeSubfolders, rpc, scanning, showScanFailure, t]);

  const handleToggleSubfolders = useCallback(
    async (checked: boolean) => {
      setIncludeSubfolders(checked);
      if (source?.sourceKind === 'folder' && source.sourcePath) {
        await runFolderScan(source.sourcePath, checked);
      }
    },
    [runFolderScan, source],
  );

  const sortedItems = useMemo(() => {
    if (!source) return [];
    return sortImportCandidates(source.items, sortKey, sortDirection);
  }, [source, sortKey, sortDirection]);

  const selectedItems = useMemo(
    () => sortedItems.filter((item) => checkedIds.has(item.id)),
    [checkedIds, sortedItems],
  );

  const selectedHasPdf = useMemo(
    () => selectedItems.some((item) => item.kind === 'pdf'),
    [selectedItems],
  );

  const selectedEstimatedPages = useMemo(
    () =>
      selectedItems.reduce(
        (sum, item) => sum + (item.kind === 'pdf' && item.pageCount ? item.pageCount : 1),
        0,
      ),
    [selectedItems],
  );

  const needsPlacementPage =
    existingPageCount > 0 && (placementKind === 'before' || placementKind === 'after');
  const parsedPlacementPage = useMemo(() => {
    const n = Number.parseInt(placementPageText.trim(), 10);
    const valid = Number.isInteger(n) && n >= 1 && n <= Math.max(1, existingPageCount);
    return { n, valid };
  }, [existingPageCount, placementPageText]);

  const canConfirm =
    !scanning &&
    source !== null &&
    selectedItems.length > 0 &&
    (!needsPlacementPage || parsedPlacementPage.valid);

  const handleToggleItem = useCallback((id: string, checked: boolean) => {
    setCheckedIds((prev) => {
      const next = new Set(prev);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);

  const handleSelectAll = useCallback(() => {
    if (!source) return;
    setCheckedIds(new Set(source.items.map((i) => i.id)));
  }, [source]);

  const handleDeselectAll = useCallback(() => {
    setCheckedIds(new Set());
  }, []);

  const handleConfirm = useCallback(() => {
    if (!canConfirm || !source) return;
    const placement: OcrInsertPlacement =
      existingPageCount === 0
        ? { kind: 'end' }
        : placementKind === 'before' || placementKind === 'after'
          ? { kind: placementKind, pageNumber: parsedPlacementPage.n }
          : { kind: placementKind };
    onResolve({
      source,
      selectedItems,
      pdfPasswords,
      placement,
      sortKey,
      sortDirection,
      includeSubfolders,
    });
  }, [
    canConfirm,
    existingPageCount,
    includeSubfolders,
    onResolve,
    parsedPlacementPage.n,
    pdfPasswords,
    placementKind,
    selectedItems,
    sortDirection,
    sortKey,
    source,
  ]);

  const confirmLabel =
    selectedItems.length === 0
      ? t('ocrEditor.addPages.confirmEmpty')
      : selectedHasPdf
        ? t('ocrEditor.addPages.confirmPages', { count: selectedEstimatedPages })
        : t('ocrEditor.addPages.confirmFiles', { count: selectedItems.length });

  const summaryText =
    !source || source.items.length === 0
      ? t('ocrEditor.addPages.summaryNone')
      : selectedHasPdf
        ? t('ocrEditor.addPages.summaryWithPages', {
            selected: selectedItems.length,
            total: source.items.length,
            pages: selectedEstimatedPages,
          })
        : t('ocrEditor.addPages.summaryFiles', {
            selected: selectedItems.length,
            total: source.items.length,
          });

  const buttons: DialogButton[] = [
    {
      id: 'confirm',
      testId: 'ocr-add-pages-confirm',
      label: confirmLabel,
      title: t('tip.ocrEditor.addPagesConfirm'),
      disabled: !canConfirm,
      onClick: handleConfirm,
    },
    {
      id: 'cancel',
      testId: 'ocr-add-pages-cancel',
      label: t('ocrEditor.addPages.cancel'),
      title: t('tip.ocrEditor.addPagesCancel'),
      disabled: scanning,
      onClick: () => onResolve(null),
    },
  ];

  const unknownDateLabel = t('ocrEditor.addPages.unknownDate');

  return (
    <Dialog
      title={caption ?? t('ocrEditor.addPages.caption')}
      buttons={buttons}
      defaultButtonId="confirm"
      cancelButtonId="cancel"
      initialFocus="[data-testid='ocr-add-pages-choose-folder']"
      canClose={() => !scanning}
      testId="ocr-add-pages-dialog"
      closeLabel={t('dialog.buttons.close')}
      className="mfbe-ocr-modal-dialog mfbe-ocr-add-pages-dialog"
    >
      {/* Source picker bar */}
      <div className="mfbe-ocr-add-source-bar">
        <button
          type="button"
          className="mfbe-ocr-tb-btn"
          data-testid="ocr-add-pages-choose-folder"
          disabled={scanning}
          {...tip(t('tip.ocrEditor.addPagesChooseFolder'))}
          onClick={() => void handleChooseFolder()}
        >
          {t('ocrEditor.addPages.chooseFolder')}
        </button>
        <button
          type="button"
          className="mfbe-ocr-tb-btn"
          data-testid="ocr-add-pages-choose-zip"
          disabled={scanning}
          {...tip(t('tip.ocrEditor.addPagesChooseZip'))}
          onClick={() => void handleChooseZip()}
        >
          {t('ocrEditor.addPages.chooseZip')}
        </button>
        <button
          type="button"
          className="mfbe-ocr-tb-btn"
          data-testid="ocr-add-pages-choose-files"
          disabled={scanning}
          {...tip(t('tip.ocrEditor.addPagesChooseFiles'))}
          onClick={() => void handleChooseFiles()}
        >
          {t('ocrEditor.addPages.chooseFiles')}
        </button>

        <label
          className="mfbe-ocr-checkbox-row mfbe-ocr-add-subfolders-toggle"
          {...tip(t('tip.ocrEditor.addPagesIncludeSubfolders'))}
        >
          <input
            type="checkbox"
            checked={includeSubfolders}
            disabled={scanning}
            data-testid="ocr-add-pages-include-subfolders"
            {...tip(t('tip.ocrEditor.addPagesIncludeSubfolders'))}
            onChange={(event) => void handleToggleSubfolders(event.target.checked)}
          />
          <span>{t('ocrEditor.addPages.includeSubfolders')}</span>
        </label>
      </div>

      {/* Active source + Sort & selection bar */}
      <div className="mfbe-ocr-add-controls-bar">
        <div
          className="mfbe-ocr-add-source-label"
          data-testid="ocr-add-pages-source-label"
          title={source?.sourcePath ?? ''}
        >
          {source
            ? t('ocrEditor.addPages.sourceActive', { label: source.sourceLabel })
            : t('ocrEditor.addPages.sourceNone')}
        </div>
        <div className="mfbe-ocr-add-sort-controls">
          <label className="mfbe-ocr-add-inline-field">
            <span>{t('ocrEditor.addPages.orderBy')}</span>
            <select
              className="mfbe-ocr-select"
              value={sortKey}
              disabled={scanning}
              data-testid="ocr-add-pages-sort-key"
              aria-label={t('ocrEditor.addPages.orderBy')}
              {...tip(t('tip.ocrEditor.addPagesSortKey'))}
              onChange={(event) => setSortKey(event.target.value as OcrAddPagesSortKey)}
            >
              <option value="name">{t('ocrEditor.addPages.sortName')}</option>
              <option value="date">{t('ocrEditor.addPages.sortDate')}</option>
            </select>
          </label>
          <select
            className="mfbe-ocr-select"
            value={sortDirection}
            disabled={scanning}
            data-testid="ocr-add-pages-sort-dir"
            aria-label={t('ocrEditor.addPages.sortDirection')}
            {...tip(t('tip.ocrEditor.addPagesSortDir'))}
            onChange={(event) => setSortDirection(event.target.value as OcrAddPagesSortDirection)}
          >
            <option value="asc">{t('ocrEditor.addPages.sortAsc')}</option>
            <option value="desc">{t('ocrEditor.addPages.sortDesc')}</option>
          </select>
        </div>
      </div>

      {statusNotice ? (
        <div
          className="mfbe-ocr-add-notice"
          role="status"
          data-testid="ocr-add-pages-skipped-notice"
        >
          {statusNotice}
        </div>
      ) : null}

      {/* Preview list */}
      <div className="mfbe-ocr-add-list-wrap" data-testid="ocr-add-pages-list">
        {scanning ? (
          <div className="mfbe-ocr-add-list-empty">{t('ocrEditor.addPages.scanning')}</div>
        ) : sortedItems.length === 0 ? (
          <div className="mfbe-ocr-add-list-empty">
            {source ? t('ocrEditor.addPages.emptyFiltered') : t('ocrEditor.addPages.emptyInitial')}
          </div>
        ) : (
          <table className="mfbe-ocr-tpl-table mfbe-ocr-add-table">
            <thead>
              <tr>
                <th
                  className="mfbe-ocr-add-col-check"
                  aria-label={t('ocrEditor.addPages.colInclude')}
                />
                <th>{t('ocrEditor.addPages.colName')}</th>
                <th className="mfbe-ocr-add-col-date">{t('ocrEditor.addPages.colDate')}</th>
                <th className="mfbe-ocr-add-col-type">{t('ocrEditor.addPages.colType')}</th>
              </tr>
            </thead>
            <tbody>
              {sortedItems.map((item, idx) => {
                const checked = checkedIds.has(item.id);
                const displayName = item.relativePath || item.name;
                const typeLabel =
                  item.kind === 'pdf' && item.pageCount !== null
                    ? t('ocrEditor.addPages.typePdfPages', { count: item.pageCount })
                    : item.extension;
                return (
                  <tr
                    key={item.id}
                    className={checked ? '' : 'mfbe-ocr-add-row-unchecked'}
                    data-testid={`ocr-add-pages-row-${idx}`}
                    data-item-name={item.name}
                    data-item-relative-path={displayName}
                  >
                    <td className="mfbe-ocr-add-col-check">
                      <input
                        type="checkbox"
                        checked={checked}
                        data-testid={`ocr-add-pages-check-${idx}`}
                        aria-label={displayName}
                        {...tip(t('tip.ocrEditor.addPagesItemToggle'))}
                        onChange={(event) => handleToggleItem(item.id, event.target.checked)}
                      />
                    </td>
                    <td className="mfbe-ocr-add-col-name" title={displayName}>
                      {displayName}
                    </td>
                    <td className="mfbe-ocr-add-col-date">
                      {formatMtime(item.mtimeMs, unknownDateLabel)}
                    </td>
                    <td className="mfbe-ocr-add-col-type">
                      <span className="mfbe-ocr-add-type-badge">{typeLabel}</span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      {/* Footer metadata bar: Select All/None + Insertion Position (for existing projects) + Summary */}
      <div className="mfbe-ocr-add-footer-bar">
        <div className="mfbe-ocr-add-select-btns">
          <button
            type="button"
            className="mfbe-ocr-tb-btn"
            data-testid="ocr-add-pages-select-all"
            disabled={scanning || !source || source.items.length === 0}
            {...tip(t('tip.ocrEditor.addPagesSelectAll'))}
            onClick={handleSelectAll}
          >
            {t('ocrEditor.addPages.selectAll')}
          </button>
          <button
            type="button"
            className="mfbe-ocr-tb-btn"
            data-testid="ocr-add-pages-deselect-all"
            disabled={scanning || !source || selectedItems.length === 0}
            {...tip(t('tip.ocrEditor.addPagesDeselectAll'))}
            onClick={handleDeselectAll}
          >
            {t('ocrEditor.addPages.deselectAll')}
          </button>
        </div>

        {existingPageCount > 0 ? (
          <div className="mfbe-ocr-add-placement">
            <label className="mfbe-ocr-add-inline-field">
              <span>{t('ocrEditor.addPages.insertAt')}</span>
              <select
                className="mfbe-ocr-select"
                value={placementKind}
                disabled={scanning}
                data-testid="ocr-add-pages-placement"
                aria-label={t('ocrEditor.addPages.insertAt')}
                {...tip(t('tip.ocrEditor.addPagesPlacement'))}
                onChange={(event) =>
                  setPlacementKind(event.target.value as OcrInsertPlacement['kind'])
                }
              >
                <option value="end">{t('ocrEditor.addPages.placeEnd')}</option>
                <option value="start">{t('ocrEditor.addPages.placeStart')}</option>
                <option value="before">{t('ocrEditor.addPages.placeBefore')}</option>
                <option value="after">{t('ocrEditor.addPages.placeAfter')}</option>
              </select>
            </label>
            {needsPlacementPage ? (
              <input
                type="number"
                className="mfbe-ocr-page-num-input"
                min={1}
                max={existingPageCount}
                value={placementPageText}
                disabled={scanning}
                data-testid="ocr-add-pages-placement-page"
                aria-label={t('ocrEditor.addPages.placePageNumber')}
                {...tip(t('tip.ocrEditor.addPagesPlacementPage'))}
                onChange={(event) => setPlacementPageText(event.target.value)}
              />
            ) : null}
          </div>
        ) : null}

        <div className="mfbe-ocr-add-summary" data-testid="ocr-add-pages-summary">
          {summaryText}
        </div>
      </div>
    </Dialog>
  );
}
