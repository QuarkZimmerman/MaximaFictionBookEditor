/**
 * **Project Trained Fonts Manager** dialog for Manual OCR Editor mode
 * (feature 027, T029 & T034; US1 & US2; FR-009, FR-012, FR-013, FR-014).
 *
 * Lives exclusively inside the lazy `ocr-editor` chunk (`src/views/ocr/`). Lists every custom
 * font stored in the active `.fb2ocr` project with iteration count, base language, validation
 * CER summary, assigned area count, and Project Default indicator. Supports Create, Open in
 * Trainer, Rename (unique validation), Set / Clear Project Default (without mutating existing
 * recognized text), Delete (confirmation naming affected areas and reassigning them to
 * `baseLanguage` while preserving recognized text), Export `.traineddata`…, and Install to
 * OCR Folder.
 */

import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import type { CommandContext } from '@/app/commands';
import { tip } from '@/app/tooltips';
import { Dialog, type DialogButton } from '@/dialogs/Dialog';
import { formatOcrLanguageLabel, ocrLanguageDisplayName } from '@/features/ocr/ocrLanguageDisplay';
import { useOcrCatalog } from '@/features/ocr/workspace/ocrCatalogStore';
import {
  countAreasUsingProjectFont,
  countConfirmedTrainingLines,
  formatCerPercent,
  validateProjectFontName,
} from '@/features/ocr/workspace/ocrFontTrainingHelpers';
import { useAppState } from '@/model/store';
import { RpcError } from '@/rpc/client';
import type { OcrLanguagePack, OcrProjectTrainedFont } from '@/rpc/types';

import './ocrWorkspace.css';

export interface OcrTrainedFontsWorkspaceActions {
  createFont: (params: {
    name: string;
    baseLanguage: string;
  }) => Promise<OcrProjectTrainedFont | null>;
  renameFont: (fontId: string, newName: string) => boolean;
  setDefaultFont: (fontId: string | null) => boolean;
  deleteFont: (fontId: string) => boolean;
  exportFont: (font: OcrProjectTrainedFont) => Promise<{ path: string; sizeBytes: number } | null>;
  installFont: (
    font: OcrProjectTrainedFont,
  ) => Promise<{ code: string; installedPath: string } | null>;
}

export type OcrTrainedFontsDialogResult = { openInTrainerFontId: string } | null;

