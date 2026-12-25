/**
 * **Project & Global OCR Word List and Post-OCR Substitution Rules** dialog for Manual OCR mode
 * (feature 027, T044; US4; FR-022, FR-023, FR-024).
 *
 * Lives exclusively inside the lazy `ocr-editor` chunk (`src/views/ocr/`). Supports both
 * `'project'` mode (`.fb2ocr` v3 per-book vocabulary & rules, inherited Global preview,
 * "Overridden by project" badge, per-rule Suppress toggle, Copy to Global, and Apply to Unedited
 * Areas) and `'global'` mode (`<Config>/ocr-accuracy.json` with optional Language scopes), plus
 * inline validation and live `ocrAccuracy.testRules` preview.
 */

import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import type { CommandContext } from '@/app/commands';
import { tip } from '@/app/tooltips';
import { Dialog, type DialogButton } from '@/dialogs/Dialog';
import { formatOcrLanguageLabel, ocrLanguageDisplayName } from '@/features/ocr/ocrLanguageDisplay';
import {
  buildEffectivePreviewRules,
  copyProjectRuleToGlobal,
  generateSubstitutionRuleId,
  isGlobalRuleOverriddenByProject,
  mergeProjectWordsIntoGlobal,
  normalizeLanguageScope,
  normalizeProjectAccuracy,
  parseWordListText,
} from '@/features/ocr/workspace/ocrAccuracyHelpers';
import { useOcrCatalog } from '@/features/ocr/workspace/ocrCatalogStore';
import { RpcError } from '@/rpc/client';
import {
  RpcErrorCode,
  type OcrProjectAccuracyConfig,
  type OcrRuleValidationError,
  type OcrSubstitutionRule,
  type OcrWordEntry,
} from '@/rpc/types';

import './ocrWorkspace.css';

export type OcrAccuracyDialogMode = 'project' | 'global';
export type OcrAccuracyDialogTab = 'words' | 'rules';

export interface OcrAccuracyWorkspaceActions {
  saveProjectAccuracy: (accuracy: OcrProjectAccuracyConfig) => boolean;
  flushSync: () => Promise<void>;
  applySubstitutionRules: () => Promise<{ updatedAreas: number; updatedPages: number } | null>;
}

export interface OcrAccuracyDialogProps {
  mode: OcrAccuracyDialogMode;
  ctx: CommandContext;
  workspace?: OcrAccuracyWorkspaceActions;
  initialTab?: OcrAccuracyDialogTab;
  prefillFind?: string;
  onClose: () => void;
}

