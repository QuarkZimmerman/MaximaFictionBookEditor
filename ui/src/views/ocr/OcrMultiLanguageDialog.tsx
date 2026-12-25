/**
 * **OCR Multi-Language & Project Default Language Picker** dialog for Manual OCR mode
 * (feature 027, T072): lets users combine 1..4 installed packs and/or trained project fonts
 * (e.g., `Russian + English` or `Russian Font 1 + English`) on a single area or as the
 * project-wide default inherited by all `Auto` areas.
 */

import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import type { CommandContext } from '@/app/commands';
import { tip } from '@/app/tooltips';
import { Dialog, type DialogButton } from '@/dialogs/Dialog';
import { ocrLanguageDisplayName } from '@/features/ocr/ocrLanguageDisplay';
import { useOcrCatalog } from '@/features/ocr/workspace/ocrCatalogStore';
import {
  findProjectTrainedFont,
  formatLanguageSpec,
  MAX_MULTI_LANGUAGE_TOKENS,
  parseLanguageTokens,
  parseProjectFontId,
  projectFontLanguageCode,
} from '@/features/ocr/workspace/ocrFontTrainingHelpers';
import { useAppState } from '@/model/store';

import './ocrWorkspace.css';

export interface OcrMultiLanguageDialogResult {
  /** Canonical `+`-separated language spec, or `''` for Auto detection in `'project'` mode. */
  languageSpec: string;
  /** When true in `'area'` mode, also applies `languageSpec` as `project.defaultLanguage`. */
  alsoSetProjectDefault?: boolean;
}

export interface OcrMultiLanguageDialogProps {
  ctx: CommandContext;
  mode: 'area' | 'project';
  /** Initial tokens pre-checked in the dialog (empty in `'project'` mode means Auto detect). */
  initialSpec: string;
  onResolve: (result: OcrMultiLanguageDialogResult | null) => void;
}