export interface OcrTrainedFontsDialogProps {
  ctx: CommandContext;
  workspace: OcrTrainedFontsWorkspaceActions;
  onResolve: (result: OcrTrainedFontsDialogResult) => void;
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

function isPackTrainable(pack: OcrLanguagePack): boolean {
  return pack.trainable === true || pack.modelPrecision === 'best';
}

export function OcrTrainedFontsDialog({ ctx, workspace, onResolve }: OcrTrainedFontsDialogProps) {
  const { t, i18n } = useTranslation();
  const ocrState = useAppState((s) => s.ocrState, ctx.store);
  const { packs: installedPacks, knownPacks } = useOcrCatalog(ctx.rpc, ctx.store);

  const project = ocrState?.project ?? null;
  const trainedFonts = useMemo(() => project?.trainedFonts ?? [], [project?.trainedFonts]);
  const defaultFontId = project?.defaultTrainedFontId ?? '';

  const trainablePacks = useMemo(
    () => installedPacks.filter((pack) => isPackTrainable(pack)),
    [installedPacks],
  );
  const nonTrainablePacks = useMemo(
    () => installedPacks.filter((pack) => !isPackTrainable(pack)),
    [installedPacks],
  );
  const installedCodeSet = useMemo(
    () => new Set(installedPacks.map((pack) => pack.code)),
    [installedPacks],
  );
  const uninstalledKnownPacks = useMemo(
    () =>
      knownPacks
        .filter((kp) => !installedCodeSet.has(kp.code))
        .map((kp) => ({
          ...kp,
          displayName: ocrLanguageDisplayName(t, i18n, kp.code, kp.fb2Lang),
        }))
        .sort((a, b) => a.displayName.localeCompare(b.displayName, i18n.language || 'en')),
    [i18n, installedCodeSet, knownPacks, t],
  );

  const defaultBaseLang = trainablePacks[0]?.code ?? installedPacks[0]?.code ?? 'eng';

  const [selectedId, setSelectedId] = useState<string>(() => trainedFonts[0]?.id ?? '');
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState('');
  const [newBaseLang, setNewBaseLang] = useState(defaultBaseLang);
  const [createTouched, setCreateTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  const selectedFont = useMemo(
    () => trainedFonts.find((f) => f.id === selectedId) ?? trainedFonts[0] ?? null,
    [selectedId, trainedFonts],
  );
  const isSelectedDefault = Boolean(
    selectedFont && selectedFont.hasModel && defaultFontId === selectedFont.id,
  );
  const createNameError = validateProjectFontName(newName, trainedFonts);

  const baseLangLabel = (code: string): string => {
    const match =
      installedPacks.find((p) => p.code === code)?.fb2Lang ??
      knownPacks.find((kp) => kp.code === code)?.fb2Lang;
    return formatOcrLanguageLabel(t, i18n, code, match);
  };

  const handleCreate = async () => {
    setCreateTouched(true);
    if (createNameError) return;
    setErrorText(null);
    setBusy(true);
    try {
      const created = await workspace.createFont({
        name: newName.trim(),
        baseLanguage: newBaseLang || defaultBaseLang,
      });
      if (created) {
        setSelectedId(created.id);
        setCreating(false);
        setNewName('');
        setCreateTouched(false);
      }
    } catch (error) {
      setErrorText(errorDetail(error));
    } finally {
      setBusy(false);
    }
  };

  const handleRename = async () => {
    if (!selectedFont || busy) return;
    setErrorText(null);
    const answer = await ctx.dialogs.showInput({
      caption: t('ocrTraining.manager.renameCaption'),
      prompt: t('ocrTraining.manager.renamePrompt'),
      defaultValue: selectedFont.name,
      buttons: 'okCancel',
      validate: (value) => {
        const err = validateProjectFontName(value, trainedFonts, selectedFont.id);
        if (err === 'empty') return t('ocrTraining.trainer.nameErrorEmpty');
        if (err === 'tooLong') return t('ocrTraining.trainer.nameErrorTooLong');
        if (err === 'duplicate') return t('ocrTraining.trainer.nameErrorDuplicate');
        return null;
      },
      testId: 'ocr-trained-font-rename-input',
    });
    if (answer.button !== 'ok') return;
    const trimmed = answer.value.trim();
    if (!trimmed || trimmed === selectedFont.name) return;
    workspace.renameFont(selectedFont.id, trimmed);
  };

  const handleToggleDefault = () => {
    if (!selectedFont || busy) return;
    setErrorText(null);
    if (isSelectedDefault) {
      workspace.setDefaultFont(null);
    } else if (selectedFont.hasModel) {
      workspace.setDefaultFont(selectedFont.id);
    }
  };

  const handleDelete = async () => {
    if (!selectedFont || !project || busy) return;
    setErrorText(null);
    const affectedCount = countAreasUsingProjectFont(project, selectedFont.id);
    const message =
      affectedCount > 0
        ? t('ocrTraining.manager.deleteConfirmUsed', {
            name: selectedFont.name,
            count: affectedCount,
            base: baseLangLabel(selectedFont.baseLanguage),
          })
        : t('ocrTraining.manager.deleteConfirmUnused', { name: selectedFont.name });
    const answer = await ctx.dialogs.showMessage({
      text: message,
      caption: t('ocrTraining.manager.deleteCaption'),
      buttons: 'yesNo',
      defaultButton: 'no',
      icon: 'warning',
      testId: 'ocr-trained-font-delete-confirm',
    });
    if (answer !== 'yes') return;
    workspace.deleteFont(selectedFont.id);
  };

  const handleExport = async () => {
    if (!selectedFont || !selectedFont.hasModel || busy) return;
    setErrorText(null);
    setBusy(true);
    try {
      await workspace.exportFont(selectedFont);
    } catch (error) {
      setErrorText(t('ocrTraining.export.errorFailed', { reason: errorDetail(error) }));
    } finally {
      setBusy(false);
    }
  };

  const handleInstall = async () => {
    if (!selectedFont || !selectedFont.hasModel || busy) return;
    setErrorText(null);
    setBusy(true);
    try {
      await workspace.installFont(selectedFont);
    } catch (error) {
      setErrorText(t('ocrTraining.install.errorFailed', { reason: errorDetail(error) }));
    } finally {
      setBusy(false);
    }
  };

  const buttons: DialogButton[] = [
    {
      id: 'close',
      testId: 'ocr-trained-fonts-close',
      label: t('ocrTraining.manager.closeButton'),
      title: t('tip.ocrTraining.managerClose'),
      disabled: busy,
      onClick: () => onResolve(null),
    },
  ];

  return (
    <Dialog
      title={t('ocrTraining.manager.title')}
      buttons={buttons}
      defaultButtonId={null}
      cancelButtonId="close"
      testId="ocr-trained-fonts-dialog"
      className="mfbe-ocr-modal-dialog mfbe-ocr-trained-fonts-dialog"
      closeLabel={t('dialog.buttons.close')}
    >
      <p className="mfbe-ocr-dialog-lead">{t('ocrTraining.manager.lead')}</p>

      {errorText ? (
        <div className="mfbe-ocr-inline-error" role="alert" data-testid="ocr-trained-fonts-error">
          {errorText}
        </div>
      ) : null}

      {creating ? (
        <div className="mfbe-ocr-training-create-card" data-testid="ocr-trained-fonts-create-form">
          <p className="mfbe-ocr-training-create-title">
            {t('ocrTraining.trainer.createFormTitle')}
          </p>
          <div className="mfbe-ocr-training-create-grid">
            <label className="mfbe-ocr-training-stack-field">
              <span>{t('ocrTraining.trainer.fontNameLabel')}</span>
              <input
                type="text"
                className="mfbe-ocr-training-input"
                value={newName}
                placeholder={t('ocrTraining.trainer.fontNamePlaceholder')}
                maxLength={80}
                disabled={busy}
                data-testid="ocr-trained-fonts-new-name"
                {...tip(t('tip.ocrTraining.newFontName'))}
                onChange={(event) => {
                  setNewName(event.target.value);
                  setCreateTouched(true);
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    event.stopPropagation();
                    void handleCreate();
                  }
                }}
              />
            </label>
            <label className="mfbe-ocr-training-stack-field">
              <span>{t('ocrTraining.trainer.baseLangLabel')}</span>
              <select
                className="mfbe-ocr-tb-select"
                value={newBaseLang}
                disabled={busy}
                data-testid="ocr-trained-fonts-new-base"
                {...tip(t('tip.ocrTraining.newFontBaseLang'))}
                onChange={(event) => setNewBaseLang(event.target.value)}
              >
                {trainablePacks.length > 0 ? (
                  <optgroup label={t('ocrTraining.picker.trainableGroup')}>
                    {trainablePacks.map((pack) => (
                      <option key={pack.code} value={pack.code}>
                        {formatOcrLanguageLabel(t, i18n, pack.code, pack.fb2Lang)}
                      </option>
                    ))}
                  </optgroup>
                ) : null}
                {nonTrainablePacks.length > 0 ? (
                  <optgroup label={t('ocrTraining.picker.nonTrainableGroup')}>
                    {nonTrainablePacks.map((pack) => (
                      <option key={pack.code} value={pack.code}>
                        {formatOcrLanguageLabel(t, i18n, pack.code, pack.fb2Lang)}
                      </option>
                    ))}
                  </optgroup>
                ) : null}
                {uninstalledKnownPacks.length > 0 ? (
                  <optgroup label={t('ocrTraining.picker.notInstalledGroup')}>
                    {uninstalledKnownPacks.map((kp) => (
                      <option key={kp.code} value={kp.code}>
                        {`${kp.displayName} (${kp.code})`}
                      </option>
                    ))}
                  </optgroup>
                ) : null}
              </select>
            </label>
          </div>
          {createTouched && createNameError ? (
            <div
              className="mfbe-ocr-inline-error"
              role="alert"
              data-testid="ocr-trained-fonts-create-error"
            >
              {t(
                createNameError === 'empty'
                  ? 'ocrTraining.trainer.nameErrorEmpty'
                  : createNameError === 'tooLong'
                    ? 'ocrTraining.trainer.nameErrorTooLong'
                    : 'ocrTraining.trainer.nameErrorDuplicate',
              )}
            </div>
          ) : null}
          <div className="mfbe-ocr-lang-prompt-actions">
            <button
              type="button"
              className="mfbe-button mfbe-button-default"
              disabled={Boolean(createNameError) || busy}
              data-testid="ocr-trained-fonts-create-confirm"
              {...tip(t('tip.ocrTraining.createFontConfirm'))}
              onClick={() => void handleCreate()}
            >
              {t('ocrTraining.trainer.createConfirmButton')}
            </button>
            <button
              type="button"
              className="mfbe-button"
              disabled={busy}
              data-testid="ocr-trained-fonts-create-cancel"
              {...tip(t('tip.ocrTraining.createFontCancel'))}
              onClick={() => {
                setCreating(false);
                setCreateTouched(false);
              }}
            >
              {t('ocrTraining.trainer.createCancelButton')}
            </button>
          </div>
        </div>
      ) : null}

      <div className="mfbe-ocr-fonts-manager-layout">
        <div
          className="mfbe-ocr-fonts-manager-list"
          role="listbox"
          aria-label={t('ocrTraining.manager.title')}
          data-testid="ocr-trained-fonts-list"
        >
          {trainedFonts.length === 0 ? (
            <p className="mfbe-ocr-muted-hint" data-testid="ocr-trained-fonts-empty">
              {t('ocrTraining.manager.emptyState')}
            </p>
          ) : (
            trainedFonts.map((font) => {
              const isSelected = selectedFont?.id === font.id;
              const isDefault = font.hasModel && defaultFontId === font.id;
              const confirmedLines = countConfirmedTrainingLines(font.samples);
              const assignedAreas = project ? countAreasUsingProjectFont(project, font.id) : 0;
              return (
                <button
                  key={font.id}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  className={`mfbe-ocr-fonts-manager-row${isSelected ? ' mfbe-ocr-fonts-manager-row-selected' : ''}`}
                  data-testid={`ocr-trained-font-row-${font.id}`}
                  data-selected={isSelected ? 'true' : 'false'}
                  data-default={isDefault ? 'true' : 'false'}
                  {...tip(t('tip.ocrTraining.managerFontRow'))}
                  onClick={() => setSelectedId(font.id)}
                >
                  <div className="mfbe-ocr-fonts-manager-row-top">
                    <span className="mfbe-ocr-fonts-manager-row-name">{font.name}</span>
                    {isDefault ? (
                      <span
                        className="mfbe-ocr-badge mfbe-ocr-badge-project-font"
                        data-testid={`ocr-trained-font-default-badge-${font.id}`}
                      >
                        {t('ocrTraining.manager.defaultBadge')}
                      </span>
                    ) : null}
                    <span className="mfbe-ocr-badge">
                      {font.hasModel && font.iteration > 0
                        ? t('ocrTraining.manager.iterationBadge', { iteration: font.iteration })
                        : t('ocrTraining.manager.notTrainedBadge')}
                    </span>
                  </div>
                  <div className="mfbe-ocr-fonts-manager-row-meta">
                    <span>
                      {t('ocrTraining.manager.baseLabel', {
                        language: baseLangLabel(font.baseLanguage),
                      })}
                    </span>
                    {font.hasModel ? (
                      <span>
                        {t('ocrTraining.manager.cerSummary', {
                          baseline: formatCerPercent(font.baselineCer),
                          trained: formatCerPercent(font.trainedCer),
                        })}
                      </span>
                    ) : null}
                    <span>{t('ocrTraining.manager.samplesCount', { count: confirmedLines })}</span>
                    {assignedAreas > 0 ? (
                      <span>
                        {t('ocrTraining.manager.assignedAreas', { count: assignedAreas })}
                      </span>
                    ) : null}
                  </div>
                </button>
              );
            })
          )}
        </div>

        <div className="mfbe-ocr-fonts-manager-actions">
          <button
            type="button"
            className="mfbe-button"
            disabled={busy}
            data-testid="ocr-trained-fonts-create"
            {...tip(t('tip.ocrTraining.newFont'))}
            onClick={() => {
              setCreating((prev) => !prev);
              setCreateTouched(false);
            }}
          >
            {t('ocrTraining.manager.createButton')}
          </button>
          <button
            type="button"
            className="mfbe-button mfbe-button-default"
            disabled={!selectedFont || busy}
            data-testid="ocr-trained-fonts-open-trainer"
            {...tip(t('tip.ocrTraining.managerOpenTrainer'))}
            onClick={() => {
              if (selectedFont) onResolve({ openInTrainerFontId: selectedFont.id });
            }}
          >
            {t('ocrTraining.manager.openTrainerButton')}
          </button>
          <button
            type="button"
            className="mfbe-button"
            disabled={!selectedFont || busy}
            data-testid="ocr-trained-fonts-rename"
            {...tip(t('tip.ocrTraining.managerRename'))}
            onClick={() => void handleRename()}
          >
            {t('ocrTraining.manager.renameButton')}
          </button>
          <button
            type="button"
            className="mfbe-button"
            disabled={!selectedFont || (!selectedFont.hasModel && !isSelectedDefault) || busy}
            data-testid="ocr-trained-fonts-toggle-default"
            {...tip(t('tip.ocrTraining.managerToggleDefault'))}
            onClick={handleToggleDefault}
          >
            {isSelectedDefault
              ? t('ocrTraining.manager.clearDefaultButton')
              : t('ocrTraining.manager.setDefaultButton')}
          </button>
          <button
            type="button"
            className="mfbe-button"
            disabled={!selectedFont || !selectedFont.hasModel || busy || !ctx.rpc}
            data-testid="ocr-trained-fonts-export"
            {...tip(t('tip.ocrTraining.managerExport'))}
            onClick={() => void handleExport()}
          >
            {t('ocrTraining.manager.exportButton')}
          </button>
          <button
            type="button"
            className="mfbe-button"
            disabled={!selectedFont || !selectedFont.hasModel || busy || !ctx.rpc}
            data-testid="ocr-trained-fonts-install"
            {...tip(t('tip.ocrTraining.managerInstall'))}
            onClick={() => void handleInstall()}
          >
            {t('ocrTraining.manager.installButton')}
          </button>
          <button
            type="button"
            className="mfbe-button"
            disabled={!selectedFont || busy}
            data-testid="ocr-trained-fonts-delete"
            {...tip(t('tip.ocrTraining.managerDelete'))}
            onClick={() => void handleDelete()}
          >
            {t('ocrTraining.manager.deleteButton')}
          </button>
        </div>
      </div>

      <p className="mfbe-ocr-muted-hint">{t('ocrTraining.manager.defaultNote')}</p>
    </Dialog>
  );
}