interface RuleTestPreviewState {
  outputText: string;
  appliedCount: number;
  ruleErrors: OcrRuleValidationError[];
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

function moveItem<T>(items: readonly T[], index: number, delta: -1 | 1): T[] {
  const target = index + delta;
  if (target < 0 || target >= items.length) return [...items];
  const next = items.slice();
  const [moved] = next.splice(index, 1);
  if (moved === undefined) return [...items];
  next.splice(target, 0, moved);
  return next;
}

export function OcrAccuracyDialog({
  mode,
  ctx,
  workspace,
  initialTab,
  prefillFind,
  onClose,
}: OcrAccuracyDialogProps) {
  const { t, i18n } = useTranslation();
  const { packs: installedPacks, knownPacks } = useOcrCatalog(ctx.rpc, ctx.store);

  const initialProjectConfig = useMemo(() => {
    const base = normalizeProjectAccuracy(ctx.store.getState().ocrState?.project.accuracy);
    if (mode === 'project' && prefillFind !== undefined) {
      const addedRule: OcrSubstitutionRule = {
        id: generateSubstitutionRuleId('psr', base.rules),
        find: prefillFind,
        replace: '',
        matchCase: true,
        regex: false,
        enabled: true,
      };
      return {
        ...base,
        rules: [...base.rules, addedRule],
      };
    }
    return base;
  }, [ctx.store, mode, prefillFind]);

  const prefilledRuleIndex =
    mode === 'project' && prefillFind !== undefined ? initialProjectConfig.rules.length - 1 : -1;

  const [activeTab, setActiveTab] = useState<OcrAccuracyDialogTab>(
    () => initialTab ?? (prefillFind !== undefined ? 'rules' : 'words'),
  );

  // Project draft state
  const [projectWordsText, setProjectWordsText] = useState<string>(() =>
    initialProjectConfig.words.join('\n'),
  );
  const [includeGlobalWords, setIncludeGlobalWords] = useState<boolean>(
    initialProjectConfig.includeGlobalWords,
  );
  const [applyGlobalRules, setApplyGlobalRules] = useState<boolean>(
    initialProjectConfig.applyGlobalRules,
  );
  const [suppressedGlobalRuleIds, setSuppressedGlobalRuleIds] = useState<string[]>(
    initialProjectConfig.suppressedGlobalRuleIds,
  );
  const [projectRules, setProjectRules] = useState<OcrSubstitutionRule[]>(
    initialProjectConfig.rules,
  );

  // Global state (editable in global mode, read-only/inherited & copy target in project mode)
  const [globalWords, setGlobalWords] = useState<OcrWordEntry[]>([]);
  const [globalRules, setGlobalRules] = useState<OcrSubstitutionRule[]>([]);
  const [globalLoaded, setGlobalLoaded] = useState<boolean>(() => !ctx.rpc);
  const loadingGlobal = Boolean(ctx.rpc) && !globalLoaded;

  // Validation, status, and live test preview state
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [statusText, setStatusText] = useState<string | null>(null);
  const [invalidRuleIds, setInvalidRuleIds] = useState<Set<string>>(() => new Set());
  const [testInput, setTestInput] = useState('');
  const [testLanguage, setTestLanguage] = useState('all');
  const [testResult, setTestResult] = useState<RuleTestPreviewState | null>(null);

  useEffect(() => {
    const rpc = ctx.rpc;
    if (!rpc) return;
    let active = true;
    rpc
      .call('ocrAccuracy.getGlobal', {})
      .then((res) => {
        if (!active) return;
        setGlobalWords(
          (res.words ?? []).map((entry) => ({
            word: entry.word,
            language: normalizeLanguageScope(entry.language),
          })),
        );
        setGlobalRules(
          (res.rules ?? []).map((rule) => ({
            ...rule,
            language: normalizeLanguageScope(rule.language),
          })),
        );
      })
      .catch((error) => {
        if (!active) return;
        setErrorText(
          t('ocrTraining.accuracy.errorLoadGlobalFailed', { reason: errorDetail(error) }),
        );
      })
      .finally(() => {
        if (active) setGlobalLoaded(true);
      });
    return () => {
      active = false;
    };
  }, [ctx.rpc, t]);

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

  const languageLabel = (code: string | undefined): string => {
    const scope = normalizeLanguageScope(code);
    if (scope === 'all') return t('ocrTraining.accuracy.allLanguagesOption');
    const fb2Lang =
      installedPacks.find((p) => p.code === scope)?.fb2Lang ??
      knownPacks.find((kp) => kp.code === scope)?.fb2Lang;
    return formatOcrLanguageLabel(t, i18n, scope, fb2Lang);
  };

  const renderLanguageOptions = (currentValue: string) => {
    const scope = normalizeLanguageScope(currentValue);
    const hasCustom =
      scope !== 'all' &&
      !installedCodeSet.has(scope) &&
      !uninstalledKnownPacks.some((kp) => kp.code === scope);
    return (
      <>
        <option value="all">{t('ocrTraining.accuracy.allLanguagesOption')}</option>
        {installedPacks.length > 0 ? (
          <optgroup label={t('ocrTraining.picker.installedGroup')}>
            {installedPacks.map((pack) => (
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
        {hasCustom ? <option value={scope}>{scope}</option> : null}
      </>
    );
  };

  const parsedProjectWords = useMemo(() => parseWordListText(projectWordsText), [projectWordsText]);
  const activeRules = mode === 'project' ? projectRules : globalRules;
  const setActiveRules = mode === 'project' ? setProjectRules : setGlobalRules;
  const activeGlobalRules = useMemo(
    () => globalRules.filter((rule) => rule.enabled && rule.find.length > 0),
    [globalRules],
  );

  const clearFeedback = () => {
    setErrorText(null);
    setStatusText(null);
    setInvalidRuleIds(new Set());
  };

  const buildCurrentProjectAccuracy = (): OcrProjectAccuracyConfig => ({
    includeGlobalWords,
    applyGlobalRules,
    suppressedGlobalRuleIds: [...suppressedGlobalRuleIds],
    words: parsedProjectWords,
    rules: projectRules.map((rule) => ({
      id: rule.id,
      find: rule.find,
      replace: rule.replace,
      matchCase: Boolean(rule.matchCase),
      regex: Boolean(rule.regex),
      enabled: Boolean(rule.enabled),
    })),
  });

  const validateRulesBeforeSave = async (
    rules: readonly OcrSubstitutionRule[],
  ): Promise<boolean> => {
    const emptyIdx = rules.findIndex((rule) => rule.find.length === 0);
    if (emptyIdx >= 0) {
      const badRule = rules[emptyIdx]!;
      setInvalidRuleIds(new Set([badRule.id]));
      setErrorText(t('ocrTraining.accuracy.errorEmptyFind', { row: emptyIdx + 1 }));
      setActiveTab('rules');
      return false;
    }

    // Validate PCRE2 regex syntax via core in project mode (global mode also validates in saveGlobal).
    const regexRules = rules
      .map((rule, index) => ({ rule, index }))
      .filter((entry) => entry.rule.regex);
    if (mode === 'project' && ctx.rpc && regexRules.length > 0) {
      const probe = await ctx.rpc.call('ocrAccuracy.testRules', {
        sampleText: '',
        rules: regexRules.map((entry) => ({
          ...entry.rule,
          enabled: true,
          language: 'all',
        })),
      });
      if (probe.ruleErrors.length > 0) {
        const first = probe.ruleErrors[0]!;
        const badIdx = rules.findIndex((r) => r.id === first.ruleId);
        setInvalidRuleIds(new Set(probe.ruleErrors.map((e) => e.ruleId)));
        setErrorText(
          badIdx >= 0
            ? t('ocrTraining.accuracy.errorRuleInvalid', {
                row: badIdx + 1,
                detail: first.message,
              })
            : t('ocrTraining.accuracy.errorRuleInvalidGeneric', { detail: first.message }),
        );
        setActiveTab('rules');
        return false;
      }
    }

    return true;
  };

  const handleRuleInvalidRpcError = (
    error: unknown,
    rules: readonly OcrSubstitutionRule[],
    fallbackKey: 'ocrTraining.accuracy.errorSaveGlobalFailed',
  ) => {
    if (error instanceof RpcError && error.code === RpcErrorCode.ocrRuleInvalid) {
      const data = error.data as { ruleId?: string; index?: number; detail?: string } | undefined;
      const detail = typeof data?.detail === 'string' && data.detail ? data.detail : error.message;
      const idx =
        typeof data?.index === 'number' && data.index >= 0
          ? data.index
          : data?.ruleId
            ? rules.findIndex((r) => r.id === data.ruleId)
            : -1;
      const badIds = new Set<string>();
      if (typeof data?.ruleId === 'string' && data.ruleId) {
        badIds.add(data.ruleId);
      } else if (idx >= 0 && rules[idx]) {
        badIds.add(rules[idx]!.id);
      }
      setInvalidRuleIds(badIds);
      setErrorText(
        idx >= 0
          ? t('ocrTraining.accuracy.errorRuleInvalid', { row: idx + 1, detail })
          : t('ocrTraining.accuracy.errorRuleInvalidGeneric', { detail }),
      );
      setActiveTab('rules');
      return;
    }
    setErrorText(t(fallbackKey, { reason: errorDetail(error) }));
  };

  const handleSave = async () => {
    if (busy) return;
    clearFeedback();
    setBusy(true);
    try {
      const valid = await validateRulesBeforeSave(activeRules);
      if (!valid) return;

      if (mode === 'global') {
        if (!ctx.rpc) {
          onClose();
          return;
        }
        const cleanedWords = mergeProjectWordsIntoGlobal(globalWords, []).words;
        const normalizedRules = globalRules.map((rule) => ({
          ...rule,
          language: normalizeLanguageScope(rule.language),
        }));
        try {
          await ctx.rpc.call('ocrAccuracy.saveGlobal', {
            words: cleanedWords,
            rules: normalizedRules,
          });
          onClose();
        } catch (error) {
          handleRuleInvalidRpcError(
            error,
            normalizedRules,
            'ocrTraining.accuracy.errorSaveGlobalFailed',
          );
        }
        return;
      }

      const nextAccuracy = buildCurrentProjectAccuracy();
      workspace?.saveProjectAccuracy(nextAccuracy);
      await workspace?.flushSync();
      onClose();
    } catch (error) {
      setErrorText(t('ocrTraining.accuracy.errorSaveGlobalFailed', { reason: errorDetail(error) }));
    } finally {
      setBusy(false);
    }
  };

  const handleAddGlobalWord = () => {
    clearFeedback();
    setGlobalWords((prev) => [...prev, { word: '', language: 'all' }]);
  };

  const handleUpdateGlobalWord = (index: number, patch: Partial<OcrWordEntry>) => {
    clearFeedback();
    setGlobalWords((prev) =>
      prev.map((entry, idx) => (idx === index ? { ...entry, ...patch } : entry)),
    );
  };

  const handleDeleteGlobalWord = (index: number) => {
    clearFeedback();
    setGlobalWords((prev) => prev.filter((_, idx) => idx !== index));
  };

  const handleCopyWordsToGlobal = async () => {
    if (!ctx.rpc || busy || parsedProjectWords.length === 0) return;
    clearFeedback();
    setBusy(true);
    try {
      const merged = mergeProjectWordsIntoGlobal(globalWords, parsedProjectWords, 'all');
      if (merged.addedCount === 0) {
        setStatusText(t('ocrTraining.accuracy.statusWordsAlreadyInGlobal'));
        return;
      }
      const saved = await ctx.rpc.call('ocrAccuracy.saveGlobal', {
        words: merged.words,
        rules: globalRules,
      });
      setGlobalWords(saved.words ?? merged.words);
      setGlobalRules(saved.rules ?? globalRules);
      setStatusText(t('ocrTraining.accuracy.statusWordsCopied', { count: merged.addedCount }));
    } catch (error) {
      handleRuleInvalidRpcError(error, globalRules, 'ocrTraining.accuracy.errorSaveGlobalFailed');
    } finally {
      setBusy(false);
    }
  };

  const handleAddRule = () => {
    clearFeedback();
    const prefix = mode === 'project' ? 'psr' : 'gsr';
    const nextRule: OcrSubstitutionRule = {
      id: generateSubstitutionRuleId(prefix, activeRules),
      find: '',
      replace: '',
      matchCase: true,
      regex: false,
      enabled: true,
      ...(mode === 'global' ? { language: 'all' } : {}),
    };
    setActiveRules((prev) => [...prev, nextRule]);
  };

  const handleUpdateRule = (index: number, patch: Partial<OcrSubstitutionRule>) => {
    clearFeedback();
    setActiveRules((prev) =>
      prev.map((rule, idx) => (idx === index ? { ...rule, ...patch } : rule)),
    );
  };

  const handleMoveRule = (index: number, delta: -1 | 1) => {
    clearFeedback();
    setActiveRules((prev) => moveItem(prev, index, delta));
  };

  const handleDeleteRule = (index: number) => {
    clearFeedback();
    setActiveRules((prev) => prev.filter((_, idx) => idx !== index));
  };

  const handleCopyRuleToGlobal = async (rule: OcrSubstitutionRule, index: number) => {
    if (!ctx.rpc || busy) return;
    clearFeedback();
    if (rule.find.length === 0) {
      setInvalidRuleIds(new Set([rule.id]));
      setErrorText(t('ocrTraining.accuracy.errorEmptyFind', { row: index + 1 }));
      return;
    }
    setBusy(true);
    try {
      const merged = copyProjectRuleToGlobal(globalRules, rule, 'all');
      const saved = await ctx.rpc.call('ocrAccuracy.saveGlobal', {
        words: globalWords,
        rules: merged.rules,
      });
      setGlobalWords(saved.words ?? globalWords);
      setGlobalRules(
        (saved.rules ?? merged.rules).map((item) => ({
          ...item,
          language: normalizeLanguageScope(item.language),
        })),
      );
      setStatusText(
        t(
          merged.action === 'updated'
            ? 'ocrTraining.accuracy.statusRuleCopiedUpdated'
            : 'ocrTraining.accuracy.statusRuleCopiedAdded',
        ),
      );
    } catch (error) {
      if (error instanceof RpcError && error.code === RpcErrorCode.ocrRuleInvalid) {
        const data = error.data as { detail?: string } | undefined;
        const detail =
          typeof data?.detail === 'string' && data.detail ? data.detail : error.message;
        setInvalidRuleIds(new Set([rule.id]));
        setErrorText(t('ocrTraining.accuracy.errorRuleInvalid', { row: index + 1, detail }));
      } else {
        setErrorText(
          t('ocrTraining.accuracy.errorSaveGlobalFailed', { reason: errorDetail(error) }),
        );
      }
    } finally {
      setBusy(false);
    }
  };

  const handleToggleSuppressGlobalRule = (ruleId: string, suppress: boolean) => {
    clearFeedback();
    setSuppressedGlobalRuleIds((prev) => {
      const has = prev.includes(ruleId);
      if (suppress && !has) return [...prev, ruleId];
      if (!suppress && has) return prev.filter((id) => id !== ruleId);
      return prev;
    });
  };

  const handleApplyToUnedited = async () => {
    if (mode !== 'project' || !workspace || busy) return;
    clearFeedback();
    setBusy(true);
    try {
      const valid = await validateRulesBeforeSave(projectRules);
      if (!valid) return;
      workspace.saveProjectAccuracy(buildCurrentProjectAccuracy());
      await workspace.flushSync();
      const result = await workspace.applySubstitutionRules();
      if (result) {
        setStatusText(
          result.updatedAreas > 0
            ? t('ocrTraining.accuracy.statusAppliedUnedited', {
                areas: result.updatedAreas,
                pages: result.updatedPages,
              })
            : t('ocrTraining.accuracy.statusAppliedNoChanges'),
        );
      }
    } catch (error) {
      setErrorText(t('ocrTraining.accuracy.errorApplyFailed', { reason: errorDetail(error) }));
    } finally {
      setBusy(false);
    }
  };

  const handleRunTest = async () => {
    if (!ctx.rpc || testing) return;
    setErrorText(null);
    setInvalidRuleIds(new Set());
    const effectiveRules = buildEffectivePreviewRules(
      mode,
      {
        applyGlobalRules,
        suppressedGlobalRuleIds,
        rules: projectRules,
      },
      globalRules,
    );
    setTesting(true);
    try {
      const res = await ctx.rpc.call('ocrAccuracy.testRules', {
        sampleText: testInput,
        rules: effectiveRules,
        ...(testLanguage !== 'all' ? { language: testLanguage } : {}),
      });
      setTestResult({
        outputText: res.outputText,
        appliedCount: res.appliedCount,
        ruleErrors: res.ruleErrors ?? [],
      });
      if (res.ruleErrors && res.ruleErrors.length > 0) {
        const first = res.ruleErrors[0]!;
        const idx = activeRules.findIndex((r) => r.id === first.ruleId);
        setInvalidRuleIds(new Set(res.ruleErrors.map((e) => e.ruleId)));
        setErrorText(
          idx >= 0
            ? t('ocrTraining.accuracy.errorRuleInvalid', { row: idx + 1, detail: first.message })
            : t('ocrTraining.accuracy.errorRuleInvalidGeneric', { detail: first.message }),
        );
      }
    } catch (error) {
      setErrorText(t('ocrTraining.accuracy.errorTestFailed', { reason: errorDetail(error) }));
    } finally {
      setTesting(false);
    }
  };

  const buttons: DialogButton[] = [
    {
      id: 'save',
      testId: 'ocr-accuracy-save',
      label: t('ocrTraining.accuracy.saveButton'),
      title: t('tip.ocrTraining.accuracySave'),
      disabled: busy || loadingGlobal,
      onClick: () => void handleSave(),
    },
    {
      id: 'cancel',
      testId: 'ocr-accuracy-cancel',
      label: t('ocrTraining.accuracy.cancelButton'),
      title: t('tip.ocrTraining.accuracyCancel'),
      disabled: busy,
      onClick: onClose,
    },
  ];

  return (
    <Dialog
      title={
        mode === 'project'
          ? t('ocrTraining.accuracy.projectTitle')
          : t('ocrTraining.accuracy.globalTitle')
      }
      buttons={buttons}
      defaultButtonId={null}
      cancelButtonId="cancel"
      initialFocus={
        prefilledRuleIndex >= 0
          ? `[data-testid="ocr-accuracy-rule-replace-${prefilledRuleIndex}"]`
          : undefined
      }
      testId="ocr-accuracy-dialog"
      dataAttributes={{ 'data-mode': mode }}
      className="mfbe-ocr-modal-dialog mfbe-ocr-accuracy-dialog"
      closeLabel={t('dialog.buttons.close')}
    >
      <div className="mfbe-ocr-accuracy-body">
        <p className="mfbe-ocr-dialog-lead">
          {mode === 'project'
            ? t('ocrTraining.accuracy.projectLead')
            : t('ocrTraining.accuracy.globalLead')}
        </p>

        <div
          className="mfbe-ocr-accuracy-tabs"
          role="tablist"
          aria-label={t('ocrTraining.accuracy.tabListAria')}
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'words'}
            className={`mfbe-ocr-accuracy-tab${activeTab === 'words' ? ' mfbe-ocr-accuracy-tab-active' : ''}`}
            data-testid="ocr-accuracy-tab-words"
            {...tip(t('tip.ocrTraining.accuracyTabWords'))}
            onClick={() => setActiveTab('words')}
          >
            {t('ocrTraining.accuracy.tabWords')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'rules'}
            className={`mfbe-ocr-accuracy-tab${activeTab === 'rules' ? ' mfbe-ocr-accuracy-tab-active' : ''}`}
            data-testid="ocr-accuracy-tab-rules"
            {...tip(t('tip.ocrTraining.accuracyTabRules'))}
            onClick={() => setActiveTab('rules')}
          >
            {t('ocrTraining.accuracy.tabRules')}
          </button>
        </div>

        {errorText ? (
          <div className="mfbe-ocr-inline-error" role="alert" data-testid="ocr-accuracy-error">
            {errorText}
          </div>
        ) : null}

        {statusText ? (
          <div className="mfbe-ocr-add-notice" role="status" data-testid="ocr-accuracy-status">
            {statusText}
          </div>
        ) : null}

        {loadingGlobal ? (
          <p className="mfbe-ocr-muted-hint">{t('ocrTraining.accuracy.loadingGlobal')}</p>
        ) : null}

        {activeTab === 'words' ? (
          mode === 'project' ? (
            <div className="mfbe-ocr-accuracy-panel" data-testid="ocr-accuracy-words-panel">
              <div className="mfbe-ocr-accuracy-bar">
                <label
                  className="mfbe-ocr-checkbox-row"
                  {...tip(t('tip.ocrTraining.accuracyIncludeGlobalWords'))}
                >
                  <input
                    type="checkbox"
                    checked={includeGlobalWords}
                    disabled={busy}
                    data-testid="ocr-accuracy-include-global-words"
                    {...tip(t('tip.ocrTraining.accuracyIncludeGlobalWords'))}
                    onChange={(event) => {
                      clearFeedback();
                      setIncludeGlobalWords(event.target.checked);
                    }}
                  />
                  <span>{t('ocrTraining.accuracy.includeGlobalWords')}</span>
                </label>
                <button
                  type="button"
                  className="mfbe-ocr-tb-btn"
                  disabled={busy || loadingGlobal || !ctx.rpc || parsedProjectWords.length === 0}
                  data-testid="ocr-accuracy-copy-words-global"
                  {...tip(t('tip.ocrTraining.accuracyCopyWordsGlobal'))}
                  onClick={() => void handleCopyWordsToGlobal()}
                >
                  {t('ocrTraining.accuracy.copyWordsToGlobal')}
                </button>
              </div>

              <label className="mfbe-ocr-training-stack-field">
                <span>{t('ocrTraining.accuracy.projectWordsLabel')}</span>
                <textarea
                  className="mfbe-ocr-accuracy-textarea"
                  rows={7}
                  disabled={busy}
                  value={projectWordsText}
                  placeholder={t('ocrTraining.accuracy.projectWordsPlaceholder')}
                  data-testid="ocr-accuracy-project-words-input"
                  {...tip(t('tip.ocrTraining.accuracyProjectWordsInput'))}
                  onChange={(event) => {
                    clearFeedback();
                    setProjectWordsText(event.target.value);
                  }}
                />
              </label>
              <p className="mfbe-ocr-muted-hint">{t('ocrTraining.accuracy.projectWordsHint')}</p>

              <div
                className={`mfbe-ocr-accuracy-inherited-box${!includeGlobalWords ? ' mfbe-ocr-row-disabled' : ''}`}
                data-testid="ocr-accuracy-inherited-words"
              >
                <div className="mfbe-ocr-section-label">
                  {t('ocrTraining.accuracy.inheritedWordsTitle', { count: globalWords.length })}
                </div>
                {!includeGlobalWords ? (
                  <p className="mfbe-ocr-muted-hint">
                    {t('ocrTraining.accuracy.inheritedWordsDisabledNote')}
                  </p>
                ) : null}
                {globalWords.length === 0 ? (
                  <p className="mfbe-ocr-muted-hint">
                    {t('ocrTraining.accuracy.inheritedWordsEmpty')}
                  </p>
                ) : (
                  <div className="mfbe-ocr-accuracy-word-chips">
                    {globalWords.map((entry, idx) => (
                      <span
                        key={`${entry.language}:${entry.word}:${idx}`}
                        className="mfbe-ocr-pill"
                      >
                        {entry.word}
                        {normalizeLanguageScope(entry.language) !== 'all'
                          ? ` (${entry.language})`
                          : ''}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            </div>
          ) : (
            <div className="mfbe-ocr-accuracy-panel" data-testid="ocr-accuracy-words-panel">
              <div className="mfbe-ocr-accuracy-bar">
                <button
                  type="button"
                  className="mfbe-ocr-tb-btn"
                  disabled={busy || loadingGlobal}
                  data-testid="ocr-accuracy-add-word"
                  {...tip(t('tip.ocrTraining.accuracyAddWord'))}
                  onClick={handleAddGlobalWord}
                >
                  {t('ocrTraining.accuracy.addWordButton')}
                </button>
              </div>

              {globalWords.length === 0 ? (
                <p className="mfbe-ocr-muted-hint" data-testid="ocr-accuracy-global-words-empty">
                  {t('ocrTraining.accuracy.globalWordsEmpty')}
                </p>
              ) : (
                <div className="mfbe-ocr-training-table-wrap">
                  <table className="mfbe-ocr-training-table mfbe-ocr-accuracy-table">
                    <thead>
                      <tr>
                        <th>{t('ocrTraining.accuracy.colWord')}</th>
                        <th>{t('ocrTraining.accuracy.colLanguage')}</th>
                        <th>{t('ocrTraining.accuracy.colActions')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {globalWords.map((entry, idx) => (
                        <tr key={idx} data-testid={`ocr-accuracy-global-word-row-${idx}`}>
                          <td>
                            <input
                              type="text"
                              className="mfbe-ocr-training-input mfbe-ocr-accuracy-cell-input"
                              disabled={busy}
                              value={entry.word}
                              placeholder={t('ocrTraining.accuracy.wordPlaceholder')}
                              data-testid={`ocr-accuracy-global-word-${idx}`}
                              {...tip(t('tip.ocrTraining.accuracyGlobalWordInput'))}
                              onChange={(event) =>
                                handleUpdateGlobalWord(idx, { word: event.target.value })
                              }
                            />
                          </td>
                          <td>
                            <select
                              className="mfbe-ocr-tb-select"
                              disabled={busy}
                              value={normalizeLanguageScope(entry.language)}
                              data-testid={`ocr-accuracy-global-word-lang-${idx}`}
                              {...tip(t('tip.ocrTraining.accuracyGlobalWordLang'))}
                              onChange={(event) =>
                                handleUpdateGlobalWord(idx, { language: event.target.value })
                              }
                            >
                              {renderLanguageOptions(entry.language)}
                            </select>
                          </td>
                          <td>
                            <button
                              type="button"
                              className="mfbe-ocr-tb-btn mfbe-ocr-tb-btn-compact mfbe-ocr-tb-btn-danger"
                              disabled={busy}
                              data-testid={`ocr-accuracy-global-word-delete-${idx}`}
                              {...tip(t('tip.ocrTraining.accuracyDeleteWord'))}
                              onClick={() => handleDeleteGlobalWord(idx)}
                            >
                              {t('ocrTraining.accuracy.deleteButton')}
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )
        ) : (
          <div className="mfbe-ocr-accuracy-panel" data-testid="ocr-accuracy-rules-panel">
            <div className="mfbe-ocr-accuracy-bar">
              <button
                type="button"
                className="mfbe-ocr-tb-btn"
                disabled={busy || loadingGlobal}
                data-testid="ocr-accuracy-add-rule"
                {...tip(t('tip.ocrTraining.accuracyAddRule'))}
                onClick={handleAddRule}
              >
                {t('ocrTraining.accuracy.addRuleButton')}
              </button>

              {mode === 'project' ? (
                <>
                  <label
                    className="mfbe-ocr-checkbox-row"
                    {...tip(t('tip.ocrTraining.accuracyApplyGlobalRules'))}
                  >
                    <input
                      type="checkbox"
                      checked={applyGlobalRules}
                      disabled={busy}
                      data-testid="ocr-accuracy-apply-global-rules"
                      {...tip(t('tip.ocrTraining.accuracyApplyGlobalRules'))}
                      onChange={(event) => {
                        clearFeedback();
                        setApplyGlobalRules(event.target.checked);
                      }}
                    />
                    <span>{t('ocrTraining.accuracy.applyGlobalRules')}</span>
                  </label>
                  <button
                    type="button"
                    className="mfbe-ocr-tb-btn mfbe-ocr-tb-btn-primary mfbe-ocr-accuracy-apply-btn"
                    disabled={busy || loadingGlobal || !ctx.rpc || !workspace}
                    data-testid="ocr-accuracy-apply-unedited"
                    {...tip(t('tip.ocrTraining.accuracyApplyUnedited'))}
                    onClick={() => void handleApplyToUnedited()}
                  >
                    {t('ocrTraining.accuracy.applyUneditedButton')}
                  </button>
                </>
              ) : null}
            </div>

            {activeRules.length === 0 ? (
              <p className="mfbe-ocr-muted-hint" data-testid="ocr-accuracy-rules-empty">
                {t('ocrTraining.accuracy.rulesEmpty')}
              </p>
            ) : (
              <div className="mfbe-ocr-training-table-wrap">
                <table className="mfbe-ocr-training-table mfbe-ocr-accuracy-table">
                  <thead>
                    <tr>
                      <th>{t('ocrTraining.accuracy.colOrder')}</th>
                      <th>{t('ocrTraining.accuracy.colEnabled')}</th>
                      <th>{t('ocrTraining.accuracy.colFind')}</th>
                      <th>{t('ocrTraining.accuracy.colReplace')}</th>
                      <th>{t('ocrTraining.accuracy.colCase')}</th>
                      <th>{t('ocrTraining.accuracy.colRegex')}</th>
                      {mode === 'global' ? <th>{t('ocrTraining.accuracy.colLanguage')}</th> : null}
                      <th>{t('ocrTraining.accuracy.colActions')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {activeRules.map((rule, idx) => {
                      const hasErr = invalidRuleIds.has(rule.id);
                      return (
                        <tr
                          key={rule.id}
                          className={hasErr ? 'mfbe-ocr-accuracy-row-error' : undefined}
                          data-testid={`ocr-accuracy-rule-row-${idx}`}
                          data-rule-id={rule.id}
                        >
                          <td>
                            <div className="mfbe-ocr-tpl-row-actions">
                              <button
                                type="button"
                                className="mfbe-ocr-tb-btn mfbe-ocr-tb-btn-compact"
                                disabled={busy || idx === 0}
                                aria-label={t('ocrTraining.accuracy.moveUpButton')}
                                data-testid={`ocr-accuracy-rule-up-${idx}`}
                                {...tip(t('tip.ocrTraining.accuracyRuleUp'))}
                                onClick={() => handleMoveRule(idx, -1)}
                              >
                                {'↑'}
                              </button>
                              <button
                                type="button"
                                className="mfbe-ocr-tb-btn mfbe-ocr-tb-btn-compact"
                                disabled={busy || idx === activeRules.length - 1}
                                aria-label={t('ocrTraining.accuracy.moveDownButton')}
                                data-testid={`ocr-accuracy-rule-down-${idx}`}
                                {...tip(t('tip.ocrTraining.accuracyRuleDown'))}
                                onClick={() => handleMoveRule(idx, 1)}
                              >
                                {'↓'}
                              </button>
                            </div>
                          </td>
                          <td className="mfbe-ocr-tpl-cell-center">
                            <input
                              type="checkbox"
                              disabled={busy}
                              checked={rule.enabled}
                              data-testid={`ocr-accuracy-rule-enabled-${idx}`}
                              {...tip(t('tip.ocrTraining.accuracyRuleEnabled'))}
                              onChange={(event) =>
                                handleUpdateRule(idx, { enabled: event.target.checked })
                              }
                            />
                          </td>
                          <td>
                            <input
                              type="text"
                              className="mfbe-ocr-training-input mfbe-ocr-accuracy-cell-input"
                              disabled={busy}
                              value={rule.find}
                              placeholder={t('ocrTraining.accuracy.findPlaceholder')}
                              data-testid={`ocr-accuracy-rule-find-${idx}`}
                              {...tip(t('tip.ocrTraining.accuracyRuleFind'))}
                              onChange={(event) =>
                                handleUpdateRule(idx, { find: event.target.value })
                              }
                            />
                          </td>
                          <td>
                            <input
                              type="text"
                              className="mfbe-ocr-training-input mfbe-ocr-accuracy-cell-input"
                              disabled={busy}
                              value={rule.replace}
                              placeholder={t('ocrTraining.accuracy.replacePlaceholder')}
                              data-testid={`ocr-accuracy-rule-replace-${idx}`}
                              {...tip(t('tip.ocrTraining.accuracyRuleReplace'))}
                              onChange={(event) =>
                                handleUpdateRule(idx, { replace: event.target.value })
                              }
                            />
                          </td>
                          <td className="mfbe-ocr-tpl-cell-center">
                            <input
                              type="checkbox"
                              disabled={busy}
                              checked={rule.matchCase}
                              data-testid={`ocr-accuracy-rule-case-${idx}`}
                              {...tip(t('tip.ocrTraining.accuracyRuleCase'))}
                              onChange={(event) =>
                                handleUpdateRule(idx, { matchCase: event.target.checked })
                              }
                            />
                          </td>
                          <td className="mfbe-ocr-tpl-cell-center">
                            <input
                              type="checkbox"
                              disabled={busy}
                              checked={rule.regex}
                              data-testid={`ocr-accuracy-rule-regex-${idx}`}
                              {...tip(t('tip.ocrTraining.accuracyRuleRegex'))}
                              onChange={(event) =>
                                handleUpdateRule(idx, { regex: event.target.checked })
                              }
                            />
                          </td>
                          {mode === 'global' ? (
                            <td>
                              <select
                                className="mfbe-ocr-tb-select"
                                disabled={busy}
                                value={normalizeLanguageScope(rule.language)}
                                data-testid={`ocr-accuracy-rule-lang-${idx}`}
                                {...tip(t('tip.ocrTraining.accuracyRuleLang'))}
                                onChange={(event) =>
                                  handleUpdateRule(idx, { language: event.target.value })
                                }
                              >
                                {renderLanguageOptions(rule.language ?? 'all')}
                              </select>
                            </td>
                          ) : null}
                          <td>
                            <div className="mfbe-ocr-tpl-row-actions">
                              {mode === 'project' ? (
                                <button
                                  type="button"
                                  className="mfbe-ocr-tb-btn mfbe-ocr-tb-btn-compact"
                                  disabled={busy || loadingGlobal || !ctx.rpc}
                                  data-testid="ocr-accuracy-copy-rule-global"
                                  data-rule-index={idx}
                                  data-rule-id={rule.id}
                                  {...tip(t('tip.ocrTraining.accuracyCopyRuleGlobal'))}
                                  onClick={() => void handleCopyRuleToGlobal(rule, idx)}
                                >
                                  {t('ocrTraining.accuracy.copyRuleToGlobal')}
                                </button>
                              ) : null}
                              <button
                                type="button"
                                className="mfbe-ocr-tb-btn mfbe-ocr-tb-btn-compact mfbe-ocr-tb-btn-danger"
                                disabled={busy}
                                data-testid={`ocr-accuracy-rule-delete-${idx}`}
                                {...tip(t('tip.ocrTraining.accuracyDeleteRule'))}
                                onClick={() => handleDeleteRule(idx)}
                              >
                                {t('ocrTraining.accuracy.deleteButton')}
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}

            {mode === 'project' ? (
              <div
                className="mfbe-ocr-accuracy-inherited-box"
                data-testid="ocr-accuracy-inherited-rules"
              >
                <div className="mfbe-ocr-section-label">
                  {t('ocrTraining.accuracy.inheritedRulesTitle', {
                    count: activeGlobalRules.length,
                  })}
                </div>
                {!applyGlobalRules ? (
                  <p className="mfbe-ocr-muted-hint">
                    {t('ocrTraining.accuracy.inheritedRulesDisabledNote')}
                  </p>
                ) : null}
                {activeGlobalRules.length === 0 ? (
                  <p className="mfbe-ocr-muted-hint">
                    {t('ocrTraining.accuracy.inheritedRulesEmpty')}
                  </p>
                ) : (
                  <div className="mfbe-ocr-training-table-wrap">
                    <table className="mfbe-ocr-training-table mfbe-ocr-accuracy-table">
                      <thead>
                        <tr>
                          <th>{t('ocrTraining.accuracy.colFind')}</th>
                          <th>{t('ocrTraining.accuracy.colReplace')}</th>
                          <th>{t('ocrTraining.accuracy.colLanguage')}</th>
                          <th>{t('ocrTraining.accuracy.colStatus')}</th>
                          <th>{t('ocrTraining.accuracy.colSuppress')}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {activeGlobalRules.map((gRule) => {
                          const overridden = isGlobalRuleOverriddenByProject(gRule, projectRules);
                          const suppressed = suppressedGlobalRuleIds.includes(gRule.id);
                          const dimmed = !applyGlobalRules || overridden || suppressed;
                          const flags = [
                            gRule.regex
                              ? t('ocrTraining.accuracy.flagRegex')
                              : t('ocrTraining.accuracy.flagPlain'),
                            ...(gRule.matchCase ? [t('ocrTraining.accuracy.flagCase')] : []),
                          ].join(' · ');
                          return (
                            <tr
                              key={gRule.id}
                              className={dimmed ? 'mfbe-ocr-accuracy-row-dimmed' : undefined}
                              data-testid={`ocr-accuracy-global-inherited-row-${gRule.id}`}
                              data-overridden={overridden ? 'true' : 'false'}
                              data-suppressed={suppressed ? 'true' : 'false'}
                            >
                              <td>
                                <code>{gRule.find}</code>{' '}
                                <span className="mfbe-ocr-muted-hint">{flags}</span>
                              </td>
                              <td>
                                <code>{gRule.replace}</code>
                              </td>
                              <td>{languageLabel(gRule.language)}</td>
                              <td>
                                {overridden ? (
                                  <span
                                    className="mfbe-ocr-badge mfbe-ocr-badge-warn"
                                    data-testid={`ocr-accuracy-overridden-badge-${gRule.id}`}
                                    data-overridden="true"
                                  >
                                    {t('ocrTraining.accuracy.overriddenByProject')}
                                  </span>
                                ) : null}
                              </td>
                              <td className="mfbe-ocr-tpl-cell-center">
                                <input
                                  type="checkbox"
                                  disabled={busy || !applyGlobalRules}
                                  checked={suppressed}
                                  data-testid={`ocr-accuracy-suppress-global-${gRule.id}`}
                                  {...tip(t('tip.ocrTraining.accuracySuppressGlobal'))}
                                  onChange={(event) =>
                                    handleToggleSuppressGlobalRule(gRule.id, event.target.checked)
                                  }
                                />
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            ) : null}

            <div className="mfbe-ocr-accuracy-test-panel" data-testid="ocr-accuracy-test-panel">
              <div className="mfbe-ocr-accuracy-test-header">
                <span className="mfbe-ocr-section-label">
                  {t('ocrTraining.accuracy.testSectionTitle')}
                </span>
                <label className="mfbe-ocr-training-field">
                  <span>{t('ocrTraining.accuracy.testLangLabel')}</span>
                  <select
                    className="mfbe-ocr-tb-select"
                    disabled={testing}
                    value={testLanguage}
                    data-testid="ocr-accuracy-test-lang"
                    {...tip(t('tip.ocrTraining.accuracyTestLang'))}
                    onChange={(event) => setTestLanguage(event.target.value)}
                  >
                    {renderLanguageOptions(testLanguage)}
                  </select>
                </label>
                <button
                  type="button"
                  className="mfbe-ocr-tb-btn"
                  disabled={testing || loadingGlobal || !ctx.rpc}
                  data-testid="ocr-accuracy-test-run"
                  {...tip(t('tip.ocrTraining.accuracyTestRun'))}
                  onClick={() => void handleRunTest()}
                >
                  {testing
                    ? t('ocrTraining.accuracy.testRunningButton')
                    : t('ocrTraining.accuracy.testRunButton')}
                </button>
              </div>

              <div className="mfbe-ocr-accuracy-test-grid">
                <label className="mfbe-ocr-training-stack-field">
                  <span>{t('ocrTraining.accuracy.testInputLabel')}</span>
                  <textarea
                    className="mfbe-ocr-accuracy-textarea"
                    rows={3}
                    disabled={testing}
                    value={testInput}
                    placeholder={t('ocrTraining.accuracy.testInputPlaceholder')}
                    data-testid="ocr-accuracy-test-input"
                    {...tip(t('tip.ocrTraining.accuracyTestInput'))}
                    onChange={(event) => setTestInput(event.target.value)}
                  />
                </label>

                <div className="mfbe-ocr-training-stack-field">
                  <div className="mfbe-ocr-slider-header">
                    <span>{t('ocrTraining.accuracy.testOutputLabel')}</span>
                    {testResult ? (
                      <span className="mfbe-ocr-pill" data-testid="ocr-accuracy-test-count">
                        {t('ocrTraining.accuracy.testAppliedCount', {
                          count: testResult.appliedCount,
                        })}
                      </span>
                    ) : null}
                  </div>
                  <pre
                    className="mfbe-ocr-accuracy-test-output"
                    data-testid="ocr-accuracy-test-output"
                  >
                    {testResult ? testResult.outputText : t('ocrTraining.accuracy.testOutputEmpty')}
                  </pre>
                </div>
              </div>
            </div>
          </div>
        )}
      </div>
    </Dialog>
  );
}