export function OcrMultiLanguageDialog({
  ctx,
  mode,
  initialSpec,
  onResolve,
}: OcrMultiLanguageDialogProps) {
  const { t, i18n } = useTranslation();
  const ocrState = useAppState((s) => s.ocrState, ctx.store);
  const settings = useAppState((s) => s.settings, ctx.store);
  const { packs: installedPacks, knownPacks } = useOcrCatalog(ctx.rpc, ctx.store);

  const project = ocrState?.project ?? null;
  const trainedFonts = useMemo(
    () => (project?.trainedFonts ?? []).filter((f) => f.hasModel),
    [project?.trainedFonts],
  );
  const installedCodeSet = useMemo(
    () => new Set(installedPacks.map((p) => p.code)),
    [installedPacks],
  );
  const enabledLanguages = settings?.ocr?.enabledLanguages;
  const enabledCodeSet = useMemo(
    () => (enabledLanguages ? new Set(enabledLanguages) : null),
    [enabledLanguages],
  );

  const initialTokens = useMemo(() => parseLanguageTokens(initialSpec), [initialSpec]);
  const [useAutoDetect, setUseAutoDetect] = useState<boolean>(
    mode === 'project' && initialTokens.length === 0,
  );
  const [selectedTokens, setSelectedTokens] = useState<string[]>(() => {
    if (initialTokens.length > 0) return initialTokens;
    // Pre-check up to 2 enabled installed packs when opening an empty combination so a user
    // picking "Multiple languages..." gets a fast starting point.
    const enabled = installedPacks.filter(
      (p) => enabledCodeSet === null || enabledCodeSet.has(p.code),
    );
    return enabled.slice(0, Math.min(2, enabled.length)).map((p) => p.code);
  });
  const [alsoSetProjectDefault, setAlsoSetProjectDefault] = useState<boolean>(false);

  const enabledPacks = useMemo(
    () => installedPacks.filter((p) => enabledCodeSet === null || enabledCodeSet.has(p.code)),
    [enabledCodeSet, installedPacks],
  );
  const disabledPacks = useMemo(
    () => installedPacks.filter((p) => enabledCodeSet !== null && !enabledCodeSet.has(p.code)),
    [enabledCodeSet, installedPacks],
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

  const formatTokenLabel = (tok: string): string => {
    const pfId = parseProjectFontId(tok);
    if (pfId) {
      const font = findProjectTrainedFont(project, pfId);
      return font
        ? t('ocrTraining.picker.projectFontOption', { name: font.name, base: font.baseLanguage })
        : tok;
    }
    const pack = installedPacks.find((p) => p.code === tok);
    const known = knownPacks.find((kp) => kp.code === tok);
    const name = ocrLanguageDisplayName(t, i18n, tok, pack?.fb2Lang ?? known?.fb2Lang);
    return `${name} (${tok})`;
  };

  const toggleToken = (tok: string) => {
    setUseAutoDetect(false);
    setSelectedTokens((prev) => {
      if (prev.includes(tok)) {
        return prev.filter((item) => item !== tok);
      }
      if (prev.length >= MAX_MULTI_LANGUAGE_TOKENS) return prev;
      return [...prev, tok];
    });
  };

  const moveToken = (index: number, delta: -1 | 1) => {
    setSelectedTokens((prev) => {
      const target = index + delta;
      if (target < 0 || target >= prev.length) return prev;
      const next = prev.slice();
      const item = next[index]!;
      next[index] = next[target]!;
      next[target] = item;
      return next;
    });
  };

  const canConfirm =
    mode === 'project' ? useAutoDetect || selectedTokens.length >= 1 : selectedTokens.length >= 1;
  const atMaxTokens = selectedTokens.length >= MAX_MULTI_LANGUAGE_TOKENS;

  const handleConfirm = () => {
    if (!canConfirm) return;
    if (mode === 'project' && useAutoDetect) {
      onResolve({ languageSpec: '' });
      return;
    }
    const spec = formatLanguageSpec(selectedTokens, '');
    if (!spec) return;
    onResolve({
      languageSpec: spec,
      ...(mode === 'area' ? { alsoSetProjectDefault } : {}),
    });
  };

  const buttons: DialogButton[] = [
    {
      id: 'ok',
      label: t('dialog.buttons.ok'),
      disabled: !canConfirm,
      title: t('tip.ocrTraining.multiLangApply'),
      testId: 'ocr-multilang-ok',
      onClick: handleConfirm,
    },
    {
      id: 'cancel',
      label: t('dialog.buttons.cancel'),
      title: t('tip.ocrTraining.multiLangCancel'),
      testId: 'ocr-multilang-cancel',
      onClick: () => onResolve(null),
    },
  ];

  const checklistDisabled = mode === 'project' && useAutoDetect;

  return (
    <Dialog
      title={t(
        mode === 'project'
          ? 'ocrTraining.multiLang.projectTitle'
          : 'ocrTraining.multiLang.areaTitle',
      )}
      className="mfbe-ocr-modal-dialog mfbe-ocr-multilang-dialog"
      testId="ocr-multilang-dialog"
      buttons={buttons}
      defaultButtonId="ok"
      cancelButtonId="cancel"
      closeLabel={t('dialog.buttons.close')}
    >
      <div className="mfbe-ocr-multilang-body">
        <p className="mfbe-ocr-multilang-lead">
          {t(
            mode === 'project'
              ? 'ocrTraining.multiLang.projectLead'
              : 'ocrTraining.multiLang.areaLead',
            { max: MAX_MULTI_LANGUAGE_TOKENS },
          )}
        </p>

        {mode === 'project' ? (
          <div
            className="mfbe-ocr-training-radio-group"
            role="radiogroup"
            aria-label={t('ocrTraining.multiLang.projectModeAria')}
          >
            <label className="mfbe-ocr-training-radio-label">
              <input
                type="radio"
                name="ocr-project-lang-mode"
                checked={useAutoDetect}
                data-testid="ocr-multilang-mode-auto"
                {...tip(t('tip.ocrTraining.multiLangModeAuto'))}
                onChange={() => setUseAutoDetect(true)}
              />
              <span>{t('ocrTraining.multiLang.modeAuto')}</span>
            </label>
            <label className="mfbe-ocr-training-radio-label">
              <input
                type="radio"
                name="ocr-project-lang-mode"
                checked={!useAutoDetect}
                data-testid="ocr-multilang-mode-custom"
                {...tip(t('tip.ocrTraining.multiLangModeCustom'))}
                onChange={() => setUseAutoDetect(false)}
              />
              <span>{t('ocrTraining.multiLang.modeCustom')}</span>
            </label>
          </div>
        ) : null}

        {!checklistDisabled ? (
          <div className="mfbe-ocr-multilang-selected" data-testid="ocr-multilang-selected">
            <div className="mfbe-ocr-multilang-section-title">
              {t('ocrTraining.multiLang.selectedOrderTitle', {
                count: selectedTokens.length,
                max: MAX_MULTI_LANGUAGE_TOKENS,
              })}
            </div>
            {selectedTokens.length === 0 ? (
              <div className="mfbe-ocr-multilang-empty">
                {t('ocrTraining.multiLang.noneSelected')}
              </div>
            ) : (
              <div className="mfbe-ocr-multilang-chips">
                {selectedTokens.map((tok, idx) => (
                  <div
                    key={tok}
                    className="mfbe-ocr-multilang-chip"
                    data-testid={`ocr-multilang-chip-${tok}`}
                  >
                    <span className="mfbe-ocr-multilang-chip-role">
                      {idx === 0 ? t('ocrTraining.multiLang.primaryTag') : `+${idx}`}
                    </span>
                    <span className="mfbe-ocr-multilang-chip-label">{formatTokenLabel(tok)}</span>
                    <button
                      type="button"
                      className="mfbe-ocr-tb-btn mfbe-ocr-tb-btn-compact"
                      disabled={idx === 0}
                      data-testid={`ocr-multilang-up-${tok}`}
                      {...tip(t('tip.ocrTraining.multiLangMoveUp'))}
                      onClick={() => moveToken(idx, -1)}
                    >
                      {t('ocrTraining.accuracy.moveUpButton')}
                    </button>
                    <button
                      type="button"
                      className="mfbe-ocr-tb-btn mfbe-ocr-tb-btn-compact"
                      disabled={idx + 1 >= selectedTokens.length}
                      data-testid={`ocr-multilang-down-${tok}`}
                      {...tip(t('tip.ocrTraining.multiLangMoveDown'))}
                      onClick={() => moveToken(idx, 1)}
                    >
                      {t('ocrTraining.accuracy.moveDownButton')}
                    </button>
                    <button
                      type="button"
                      className="mfbe-ocr-tb-btn mfbe-ocr-tb-btn-compact mfbe-ocr-tb-btn-danger"
                      data-testid={`ocr-multilang-remove-${tok}`}
                      {...tip(t('tip.ocrTraining.multiLangRemove'))}
                      onClick={() => toggleToken(tok)}
                    >
                      {t('ocrTraining.trainer.lineRemoveButton')}
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        ) : null}

        <div
          className={`mfbe-ocr-multilang-groups${checklistDisabled ? ' mfbe-ocr-multilang-groups-disabled' : ''}`}
        >
          {trainedFonts.length > 0 ? (
            <div className="mfbe-ocr-multilang-group">
              <div className="mfbe-ocr-multilang-section-title">
                {t('ocrTraining.picker.projectFontsGroup')}
              </div>
              {trainedFonts.map((font) => {
                const tok = projectFontLanguageCode(font.id);
                const checked = selectedTokens.includes(tok);
                return (
                  <label key={tok} className="mfbe-ocr-multilang-option">
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={checklistDisabled || (!checked && atMaxTokens)}
                      data-testid={`ocr-multilang-opt-${tok}`}
                      {...tip(t('tip.ocrTraining.multiLangToggle'))}
                      onChange={() => toggleToken(tok)}
                    />
                    <span>
                      {t('ocrTraining.picker.projectFontOption', {
                        name: font.name,
                        base: font.baseLanguage,
                      })}
                    </span>
                  </label>
                );
              })}
            </div>
          ) : null}

          {enabledPacks.length > 0 ? (
            <div className="mfbe-ocr-multilang-group">
              <div className="mfbe-ocr-multilang-section-title">
                {t('ocrTraining.picker.installedGroup')}
              </div>
              {enabledPacks.map((pack) => {
                const checked = selectedTokens.includes(pack.code);
                const name = ocrLanguageDisplayName(t, i18n, pack.code, pack.fb2Lang);
                return (
                  <label key={pack.code} className="mfbe-ocr-multilang-option">
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={checklistDisabled || (!checked && atMaxTokens)}
                      data-testid={`ocr-multilang-opt-${pack.code}`}
                      {...tip(t('tip.ocrTraining.multiLangToggle'))}
                      onChange={() => toggleToken(pack.code)}
                    />
                    <span>{`${name} (${pack.code})`}</span>
                  </label>
                );
              })}
            </div>
          ) : null}

          {disabledPacks.length > 0 ? (
            <div className="mfbe-ocr-multilang-group">
              <div className="mfbe-ocr-multilang-section-title">
                {t('ocrTraining.picker.disabledGroup')}
              </div>
              {disabledPacks.map((pack) => {
                const checked = selectedTokens.includes(pack.code);
                const name = ocrLanguageDisplayName(t, i18n, pack.code, pack.fb2Lang);
                return (
                  <label key={pack.code} className="mfbe-ocr-multilang-option">
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={checklistDisabled || (!checked && atMaxTokens)}
                      data-testid={`ocr-multilang-opt-${pack.code}`}
                      {...tip(t('tip.ocrTraining.multiLangToggle'))}
                      onChange={() => toggleToken(pack.code)}
                    />
                    <span>{t('ocrTraining.picker.disabledOption', { name, code: pack.code })}</span>
                  </label>
                );
              })}
            </div>
          ) : null}

          {uninstalledKnownPacks.length > 0 ? (
            <div className="mfbe-ocr-multilang-group">
              <div className="mfbe-ocr-multilang-section-title">
                {t('ocrTraining.picker.notInstalledGroup')}
              </div>
              {uninstalledKnownPacks.map((kp) => {
                const checked = selectedTokens.includes(kp.code);
                return (
                  <label key={kp.code} className="mfbe-ocr-multilang-option">
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={checklistDisabled || (!checked && atMaxTokens)}
                      data-testid={`ocr-multilang-opt-${kp.code}`}
                      {...tip(t('tip.ocrTraining.multiLangToggle'))}
                      onChange={() => toggleToken(kp.code)}
                    />
                    <span>{`${kp.displayName} (${kp.code})`}</span>
                  </label>
                );
              })}
            </div>
          ) : null}
        </div>

        {mode === 'area' ? (
          <label className="mfbe-ocr-multilang-option mfbe-ocr-multilang-also-default">
            <input
              type="checkbox"
              checked={alsoSetProjectDefault}
              disabled={selectedTokens.length === 0}
              data-testid="ocr-multilang-also-project-default"
              {...tip(t('tip.ocrTraining.multiLangAlsoDefault'))}
              onChange={(event) => setAlsoSetProjectDefault(event.target.checked)}
            />
            <span>{t('ocrTraining.multiLang.alsoSetProjectDefault')}</span>
          </label>
        ) : null}
      </div>
    </Dialog>
  );
}
