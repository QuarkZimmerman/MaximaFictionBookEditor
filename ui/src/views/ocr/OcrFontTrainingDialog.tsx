/**
 * Interactive multi-iteration **Train Custom Book Font** dialog for Manual OCR Editor mode
 * (feature 027, T028 & T034; US1 & US2; FR-001..FR-013).
 *
 * Lives exclusively inside the lazy `ocr-editor` chunk (`src/views/ocr/`). Supports:
 * - Multi-font selector, inline "+ New Font…" creation (unique case-insensitive name + base
 *   language picker + optional fork-lines via `ocrProject.forkTrainingLines`)
 * - Source page/area picker + `ocrProject.extractTrainingLines` (works on unrecognized areas)
 *   and manual line crop creation / normalized coordinate editing via `ocrProject.cropTrainingLine`
 * - Keyboard-first cropped-line image + single-line editor (`Enter` confirms & advances)
 * - Readiness counter, trainable-base validation (`OcrLanguagePackDialog`), unsupported-char warning
 * - CPU-only warning, effort preset selector, Base vs Continue-from-previous toggle
 * - Responsive modal training progress (`Step X / Y (%)`, ETA, live CER, Stop & Keep Best, Cancel)
 * - Before-vs-After held-out validation review with degradation warning, Set as Project Default,
 *   Keep & Apply (with Undo/Redo `restoreFontModel`), Discard, iteration history, Export & Install
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import type { CommandContext } from '@/app/commands';
import { tip } from '@/app/tooltips';
import { Dialog, type DialogButton } from '@/dialogs/Dialog';
import { formatOcrLanguageLabel, ocrLanguageDisplayName } from '@/features/ocr/ocrLanguageDisplay';
import { ocrTrainingLineUrl } from '@/features/ocr/ocrPreviewUrls';
import { clampRect } from '@/features/ocr/workspace/ocrAreaGeometry';
import { useOcrCatalog } from '@/features/ocr/workspace/ocrCatalogStore';
import {
  applyPreservedTrainingEdits,
  combineLanguageTokens,
  computeTrainingHoldoutSplit,
  countConfirmedTrainingLines,
  findProjectFontForBaseLanguage,
  formatCerPercent,
  formatLanguageSpecDisplay,
  formatTrainingDuration,
  generateDefaultProjectFontName,
  generateManualLineId,
  generateProjectFontId,
  inferDefaultTrainingBaseLanguage,
  isMultiLanguageSpec,
  mergeAdditiveTrainingLines,
  MIN_AREA_TRAINING_CONFIRMED_LINES,
  MIN_TRAINING_CONFIRMED_LINES,
  pickInitialProjectFontId,
  projectFontLanguageCode,
  RECOMMENDED_TRAINING_CONFIRMED_LINES,
  resolvePackCodeFromLanguage,
  resolveProjectDefaultLanguageSpec,
  suggestLanguageForUnsupportedChars,
  validateProjectFontName,
} from '@/features/ocr/workspace/ocrFontTrainingHelpers';
import { actions as storeActions, useAppState } from '@/model/store';
import { RpcError } from '@/rpc/client';
import {
  RpcErrorCode,
  type JobProgress,
  type NormalizedRect,
  type OcrLanguagePack,
  type OcrProjectTrainedFont,
  type OcrTrainFontResult,
  type OcrTrainingPreset,
  type OcrTrainingSampleLine,
  type OcrValidateTrainingResult,
} from '@/rpc/types';

import type {
  OcrLanguagePackDialogOptions,
  OcrLanguagePackDialogOutcome,
} from './OcrLanguagePackDialog';
import './ocrWorkspace.css';

export interface ActiveFontTrainingRegistration {
  jobId: string | null;
  cancel: () => Promise<void>;
}

/** Workspace callbacks supplied by `ocrWorkspaceCommands.ts` to keep `views/ocr/` cycle-free. */
export interface OcrFontTrainingWorkspaceActions {
  flushSync: () => Promise<void>;
  setActiveTraining: (handle: ActiveFontTrainingRegistration | null) => void;
  promptLanguagePack: (
    options: OcrLanguagePackDialogOptions,
  ) => Promise<OcrLanguagePackDialogOutcome>;
  createFont: (params: {
    id?: string;
    name: string;
    baseLanguage: string;
    forkFromFontId?: string;
    initialSamples?: OcrTrainingSampleLine[];
  }) => Promise<OcrProjectTrainedFont | null>;
  updateFontBaseLanguage: (fontId: string, baseLanguage: string) => boolean;
  updateFontSamples: (
    fontId: string,
    updater: (samples: OcrTrainingSampleLine[]) => OcrTrainingSampleLine[],
    opts?: { label?: string; coalesceKey?: string },
  ) => boolean;
  applyTrainedFont: (params: {
    fontId: string;
    candidateId: string;
    setAsDefault?: boolean;
  }) => Promise<boolean>;
  setAreaLanguage?: (pageId: string, areaId: string, language: string) => void;
  exportFont: (font: OcrProjectTrainedFont) => Promise<{ path: string; sizeBytes: number } | null>;
  installFont: (
    font: OcrProjectTrainedFont,
  ) => Promise<{ code: string; installedPath: string } | null>;
}

export interface OcrFontTrainingDialogProps {
  ctx: CommandContext;
  workspace: OcrFontTrainingWorkspaceActions;
  initialFontId?: string;
  initialPageId?: string;
  initialAreaId?: string;
  /** `'area'` focuses additively on one area (auto-extracts on open); `'full'` shows full book source pickers. */
  mode?: 'full' | 'area';
  onClose: () => void;
}

type TrainerViewMode = 'setup' | 'running' | 'review';
type LineFilter = 'all' | 'pending' | 'confirmed' | 'excluded';

interface TrainingProgressSnapshot {
  phase: 'baseline' | 'training' | 'finalizing';
  done: number;
  total: number;
  percent: number;
  elapsedMs: number;
  etaMs: number | null;
  trainCer: number;
  evalCer: number;
  bestEvalCer: number;
  hasBest: boolean;
}

interface CropDraft {
  xPct: number;
  yPct: number;
  wPct: number;
  hPct: number;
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

function roundPct(norm: number): number {
  return Math.round(norm * 1000) / 10;
}

function rectToCropDraft(rect: NormalizedRect): CropDraft {
  return {
    xPct: roundPct(rect.x),
    yPct: roundPct(rect.y),
    wPct: roundPct(rect.w),
    hPct: roundPct(rect.h),
  };
}

function cropDraftToRect(draft: CropDraft): NormalizedRect {
  return clampRect({
    x: draft.xPct / 100,
    y: draft.yPct / 100,
    w: draft.wPct / 100,
    h: draft.hPct / 100,
  });
}

function presetLabelKey(preset: OcrTrainingPreset): string {
  switch (preset) {
    case 'quick':
      return 'ocrTraining.trainer.presetQuick';
    case 'thorough':
      return 'ocrTraining.trainer.presetThorough';
    default:
      return 'ocrTraining.trainer.presetStandard';
  }
}

interface SearchableLangOption {
  code: string;
  label: string;
  searchText: string;
  group: 'trainable' | 'nonTrainable' | 'notInstalled';
}

function OcrTrainingLanguageMenuList({
  options,
  selectedCode,
  highlightIndex,
  onSelect,
}: {
  options: readonly SearchableLangOption[];
  selectedCode: string;
  highlightIndex: number;
  onSelect: (code: string) => void;
}) {
  const { t } = useTranslation();
  if (options.length === 0) {
    return (
      <div className="mfbe-ocr-combobox-empty" data-testid="ocr-training-base-lang-empty">
        {t('ocrTraining.trainer.langNoMatches')}
      </div>
    );
  }
  const groups: {
    key: SearchableLangOption['group'];
    labelKey: string;
    items: { opt: SearchableLangOption; flatIdx: number }[];
  }[] = [
    { key: 'trainable', labelKey: 'ocrTraining.picker.trainableGroup', items: [] },
    { key: 'nonTrainable', labelKey: 'ocrTraining.picker.nonTrainableGroup', items: [] },
    { key: 'notInstalled', labelKey: 'ocrTraining.picker.notInstalledGroup', items: [] },
  ];
  options.forEach((opt, flatIdx) => {
    const bucket = groups.find((g) => g.key === opt.group);
    if (bucket) bucket.items.push({ opt, flatIdx });
  });
  return (
    <>
      {groups
        .filter((g) => g.items.length > 0)
        .map((group) => (
          <div key={group.key}>
            <div className="mfbe-ocr-combobox-group">{t(group.labelKey)}</div>
            {group.items.map(({ opt, flatIdx }) => (
              <button
                key={opt.code}
                type="button"
                role="option"
                aria-selected={opt.code === selectedCode}
                className={`mfbe-ocr-combobox-option${flatIdx === highlightIndex ? ' mfbe-ocr-combobox-option-active' : ''}`}
                data-testid={`ocr-training-base-lang-option-${opt.code}`}
                {...tip(t('tip.ocrTraining.newFontBaseLang'))}
                onMouseDown={(event) => {
                  // Prevent input blur before selection commits.
                  event.preventDefault();
                  onSelect(opt.code);
                }}
              >
                <span>{opt.label}</span>
              </button>
            ))}
          </div>
        ))}
    </>
  );
}

export function OcrFontTrainingDialog({
  ctx,
  workspace,
  initialFontId,
  initialPageId,
  initialAreaId,
  mode = 'full',
  onClose,
}: OcrFontTrainingDialogProps) {
  const { t, i18n } = useTranslation();
  const ocrState = useAppState((s) => s.ocrState, ctx.store);
  const enabledLanguages = useAppState((s) => s.settings?.ocr?.enabledLanguages, ctx.store);
  const { packs: installedPacks, knownPacks } = useOcrCatalog(ctx.rpc, ctx.store);

  const project = ocrState?.project ?? null;
  const sessionId = ocrState?.sessionId ?? '';
  const trainedFonts = useMemo(() => project?.trainedFonts ?? [], [project?.trainedFonts]);
  const pages = useMemo(() => project?.pages ?? [], [project?.pages]);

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

  const searchableLangOptions = useMemo<SearchableLangOption[]>(() => {
    const sortByLabel = <T extends { label: string }>(arr: T[]): T[] =>
      arr.sort((a, b) => a.label.localeCompare(b.label, i18n.language || 'en'));
    const trainable = sortByLabel(
      trainablePacks.map((pack) => {
        const label = formatOcrLanguageLabel(t, i18n, pack.code, pack.fb2Lang);
        return {
          code: pack.code,
          label,
          searchText: `${label} ${pack.code} ${pack.fb2Lang ?? ''}`.toLocaleLowerCase(),
          group: 'trainable' as const,
        };
      }),
    );
    const nonTrainable = sortByLabel(
      nonTrainablePacks.map((pack) => {
        const label = formatOcrLanguageLabel(t, i18n, pack.code, pack.fb2Lang);
        return {
          code: pack.code,
          label,
          searchText: `${label} ${pack.code} ${pack.fb2Lang ?? ''}`.toLocaleLowerCase(),
          group: 'nonTrainable' as const,
        };
      }),
    );
    const notInstalled = uninstalledKnownPacks.map((kp) => {
      const label = `${kp.displayName} (${kp.code})`;
      return {
        code: kp.code,
        label,
        searchText: `${label} ${kp.code} ${kp.fb2Lang ?? ''}`.toLocaleLowerCase(),
        group: 'notInstalled' as const,
      };
    });
    return [...trainable, ...nonTrainable, ...notInstalled];
  }, [i18n, nonTrainablePacks, t, trainablePacks, uninstalledKnownPacks]);

  const nonIgnoredPages = useMemo(() => {
    const filtered = pages.filter((p) => !p.ignored);
    return filtered.length > 0 ? filtered : pages;
  }, [pages]);

  const activePageId = ocrState?.activePageId ?? null;
  const initialSourcePage = useMemo(() => {
    if (initialPageId) {
      const found = pages.find((p) => p.id === initialPageId);
      if (found) return found;
    }
    if (activePageId) {
      const found = pages.find((p) => p.id === activePageId);
      if (found) return found;
    }
    return nonIgnoredPages[0] ?? null;
  }, [activePageId, initialPageId, nonIgnoredPages, pages]);

  const initialTargetArea = useMemo(() => {
    if (!initialAreaId || !initialSourcePage) return null;
    return (
      initialSourcePage.areas.find(
        (a) => a.id === initialAreaId && (a.type === 'text' || a.type === 'notes'),
      ) ?? null
    );
  }, [initialAreaId, initialSourcePage]);

  const isAreaFocusMode =
    mode === 'area' && initialSourcePage !== null && initialTargetArea !== null;
  const minRequiredLines = isAreaFocusMode
    ? MIN_AREA_TRAINING_CONFIRMED_LINES
    : MIN_TRAINING_CONFIRMED_LINES;
  const [showExtraSources, setShowExtraSources] = useState<boolean>(() => !isAreaFocusMode);

  const defaultBaseLanguage = useMemo(
    () =>
      inferDefaultTrainingBaseLanguage({
        targetArea: initialTargetArea,
        activePage: initialSourcePage,
        project,
        enabledLanguages,
        installedPacks,
        knownPacks,
      }),
    [enabledLanguages, initialSourcePage, initialTargetArea, installedPacks, knownPacks, project],
  );

  const initialExistingFontId = useMemo(
    () =>
      pickInitialProjectFontId({
        initialFontId,
        targetArea: initialTargetArea,
        project,
      }),
    [initialFontId, initialTargetArea, project],
  );

  const buildAutoFontName = useCallback(
    (langCode: string) => {
      const pack = installedPacks.find((p) => p.code === langCode);
      const known = knownPacks.find((p) => p.code === langCode);
      const displayName = ocrLanguageDisplayName(
        t,
        i18n,
        langCode,
        pack?.fb2Lang ?? known?.fb2Lang,
      );
      return generateDefaultProjectFontName(displayName, trainedFonts, (language, index) =>
        t('ocrTraining.trainer.defaultFontNamePattern', { language, index }),
      );
    },
    [i18n, installedPacks, knownPacks, t, trainedFonts],
  );

  const [fontNameInput, setFontNameInput] = useState<string>(() => {
    if (initialExistingFontId) {
      const existing = trainedFonts.find((f) => f.id === initialExistingFontId);
      if (existing) return existing.name;
    }
    return buildAutoFontName(defaultBaseLanguage);
  });
  const [fontMenuOpen, setFontMenuOpen] = useState(false);
  const [draftFontId, setDraftFontId] = useState<string>(() => generateProjectFontId(trainedFonts));
  const [draftBaseLangChoice, setDraftBaseLangChoice] = useState<string>('');
  const [draftSamples, setDraftSamples] = useState<OcrTrainingSampleLine[]>([]);
  const [forkFromFontId, setForkFromFontId] = useState<string>('');

  // Searchable language combobox state
  const [langMenuOpen, setLangMenuOpen] = useState(false);
  const [langQuery, setLangQuery] = useState('');
  const [langHighlightIndex, setLangHighlightIndex] = useState(0);
  const fontComboRef = useRef<HTMLDivElement>(null);
  const langComboRef = useRef<HTMLDivElement>(null);
  const [fontNameTouched, setFontNameTouched] = useState(false);

  // Match combobox text case-insensitively to an existing project font; otherwise treat as draft new font.
  const activeExistingFont = useMemo(() => {
    const lowered = fontNameInput.trim().toLocaleLowerCase();
    if (!lowered) return null;
    return trainedFonts.find((f) => f.name.trim().toLocaleLowerCase() === lowered) ?? null;
  }, [fontNameInput, trainedFonts]);

  const isDraftNewFont = activeExistingFont === null;
  const workingFontId = activeExistingFont ? activeExistingFont.id : draftFontId;
  const workingBaseLanguage = activeExistingFont
    ? activeExistingFont.baseLanguage
    : draftBaseLangChoice || defaultBaseLanguage;
  const activeFont = activeExistingFont;

  const [sourcePageId, setSourcePageId] = useState<string>(() => initialSourcePage?.id ?? '');

  const selectedSourcePage = useMemo(
    () => pages.find((p) => p.id === sourcePageId) ?? nonIgnoredPages[0] ?? null,
    [nonIgnoredPages, pages, sourcePageId],
  );

  const sourceTextAreas = useMemo(
    () =>
      (selectedSourcePage?.areas ?? [])
        .filter((a) => a.type === 'text' || a.type === 'notes')
        .sort((a, b) => a.order - b.order),
    [selectedSourcePage],
  );

  const [sourceAreaId, setSourceAreaId] = useState<string>(() => {
    if (initialAreaId && sourceTextAreas.some((a) => a.id === initialAreaId)) {
      return initialAreaId;
    }
    return '__all__';
  });

  // Keep sourceAreaId valid when source page changes.
  const effectiveSourceAreaId =
    sourceAreaId === '__all__' || sourceTextAreas.some((a) => a.id === sourceAreaId)
      ? sourceAreaId
      : '__all__';

  const [filter, setFilter] = useState<LineFilter>('all');
  const [preset, setPreset] = useState<OcrTrainingPreset>(() =>
    isAreaFocusMode ? 'quick' : 'standard',
  );
  const [startFromChoice, setStartFromChoice] = useState<'base' | 'previous'>(() =>
    activeExistingFont?.hasModel && activeExistingFont.iteration > 0 ? 'previous' : 'base',
  );
  const [viewMode, setViewMode] = useState<TrainerViewMode>('setup');
  const [busyAction, setBusyAction] = useState<
    'create' | 'extract' | 'crop' | 'validate' | 'apply' | 'export' | 'install' | null
  >(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [validationResult, setValidationResult] = useState<OcrValidateTrainingResult | null>(null);
  const [cropRevByLine, setCropRevByLine] = useState<Record<string, number>>({});
  const [openCropLineId, setOpenCropLineId] = useState<string | null>(null);
  const [cropDraft, setCropDraft] = useState<CropDraft | null>(null);

  // Running job state
  const [activeJobId, setActiveJobId] = useState<string | null>(null);
  const activeJobIdRef = useRef<string | null>(null);
  const cancelPendingRef = useRef(false);
  const mountedRef = useRef(true);
  const autoExtractedAreaRef = useRef(false);
  const [stoppingBest, setStoppingBest] = useState(false);
  const [cancellingRun, setCancellingRun] = useState(false);
  const [progressState, setProgressState] = useState<TrainingProgressSnapshot>({
    phase: 'baseline',
    done: 0,
    total: 0,
    percent: 0,
    elapsedMs: 0,
    etaMs: null,
    trainCer: -1,
    evalCer: -1,
    bestEvalCer: -1,
    hasBest: false,
  });

  // Review state
  const [trainResult, setTrainResult] = useState<OcrTrainFontResult | null>(null);
  const [setAsDefaultOnApply, setSetAsDefaultOnApply] = useState(false);
  const [combineWithAreaOnApply, setCombineWithAreaOnApply] = useState(false);

  const lineInputRefs = useRef(new Map<string, HTMLInputElement>());

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      const pendingJob = activeJobIdRef.current;
      if (pendingJob && ctx.rpc) {
        void ctx.rpc.call('job.cancel', { jobId: pendingJob }).catch(() => undefined);
      }
      workspace.setActiveTraining(null);
    };
  }, [ctx.rpc, workspace]);

  // Close combobox popups when clicking outside them.
  useEffect(() => {
    if (!fontMenuOpen && !langMenuOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (
        fontMenuOpen &&
        fontComboRef.current &&
        target &&
        !fontComboRef.current.contains(target)
      ) {
        setFontMenuOpen(false);
      }
      if (
        langMenuOpen &&
        langComboRef.current &&
        target &&
        !langComboRef.current.contains(target)
      ) {
        setLangMenuOpen(false);
        setLangQuery('');
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    return () => document.removeEventListener('mousedown', onPointerDown);
  }, [fontMenuOpen, langMenuOpen]);

  const effectiveStartFrom: 'base' | 'previous' =
    activeExistingFont?.hasModel && activeExistingFont.iteration > 0 ? startFromChoice : 'base';

  const samples = useMemo(
    () => (activeExistingFont ? activeExistingFont.samples : draftSamples),
    [activeExistingFont, draftSamples],
  );
  const confirmedCount = useMemo(() => countConfirmedTrainingLines(samples), [samples]);
  const pendingCount = useMemo(
    () => samples.filter((line) => line.status === 'pending').length,
    [samples],
  );
  const excludedCount = useMemo(
    () => samples.filter((line) => line.status === 'excluded').length,
    [samples],
  );
  const holdoutSplit = useMemo(
    () => computeTrainingHoldoutSplit(confirmedCount, minRequiredLines),
    [confirmedCount, minRequiredLines],
  );
  const pendingNonEmptyCount = useMemo(
    () => samples.filter((line) => line.status === 'pending' && line.text.trim().length > 0).length,
    [samples],
  );
  const useSmallDatasetPresetLabels =
    isAreaFocusMode && confirmedCount < MIN_TRAINING_CONFIRMED_LINES;

  const visibleSamples = useMemo(() => {
    if (filter === 'all') return samples;
    return samples.filter((line) => line.status === filter);
  }, [filter, samples]);

  const unsupportedByLineId = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const entry of validationResult?.unsupportedLines ?? []) {
      if (entry.id && entry.chars.length > 0) {
        map.set(entry.id, entry.chars);
      }
    }
    return map;
  }, [validationResult?.unsupportedLines]);

  const bannerSuggestedLang = useMemo(() => {
    if (!validationResult || validationResult.unsupportedChars.length === 0) return null;
    return suggestLanguageForUnsupportedChars(
      validationResult.unsupportedChars,
      validationResult.baseLanguage || workingBaseLanguage,
      installedPacks,
      knownPacks,
      enabledLanguages,
    );
  }, [enabledLanguages, installedPacks, knownPacks, validationResult, workingBaseLanguage]);

  const formatLangCodeLabel = useCallback(
    (code: string) => {
      const pack = installedPacks.find((p) => p.code === code);
      const known = knownPacks.find((p) => p.code === code);
      return formatOcrLanguageLabel(t, i18n, code, pack?.fb2Lang ?? known?.fb2Lang);
    },
    [i18n, installedPacks, knownPacks, t],
  );

  const reviewDefaultDisplayName = useMemo(() => {
    const fontName = activeFont?.name ?? '';
    if (!trainResult || !project) return fontName;
    if (isMultiLanguageSpec(project.defaultLanguage)) {
      const upgraded = combineLanguageTokens(
        project.defaultLanguage,
        projectFontLanguageCode(trainResult.fontId),
        project,
      );
      return formatLanguageSpecDisplay(project, upgraded).label;
    }
    return fontName;
  }, [activeFont?.name, project, trainResult]);

  // Computes a multi-language combination for the source area when training a cross-script font
  // (e.g. `rus` area + newly trained English numeral font -> `rus+project:<fontId>`).
  const reviewCombineSpec = useMemo(() => {
    if (
      !trainResult ||
      !isAreaFocusMode ||
      !initialSourcePage ||
      !initialTargetArea ||
      !workspace.setAreaLanguage
    ) {
      return null;
    }
    const trainedToken = projectFontLanguageCode(trainResult.fontId);
    let existingSpec =
      initialTargetArea.language && initialTargetArea.language !== 'auto'
        ? initialTargetArea.language
        : resolveProjectDefaultLanguageSpec(project);
    if (!existingSpec && initialTargetArea.recognition?.detectedLang) {
      existingSpec =
        resolvePackCodeFromLanguage(
          initialTargetArea.recognition.detectedLang,
          installedPacks,
          knownPacks,
        ) ?? '';
    }
    if (!existingSpec) return null;
    const combined = combineLanguageTokens(existingSpec, trainedToken, project);
    return isMultiLanguageSpec(combined) && combined !== existingSpec ? combined : null;
  }, [
    initialSourcePage,
    initialTargetArea,
    installedPacks,
    isAreaFocusMode,
    knownPacks,
    project,
    trainResult,
    workspace.setAreaLanguage,
  ]);

  const selectedLangOption = useMemo(() => {
    const found = searchableLangOptions.find((opt) => opt.code === workingBaseLanguage);
    if (found) return found;
    return {
      code: workingBaseLanguage,
      label: formatOcrLanguageLabel(t, i18n, workingBaseLanguage),
      searchText: workingBaseLanguage.toLocaleLowerCase(),
      group: 'notInstalled' as const,
    };
  }, [i18n, searchableLangOptions, t, workingBaseLanguage]);

  const filteredLangOptions = useMemo(() => {
    const q = langQuery.trim().toLocaleLowerCase();
    if (!q) return searchableLangOptions;
    return searchableLangOptions.filter((opt) => opt.searchText.includes(q));
  }, [langQuery, searchableLangOptions]);

  const focusLineInput = useCallback((lineId: string) => {
    const focusNow = (): boolean => {
      const el = lineInputRefs.current.get(lineId);
      if (el && el.isConnected) {
        el.focus();
        el.select();
        return true;
      }
      return false;
    };
    if (focusNow()) return;
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        focusNow();
      });
    }
  }, []);

  const updateWorkingSamples = useCallback(
    (
      updater: (prev: OcrTrainingSampleLine[]) => OcrTrainingSampleLine[],
      opts?: { label?: string; coalesceKey?: string },
    ) => {
      if (activeExistingFont) {
        workspace.updateFontSamples(activeExistingFont.id, updater, opts);
      } else {
        setDraftSamples((prev) => updater(prev));
      }
    },
    [activeExistingFont, workspace],
  );

  const handleSelectExistingFont = (font: OcrProjectTrainedFont) => {
    setFontNameTouched(false);
    setFontNameInput(font.name);
    setFontMenuOpen(false);
    setValidationResult(null);
    setErrorText(null);
    setOpenCropLineId(null);
    setCropDraft(null);
    setStartFromChoice(font.hasModel && font.iteration > 0 ? 'previous' : 'base');
  };

  const handleSelectBaseLanguage = (
    code: string,
    options?: { preserveEditedLines?: boolean; preferConfirmedLineIds?: ReadonlySet<string> },
  ) => {
    setLangMenuOpen(false);
    setLangQuery('');
    setValidationResult(null);
    setErrorText(null);

    if (code === workingBaseLanguage && (activeExistingFont || isDraftNewFont)) {
      return;
    }

    const preserveEdits = Boolean(options?.preserveEditedLines);
    const preservedLines = preserveEdits
      ? samples.filter(
          (line) =>
            line.status === 'confirmed' ||
            (line.rawOcrText !== undefined && line.text !== line.rawOcrText) ||
            Boolean(options?.preferConfirmedLineIds?.has(line.id)),
        )
      : [];

    // Refresh matching project font / base pack when switching language:
    // prefer an existing project font for `code`, otherwise switch to an auto-named draft for `code`.
    // When switching from a cross-script warning (`preserveEdits`), create a fresh draft for `code`
    // rather than mutating an existing differently-named font's base language.
    const matchingExisting = findProjectFontForBaseLanguage(project, code);
    let nextFontId: string;
    let nextIsDraft: boolean;

    if (matchingExisting && (activeExistingFont !== null || !fontNameTouched || preserveEdits)) {
      handleSelectExistingFont(matchingExisting);
      nextFontId = matchingExisting.id;
      nextIsDraft = false;
    } else if (!preserveEdits && activeExistingFont && !activeExistingFont.hasModel) {
      workspace.updateFontBaseLanguage(activeExistingFont.id, code);
      nextFontId = activeExistingFont.id;
      nextIsDraft = false;
    } else {
      setDraftBaseLangChoice(code);
      if (activeExistingFont !== null || !fontNameTouched || preserveEdits) {
        setFontNameInput(buildAutoFontName(code));
        setFontNameTouched(false);
      }
      setStartFromChoice('base');
      nextFontId = draftFontId;
      nextIsDraft = true;
    }

    // Collect area targets AND manual crops (`areaId === ''`) to transfer into `nextFontId` so
    // cropped PNGs exist in the target font's scratch directory and edited text carries over.
    // Always include extra-source `(pageId, areaId)` pairs from `preservedLines` even in area mode.
    const extractTargets: { pageId: string; areaId: string }[] = [];
    const seenTarget = new Set<string>();
    const preservedManualLines = preservedLines.filter((line) => !line.areaId && line.pageId);
    if (isAreaFocusMode && initialSourcePage && initialTargetArea) {
      seenTarget.add(`${initialSourcePage.id}::${initialTargetArea.id}`);
      extractTargets.push({ pageId: initialSourcePage.id, areaId: initialTargetArea.id });
    }
    if (preserveEdits) {
      for (const line of preservedLines) {
        if (!line.pageId || !line.areaId) continue;
        const key = `${line.pageId}::${line.areaId}`;
        if (!seenTarget.has(key)) {
          seenTarget.add(key);
          extractTargets.push({ pageId: line.pageId, areaId: line.areaId });
        }
      }
    }

    const recropPreservedManualLines = async () => {
      const rpc = ctx.rpc;
      if (!rpc || preservedManualLines.length === 0) return;
      setBusyAction('crop');
      try {
        await workspace.flushSync();
        const existingList = nextIsDraft
          ? draftSamples
          : (ctx.store.getState().ocrState?.project.trainedFonts?.find((f) => f.id === nextFontId)
              ?.samples ?? []);
        const accrued: OcrTrainingSampleLine[] = [...existingList];
        const created: OcrTrainingSampleLine[] = [];
        for (const line of preservedManualLines) {
          const newLineId = generateManualLineId(accrued);
          const res = await rpc.runJob('ocrProject.cropTrainingLine', {
            sessionId,
            fontId: nextFontId,
            lineId: newLineId,
            pageId: line.pageId,
            rect: line.rect,
            prefillRawOcr: false,
            ...(nextIsDraft ? { allowDraft: true, prefillLanguage: code } : {}),
          });
          if (!mountedRef.current) return;
          const keepConfirmed = options?.preferConfirmedLineIds
            ? options.preferConfirmedLineIds.has(line.id)
            : line.status === 'confirmed';
          const cloned: OcrTrainingSampleLine = {
            ...res.line,
            manualCrop: true,
            text: line.text,
            status: keepConfirmed && line.text.trim().length > 0 ? 'confirmed' : 'pending',
          };
          accrued.push(cloned);
          created.push(cloned);
        }
        if (created.length > 0 && mountedRef.current) {
          if (nextIsDraft) {
            setDraftSamples((prev) => mergeAdditiveTrainingLines(prev, created).merged);
          } else {
            workspace.updateFontSamples(
              nextFontId,
              (prev) => mergeAdditiveTrainingLines(prev, created).merged,
              { label: t('ocrTraining.trainer.baseLangLabel') },
            );
          }
        }
      } catch (error) {
        if (mountedRef.current) {
          setErrorText(t('ocrTraining.trainer.errorCropFailed', { reason: errorDetail(error) }));
        }
      } finally {
        if (mountedRef.current) setBusyAction(null);
      }
    };

    if ((extractTargets.length > 0 || preservedManualLines.length > 0) && ctx.rpc) {
      void (async () => {
        if (extractTargets.length > 0) {
          await runExtractForTargets(extractTargets, false, {
            fontIdOverride: nextFontId,
            prefillLanguageOverride: code,
            isDraftOverride: nextIsDraft,
            ...(isAreaFocusMode && initialSourcePage && initialTargetArea
              ? {
                  replaceUneditedTargetArea: {
                    pageId: initialSourcePage.id,
                    areaId: initialTargetArea.id,
                  },
                }
              : {}),
            ...(preservedLines.length > 0
              ? {
                  preservedEdits: preservedLines,
                  preferConfirmedLineIds: options?.preferConfirmedLineIds,
                }
              : {}),
          });
        }
        if (preservedManualLines.length > 0 && mountedRef.current) {
          await recropPreservedManualLines();
        }
      })();
    } else if (preservedLines.length > 0) {
      // Fallback when no RPC area re-extraction is available (e.g. manual crops or offline tests).
      const carried = preservedLines.map((line) => ({
        ...line,
        status: (
          options?.preferConfirmedLineIds
            ? options.preferConfirmedLineIds.has(line.id)
            : line.status === 'confirmed'
        )
          ? ('confirmed' as const)
          : ('pending' as const),
      }));
      if (nextIsDraft) {
        setDraftSamples((prev) => mergeAdditiveTrainingLines(prev, carried).merged);
      } else {
        workspace.updateFontSamples(
          nextFontId,
          (prev) => mergeAdditiveTrainingLines(prev, carried).merged,
          { label: t('ocrTraining.trainer.baseLangLabel') },
        );
      }
    }
  };

  const ensureFontCommitted = async (
    reason: 'train' | 'validate',
  ): Promise<OcrProjectTrainedFont | null> => {
    if (activeExistingFont) return activeExistingFont;
    const nameErr = validateProjectFontName(fontNameInput, trainedFonts);
    if (nameErr) {
      setErrorText(
        t(
          nameErr === 'empty'
            ? 'ocrTraining.trainer.nameErrorEmpty'
            : nameErr === 'tooLong'
              ? 'ocrTraining.trainer.nameErrorTooLong'
              : 'ocrTraining.trainer.nameErrorDuplicate',
        ),
      );
      return null;
    }

    const trimmed = fontNameInput.trim();
    const answer = await ctx.dialogs.showMessage({
      caption: t('ocrTraining.trainer.confirmCreateFontCaption'),
      text: t(
        reason === 'train'
          ? 'ocrTraining.trainer.confirmCreateFontText'
          : 'ocrTraining.trainer.confirmCreateForValidateText',
        { name: trimmed },
      ),
      buttons: 'yesNo',
      defaultButton: 'yes',
      icon: 'question',
      testId: 'ocr-training-create-confirm-dialog',
    });
    if (!mountedRef.current || answer !== 'yes') return null;

    setBusyAction('create');
    try {
      const created = await workspace.createFont({
        id: draftFontId,
        name: trimmed,
        baseLanguage: workingBaseLanguage,
        ...(forkFromFontId ? { forkFromFontId } : {}),
        ...(draftSamples.length > 0 ? { initialSamples: draftSamples } : {}),
      });
      if (!mountedRef.current || !created) return null;
      setDraftSamples([]);
      setForkFromFontId('');
      setDraftFontId(generateProjectFontId([...trainedFonts, created]));
      setFontNameInput(created.name);
      setStartFromChoice('base');
      return created;
    } catch (error) {
      if (mountedRef.current) {
        setErrorText(
          t(
            forkFromFontId
              ? 'ocrTraining.trainer.errorForkFailed'
              : 'ocrTraining.trainer.errorCreateFailed',
            { reason: errorDetail(error) },
          ),
        );
      }
      return null;
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  };

  const runExtractForTargets = useCallback(
    async (
      targets: { pageId: string; areaId: string }[],
      focusNew: boolean,
      options?: {
        fontIdOverride?: string;
        prefillLanguageOverride?: string;
        isDraftOverride?: boolean;
        replaceUneditedTargetArea?: { pageId: string; areaId: string };
        preservedEdits?: readonly OcrTrainingSampleLine[];
        preferConfirmedLineIds?: ReadonlySet<string>;
      },
    ) => {
      const rpc = ctx.rpc;
      if (!rpc || targets.length === 0) return;
      const targetFontId = options?.fontIdOverride ?? workingFontId;
      const targetIsDraft = options?.isDraftOverride ?? isDraftNewFont;
      const targetPrefillLang = options?.prefillLanguageOverride ?? workingBaseLanguage;
      setErrorText(null);
      setBusyAction('extract');
      try {
        await workspace.flushSync();
        const res = await rpc.runJob('ocrProject.extractTrainingLines', {
          sessionId,
          fontId: targetFontId,
          targets,
          prefillRawOcr: true,
          ...(targetIsDraft ? { allowDraft: true } : {}),
          ...(targetPrefillLang ? { prefillLanguage: targetPrefillLang } : {}),
        });
        if (!mountedRef.current) return;
        const rawExtracted = res.lines ?? [];
        const extracted =
          options?.preservedEdits && options.preservedEdits.length > 0
            ? applyPreservedTrainingEdits(
                rawExtracted,
                options.preservedEdits,
                options.preferConfirmedLineIds,
              )
            : rawExtracted;
        if (extracted.length > 0) {
          let firstNewId: string | null = null;
          const applyMerge = (prev: OcrTrainingSampleLine[]): OcrTrainingSampleLine[] => {
            const base = options?.replaceUneditedTargetArea
              ? prev.filter((line) => {
                  const sameArea =
                    line.pageId === options.replaceUneditedTargetArea!.pageId &&
                    line.areaId === options.replaceUneditedTargetArea!.areaId;
                  if (!sameArea) return true;
                  // Keep lines the user already confirmed, excluded, or edited; replace untouched prefill.
                  return (
                    line.status !== 'pending' ||
                    (line.rawOcrText !== undefined && line.text !== line.rawOcrText)
                  );
                })
              : prev;
            const { merged, firstAddedId } = mergeAdditiveTrainingLines(base, extracted);
            firstNewId = firstAddedId;
            return merged;
          };
          if (targetIsDraft) {
            setDraftSamples(applyMerge);
          } else {
            workspace.updateFontSamples(targetFontId, applyMerge, {
              label: t('ocrTraining.trainer.extractButton'),
            });
          }
          setValidationResult(null);
          setFilter('all');
          if (focusNew && firstNewId) focusLineInput(firstNewId);
        }
      } catch (error) {
        if (mountedRef.current) {
          setErrorText(t('ocrTraining.trainer.errorExtractFailed', { reason: errorDetail(error) }));
        }
      } finally {
        if (mountedRef.current) setBusyAction(null);
      }
    },
    [
      ctx.rpc,
      focusLineInput,
      isDraftNewFont,
      sessionId,
      t,
      workingBaseLanguage,
      workingFontId,
      workspace,
    ],
  );

  // In area-focused additive mode, auto-extract lines from the target area immediately on open.
  useEffect(() => {
    if (!isAreaFocusMode || !initialSourcePage || !initialTargetArea || !ctx.rpc) return;
    if (autoExtractedAreaRef.current) return;
    autoExtractedAreaRef.current = true;
    void runExtractForTargets(
      [{ pageId: initialSourcePage.id, areaId: initialTargetArea.id }],
      true,
    );
  }, [ctx.rpc, initialSourcePage, initialTargetArea, isAreaFocusMode, runExtractForTargets]);

  const handleExtractLines = async () => {
    if (!selectedSourcePage || busyAction) return;
    const targets =
      effectiveSourceAreaId === '__all__'
        ? sourceTextAreas.map((area) => ({ pageId: selectedSourcePage.id, areaId: area.id }))
        : [{ pageId: selectedSourcePage.id, areaId: effectiveSourceAreaId }];
    await runExtractForTargets(targets, true);
  };

  const handleAddManualCrop = async () => {
    const rpc = ctx.rpc;
    if (!rpc || !selectedSourcePage || busyAction) return;
    setErrorText(null);
    setBusyAction('crop');
    try {
      await workspace.flushSync();
      const targetArea =
        effectiveSourceAreaId !== '__all__'
          ? sourceTextAreas.find((a) => a.id === effectiveSourceAreaId)
          : sourceTextAreas[0];
      const defaultRect: NormalizedRect = targetArea
        ? clampRect({
            x: targetArea.rect.x,
            y: targetArea.rect.y,
            w: targetArea.rect.w,
            h: Math.min(0.06, Math.max(0.025, targetArea.rect.h / 4)),
          })
        : { x: 0.1, y: 0.2, w: 0.8, h: 0.05 };
      const lineId = generateManualLineId(samples);
      const res = await rpc.runJob('ocrProject.cropTrainingLine', {
        sessionId,
        fontId: workingFontId,
        lineId,
        pageId: selectedSourcePage.id,
        rect: defaultRect,
        prefillRawOcr: false,
        ...(isDraftNewFont ? { allowDraft: true, prefillLanguage: workingBaseLanguage } : {}),
      });
      if (!mountedRef.current) return;
      const createdLine: OcrTrainingSampleLine = { ...res.line, manualCrop: true };
      updateWorkingSamples((prev) => [...prev, createdLine], {
        label: t('ocrTraining.trainer.addManualCropButton'),
      });
      setCropRevByLine((prev) => ({
        ...prev,
        [createdLine.id]: (prev[createdLine.id] ?? 0) + 1,
      }));
      setOpenCropLineId(createdLine.id);
      setCropDraft(rectToCropDraft(createdLine.rect));
      setValidationResult(null);
      setFilter('all');
      focusLineInput(createdLine.id);
    } catch (error) {
      if (mountedRef.current) {
        setErrorText(t('ocrTraining.trainer.errorCropFailed', { reason: errorDetail(error) }));
      }
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  };

  const handleRecropLine = async (line: OcrTrainingSampleLine) => {
    const rpc = ctx.rpc;
    if (!rpc || !cropDraft || busyAction) return;
    const pageId = line.pageId || selectedSourcePage?.id || pages[0]?.id || '';
    if (!pageId) return;
    const rect = cropDraftToRect(cropDraft);

    setErrorText(null);
    setBusyAction('crop');
    try {
      await workspace.flushSync();
      const res = await rpc.runJob('ocrProject.cropTrainingLine', {
        sessionId,
        fontId: workingFontId,
        lineId: line.id,
        pageId,
        rect,
        prefillRawOcr: false,
        ...(isDraftNewFont ? { allowDraft: true, prefillLanguage: workingBaseLanguage } : {}),
      });
      if (!mountedRef.current) return;
      updateWorkingSamples(
        (prev) =>
          prev.map((item) =>
            item.id === line.id
              ? {
                  ...item,
                  rect: res.line.rect,
                  imageEntry: res.line.imageEntry || item.imageEntry,
                  manualCrop: true,
                }
              : item,
          ),
        { label: t('ocrTraining.trainer.recropButton') },
      );
      setCropRevByLine((prev) => ({
        ...prev,
        [line.id]: (prev[line.id] ?? 0) + 1,
      }));
      setCropDraft(rectToCropDraft(res.line.rect));
    } catch (error) {
      if (mountedRef.current) {
        setErrorText(t('ocrTraining.trainer.errorCropFailed', { reason: errorDetail(error) }));
      }
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  };

  const handleLineTextChange = (lineId: string, rawValue: string) => {
    const cleaned = rawValue.replace(/[\r\n]+/g, ' ');
    setValidationResult(null);
    updateWorkingSamples(
      (prev) =>
        prev.map((line) => {
          if (line.id !== lineId) return line;
          const nonEmpty = cleaned.trim().length > 0;
          // Auto-confirm non-empty lines as soon as the user corrects them so Start Training
          // enables immediately without requiring a redundant per-row Confirm click.
          const nextStatus = !nonEmpty
            ? 'pending'
            : line.status === 'pending' && cleaned !== line.text
              ? 'confirmed'
              : line.status;
          return { ...line, text: cleaned, status: nextStatus };
        }),
      {
        label: t('ocrTraining.trainer.title'),
        coalesceKey: `ocr-training-line-${workingFontId}-${lineId}`,
      },
    );
  };

  const handleConfirmAllPending = () => {
    if (pendingNonEmptyCount === 0 || busyAction) return;
    setValidationResult(null);
    updateWorkingSamples(
      (prev) =>
        prev.map((line) =>
          line.status === 'pending' && line.text.trim().length > 0
            ? { ...line, status: 'confirmed' }
            : line,
        ),
      { label: t('ocrTraining.trainer.confirmAllButton') },
    );
  };

  const handleConfirmLineAndAdvance = (lineId: string, advanceFocus: boolean) => {
    const currentIndex = samples.findIndex((l) => l.id === lineId);
    const current = currentIndex >= 0 ? samples[currentIndex] : null;
    if (!current || current.text.trim().length === 0) return;

    const alreadyConfirmed = current.status === 'confirmed';
    if (!alreadyConfirmed || !advanceFocus) {
      setValidationResult(null);
      const nextStatus = !advanceFocus && alreadyConfirmed ? 'pending' : 'confirmed';
      updateWorkingSamples(
        (prev) => prev.map((line) => (line.id === lineId ? { ...line, status: nextStatus } : line)),
        { label: t('ocrTraining.trainer.lineConfirmButton') },
      );
    }

    if (advanceFocus) {
      // Advance focus to the next pending/unconfirmed line after current, wrapping if needed.
      const after = samples.slice(currentIndex + 1);
      const before = samples.slice(0, currentIndex);
      const nextTarget =
        after.find((l) => l.status === 'pending') ??
        before.find((l) => l.status === 'pending') ??
        after.find((l) => l.status !== 'excluded') ??
        null;
      if (nextTarget) {
        focusLineInput(nextTarget.id);
      }
    }
  };

  const handleToggleExclude = (lineId: string) => {
    setValidationResult(null);
    updateWorkingSamples(
      (prev) =>
        prev.map((line) => {
          if (line.id !== lineId) return line;
          const nextStatus = line.status === 'excluded' ? 'pending' : 'excluded';
          return { ...line, status: nextStatus };
        }),
      { label: t('ocrTraining.trainer.lineExcludeButton') },
    );
  };

  const handleMoveLine = (lineId: string, delta: -1 | 1) => {
    updateWorkingSamples(
      (prev) => {
        const pos = prev.findIndex((line) => line.id === lineId);
        const target = pos + delta;
        if (pos < 0 || target < 0 || target >= prev.length) return prev;
        const next = prev.slice();
        const item = next[pos]!;
        next[pos] = next[target]!;
        next[target] = item;
        return next;
      },
      {
        label: t(
          delta < 0
            ? 'ocrTraining.trainer.lineMoveUpButton'
            : 'ocrTraining.trainer.lineMoveDownButton',
        ),
      },
    );
  };

  const handleRemoveLine = (lineId: string) => {
    setValidationResult(null);
    if (openCropLineId === lineId) {
      setOpenCropLineId(null);
      setCropDraft(null);
    }
    updateWorkingSamples((prev) => prev.filter((line) => line.id !== lineId), {
      label: t('ocrTraining.trainer.lineRemoveButton'),
    });
  };

  const runValidateWithBasePackCheck = async (
    targetFont: OcrProjectTrainedFont,
    promptOnIssue: boolean,
  ): Promise<OcrValidateTrainingResult | null> => {
    const rpc = ctx.rpc;
    if (!rpc) return null;
    const startMode: 'base' | 'previous' =
      targetFont.hasModel && targetFont.iteration > 0 ? startFromChoice : 'base';
    await workspace.flushSync();
    let result = await rpc.runJob('ocrProject.validateTraining', {
      sessionId,
      fontId: targetFont.id,
      startFrom: startMode,
    });
    if (!mountedRef.current) return null;
    setValidationResult(result);

    for (
      let attempt = 0;
      attempt < 3 && promptOnIssue && result.baseStatus !== 'trainable';
      attempt += 1
    ) {
      const outcome = await workspace.promptLanguagePack({
        mode: result.baseStatus,
        code: result.baseLanguage || targetFont.baseLanguage,
        source: 'explicit',
      });
      if (!mountedRef.current) return null;
      if (outcome !== 'imported' && outcome !== 'enabled' && outcome !== 'recheckOk') {
        return null;
      }
      await workspace.flushSync();
      result = await rpc.runJob('ocrProject.validateTraining', {
        sessionId,
        fontId: targetFont.id,
        startFrom: startMode,
      });
      if (!mountedRef.current) return null;
      setValidationResult(result);
    }

    return result;
  };

  const handleValidateClick = async () => {
    if (busyAction) return;
    setErrorText(null);
    const targetFont = await ensureFontCommitted('validate');
    if (!targetFont || !mountedRef.current) return;
    setBusyAction('validate');
    try {
      await runValidateWithBasePackCheck(targetFont, true);
    } catch (error) {
      setErrorText(t('ocrTraining.trainer.errorValidateFailed', { reason: errorDetail(error) }));
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  };

  const cancelRunningJob = useCallback(async () => {
    setCancellingRun(true);
    const jobId = activeJobIdRef.current;
    if (!jobId) {
      cancelPendingRef.current = true;
      return;
    }
    if (ctx.rpc) {
      await ctx.rpc.call('job.cancel', { jobId }).catch(() => undefined);
    }
  }, [ctx.rpc]);

  const handleStopKeepBest = async () => {
    const jobId = activeJobIdRef.current;
    if (!ctx.rpc || !jobId || stoppingBest || cancellingRun) return;
    setStoppingBest(true);
    try {
      await ctx.rpc.call('ocrProject.stopTrainFont', { sessionId, jobId });
    } catch (error) {
      if (mountedRef.current) {
        setStoppingBest(false);
        setErrorText(t('ocrTraining.trainer.errorTrainFailed', { reason: errorDetail(error) }));
      }
    }
  };

  const handleStartTraining = async () => {
    const rpc = ctx.rpc;
    if (!rpc || busyAction) return;
    if (confirmedCount < minRequiredLines) {
      setErrorText(t('ocrTraining.trainer.errorNotEnoughConfirmed', { min: minRequiredLines }));
      return;
    }

    setErrorText(null);
    const targetFont = await ensureFontCommitted('train');
    if (!targetFont || !mountedRef.current) return;
    const startMode: 'base' | 'previous' =
      targetFont.hasModel && targetFont.iteration > 0 ? startFromChoice : 'base';

    setBusyAction('validate');
    let validated: OcrValidateTrainingResult | null;
    try {
      validated = await runValidateWithBasePackCheck(targetFont, true);
    } catch (error) {
      setErrorText(t('ocrTraining.trainer.errorValidateFailed', { reason: errorDetail(error) }));
      if (mountedRef.current) setBusyAction(null);
      return;
    }
    if (!mountedRef.current) return;
    setBusyAction(null);

    if (!validated || validated.baseStatus !== 'trainable') return;
    if (validated.confirmedCount < minRequiredLines || !validated.ok) {
      setErrorText(t('ocrTraining.trainer.errorNotEnoughConfirmed', { min: minRequiredLines }));
      return;
    }

    if (validated.unsupportedChars.length > 0) {
      const baseLang = validated.baseLanguage || targetFont.baseLanguage;
      const badChars = validated.unsupportedChars.join(' ');
      const skippedCount =
        validated.skippedConfirmedCount ?? validated.unsupportedLines?.length ?? 0;
      const usableCount =
        validated.usableConfirmedCount ?? Math.max(0, validated.confirmedCount - skippedCount);

      // Block before launching the trainer when skipping unsupported lines leaves too few usable lines.
      if (usableCount === 0) {
        setErrorText(
          t('ocrTraining.trainer.errorAllLinesUnsupported', {
            base: baseLang,
            chars: badChars,
          }),
        );
        return;
      }
      if (usableCount < minRequiredLines) {
        setErrorText(
          t('ocrTraining.trainer.errorNotEnoughUsableLines', {
            base: baseLang,
            chars: badChars,
            usable: usableCount,
            skipped: skippedCount,
            min: minRequiredLines,
          }),
        );
        return;
      }

      const answer = await ctx.dialogs.showMessage({
        text:
          skippedCount > 0
            ? t('ocrTraining.trainer.unsupportedCharsSkipConfirmText', {
                base: baseLang,
                chars: badChars,
                skipped: skippedCount,
                usable: usableCount,
              })
            : t('ocrTraining.trainer.unsupportedCharsConfirmText', {
                base: baseLang,
                chars: badChars,
              }),
        caption: t('ocrTraining.trainer.unsupportedCharsConfirmCaption'),
        buttons: 'yesNo',
        defaultButton: 'no',
        icon: 'warning',
        testId: 'ocr-training-unsupported-confirm',
      });
      if (!mountedRef.current || answer !== 'yes') return;
    }

    // Enter responsive modal training progress phase.
    cancelPendingRef.current = false;
    activeJobIdRef.current = null;
    setActiveJobId(null);
    setStoppingBest(false);
    setCancellingRun(false);
    setProgressState({
      phase: 'baseline',
      done: 0,
      total: 0,
      percent: 0,
      elapsedMs: 0,
      etaMs: null,
      trainCer: -1,
      evalCer: -1,
      bestEvalCer: -1,
      hasBest: false,
    });
    setViewMode('running');
    workspace.setActiveTraining({
      jobId: null,
      cancel: cancelRunningJob,
    });

    try {
      const result = await rpc.runJob(
        'ocrProject.trainFont',
        {
          sessionId,
          fontId: targetFont.id,
          startFrom: startMode,
          preset,
          ...(isAreaFocusMode ? { allowSmallDataset: true } : {}),
        },
        {
          onStart: (jobId) => {
            activeJobIdRef.current = jobId;
            if (mountedRef.current) {
              setActiveJobId(jobId);
            }
            workspace.setActiveTraining({
              jobId,
              cancel: cancelRunningJob,
            });
            if (cancelPendingRef.current) {
              void rpc.call('job.cancel', { jobId }).catch(() => undefined);
            }
          },
          onProgress: (progress: JobProgress) => {
            if (!mountedRef.current) return;
            const phase =
              progress.phase === 'training' || progress.phase === 'finalizing'
                ? progress.phase
                : 'baseline';
            const total = Math.max(0, progress.total ?? 0);
            const done = Math.max(0, progress.done ?? 0);
            const computedPct =
              progress.percent !== undefined && Number.isFinite(progress.percent)
                ? Math.max(0, Math.min(100, Math.round(progress.percent)))
                : total > 0
                  ? Math.max(0, Math.min(100, Math.round((done / total) * 100)))
                  : 0;
            setProgressState((prev) => ({
              phase,
              done,
              total,
              percent: computedPct,
              elapsedMs: progress.elapsedMs ?? prev.elapsedMs,
              etaMs: progress.etaMs !== undefined ? progress.etaMs : prev.etaMs,
              trainCer: progress.trainCer ?? prev.trainCer,
              evalCer: progress.evalCer ?? prev.evalCer,
              bestEvalCer: progress.bestEvalCer ?? prev.bestEvalCer,
              hasBest: progress.hasBest ?? prev.hasBest,
            }));
          },
        },
      );

      activeJobIdRef.current = null;
      workspace.setActiveTraining(null);
      if (!mountedRef.current) return;

      const degraded = Boolean(result.degraded || result.trainedCer > result.baselineCer);
      setTrainResult({ ...result, degraded });
      // Read the fresh store snapshot because `ensureFontCommitted` may have just added
      // `result.fontId` during this async handler (so the render closure `project` is stale).
      const latestProject = ctx.store.getState().ocrState?.project ?? project;
      const latestPage = initialSourcePage
        ? (latestProject?.pages.find((p) => p.id === initialSourcePage.id) ?? initialSourcePage)
        : null;
      const latestArea =
        initialTargetArea && latestPage
          ? (latestPage.areas.find((a) => a.id === initialTargetArea.id) ?? initialTargetArea)
          : initialTargetArea;
      const areaExistingSpec =
        isAreaFocusMode && latestArea
          ? latestArea.language && latestArea.language !== 'auto'
            ? latestArea.language
            : resolveProjectDefaultLanguageSpec(latestProject) ||
              resolvePackCodeFromLanguage(
                latestArea.recognition?.detectedLang,
                installedPacks,
                knownPacks,
              ) ||
              ''
          : '';
      const combinedAreaSpec = areaExistingSpec
        ? combineLanguageTokens(
            areaExistingSpec,
            projectFontLanguageCode(result.fontId),
            latestProject,
          )
        : '';
      const willCombineCrossScript = Boolean(
        workspace.setAreaLanguage &&
        combinedAreaSpec &&
        isMultiLanguageSpec(combinedAreaSpec) &&
        combinedAreaSpec !== areaExistingSpec,
      );
      setCombineWithAreaOnApply(!degraded && willCombineCrossScript);
      setSetAsDefaultOnApply(
        !degraded && !willCombineCrossScript && !resolveProjectDefaultLanguageSpec(latestProject),
      );
      setViewMode('review');
    } catch (error) {
      activeJobIdRef.current = null;
      workspace.setActiveTraining(null);
      if (!mountedRef.current) return;
      setViewMode('setup');
      if (
        cancelPendingRef.current ||
        (error instanceof RpcError && error.code === RpcErrorCode.cancelled)
      ) {
        storeActions.setStatusMessage(ctx.store, t('ocrTraining.trainer.statusCancelled'));
        return;
      }
      const errCode =
        error instanceof RpcError
          ? (error.data as { code?: unknown } | undefined)?.code
          : undefined;
      if (errCode === 'noUsableSamples') {
        setErrorText(
          t('ocrTraining.trainer.errorNoUsableSamples', {
            base: targetFont.baseLanguage,
          }),
        );
        return;
      }
      setErrorText(t('ocrTraining.trainer.errorTrainFailed', { reason: errorDetail(error) }));
    }
  };

  const handleApplyCandidate = async () => {
    if (!trainResult || busyAction) return;
    setErrorText(null);
    setBusyAction('apply');
    try {
      const ok = await workspace.applyTrainedFont({
        fontId: trainResult.fontId,
        candidateId: trainResult.candidateId,
        setAsDefault: setAsDefaultOnApply,
      });
      if (!mountedRef.current) return;
      if (ok) {
        if (
          combineWithAreaOnApply &&
          reviewCombineSpec &&
          initialSourcePage &&
          initialTargetArea &&
          workspace.setAreaLanguage
        ) {
          workspace.setAreaLanguage(initialSourcePage.id, initialTargetArea.id, reviewCombineSpec);
        }
        const updatedFont = ctx.store
          .getState()
          .ocrState?.project.trainedFonts?.find((f) => f.id === trainResult.fontId);
        storeActions.setStatusMessage(
          ctx.store,
          t('ocrTraining.trainer.statusApplied', {
            name: updatedFont?.name ?? activeFont?.name ?? trainResult.fontId,
            iteration: updatedFont?.iteration ?? (activeFont?.iteration ?? 0) + 1,
          }),
        );
        setTrainResult(null);
        onClose();
      }
    } catch (error) {
      setErrorText(t('ocrTraining.trainer.errorApplyFailed', { reason: errorDetail(error) }));
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  };

  const handleDiscardCandidate = async (closeAfter = false) => {
    if (!trainResult) {
      if (closeAfter) onClose();
      return;
    }
    const candidateId = trainResult.candidateId;
    setTrainResult(null);
    if (ctx.rpc && sessionId) {
      await ctx.rpc
        .call('ocrProject.discardTrainedFont', { sessionId, candidateId })
        .catch(() => undefined);
    }
    storeActions.setStatusMessage(ctx.store, t('ocrTraining.trainer.statusDiscarded'));
    if (closeAfter) {
      onClose();
    } else if (mountedRef.current) {
      setViewMode('setup');
    }
  };

  const handleExportActiveFont = async () => {
    if (!activeFont || !activeFont.hasModel || busyAction) return;
    setErrorText(null);
    setBusyAction('export');
    try {
      await workspace.exportFont(activeFont);
    } catch (error) {
      setErrorText(t('ocrTraining.export.errorFailed', { reason: errorDetail(error) }));
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  };

  const handleInstallActiveFont = async () => {
    if (!activeFont || !activeFont.hasModel || busyAction) return;
    setErrorText(null);
    setBusyAction('install');
    try {
      await workspace.installFont(activeFont);
    } catch (error) {
      setErrorText(t('ocrTraining.install.errorFailed', { reason: errorDetail(error) }));
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  };

  const canStartTraining =
    viewMode === 'setup' &&
    fontNameInput.trim().length > 0 &&
    confirmedCount >= minRequiredLines &&
    !busyAction &&
    Boolean(ctx.rpc);

  const isDegraded = Boolean(
    trainResult && (trainResult.degraded || trainResult.trainedCer > trainResult.baselineCer),
  );

  // Build footer buttons declaratively according to active view mode.
  const canStopBest =
    progressState.hasBest &&
    activeJobId !== null &&
    !stoppingBest &&
    !cancellingRun &&
    progressState.phase !== 'finalizing';
  const buttons: DialogButton[] =
    viewMode === 'running'
      ? [
          {
            id: 'stopBest',
            testId: 'ocr-training-stop-best',
            label: stoppingBest
              ? t('ocrTraining.trainer.stoppingBestButton')
              : t('ocrTraining.trainer.stopBestButton'),
            title: t('tip.ocrTraining.stopKeepBest'),
            disabled: !canStopBest,
            onClick: () => void handleStopKeepBest(),
          },
          {
            id: 'cancelRun',
            testId: 'ocr-training-cancel-run',
            label: cancellingRun
              ? t('ocrTraining.trainer.cancellingTrainingButton')
              : t('ocrTraining.trainer.cancelTrainingButton'),
            title: t('tip.ocrTraining.cancelTraining'),
            disabled: cancellingRun,
            onClick: () => void cancelRunningJob(),
          },
        ]
      : viewMode === 'review'
        ? [
            {
              id: 'apply',
              testId: 'ocr-training-review-apply',
              label: t('ocrTraining.trainer.reviewApplyButton'),
              title: t('tip.ocrTraining.reviewApply'),
              disabled: busyAction === 'apply',
              onClick: () => void handleApplyCandidate(),
            },
            {
              id: 'discard',
              testId: 'ocr-training-review-discard',
              label: t('ocrTraining.trainer.reviewDiscardButton'),
              title: t('tip.ocrTraining.reviewDiscard'),
              disabled: busyAction === 'apply',
              onClick: () => void handleDiscardCandidate(false),
            },
          ]
        : [
            {
              id: 'start',
              testId: 'ocr-training-start-btn',
              label: t('ocrTraining.trainer.startTrainingButton'),
              title:
                confirmedCount >= minRequiredLines
                  ? t('tip.ocrTraining.startTraining')
                  : t('tip.ocrTraining.startTrainingNeedMore', {
                      min: minRequiredLines,
                    }),
              disabled: !canStartTraining,
              onClick: () => void handleStartTraining(),
            },
            {
              id: 'close',
              testId: 'ocr-training-close-btn',
              label: t('ocrTraining.trainer.closeButton'),
              title: t('tip.ocrTraining.closeTrainer'),
              disabled: busyAction !== null,
              onClick: onClose,
            },
          ];

  const activeDisplayName = activeFont?.name ?? fontNameInput.trim();
  const dialogTitle =
    viewMode === 'running'
      ? t('ocrTraining.trainer.progressTitle', { name: activeDisplayName })
      : viewMode === 'review'
        ? t('ocrTraining.trainer.reviewTitle', { name: activeDisplayName })
        : t('ocrTraining.trainer.title');

  const phaseText =
    progressState.phase === 'finalizing'
      ? t('ocrTraining.trainer.phaseFinalizing')
      : progressState.phase === 'training'
        ? t('ocrTraining.trainer.phaseTraining')
        : t('ocrTraining.trainer.phaseBaseline');

  const readinessMessage =
    confirmedCount < minRequiredLines
      ? isAreaFocusMode
        ? t('ocrTraining.trainer.readinessAreaNeedOne')
        : t('ocrTraining.trainer.readinessNeedMore', {
            confirmed: confirmedCount,
            min: minRequiredLines,
            remaining: minRequiredLines - confirmedCount,
            recommended: RECOMMENDED_TRAINING_CONFIRMED_LINES,
          })
      : isAreaFocusMode && confirmedCount < MIN_TRAINING_CONFIRMED_LINES
        ? holdoutSplit.evalCount === 0
          ? t('ocrTraining.trainer.readinessAreaNoHoldout', {
              confirmed: confirmedCount,
            })
          : t('ocrTraining.trainer.readinessAreaSmallHoldout', {
              confirmed: confirmedCount,
              train: holdoutSplit.trainCount,
              eval: holdoutSplit.evalCount,
            })
        : confirmedCount >= RECOMMENDED_TRAINING_CONFIRMED_LINES
          ? t('ocrTraining.trainer.readinessRecommended', {
              confirmed: confirmedCount,
              train: holdoutSplit.trainCount,
              eval: holdoutSplit.evalCount,
            })
          : t('ocrTraining.trainer.readinessReady', {
              confirmed: confirmedCount,
              train: holdoutSplit.trainCount,
              eval: holdoutSplit.evalCount,
              recommended: RECOMMENDED_TRAINING_CONFIRMED_LINES,
            });

  return (
    <Dialog
      title={dialogTitle}
      buttons={buttons}
      defaultButtonId={viewMode === 'review' && isDegraded ? 'discard' : null}
      cancelButtonId={
        viewMode === 'running' ? undefined : viewMode === 'review' ? 'discard' : 'close'
      }
      canClose={() => viewMode !== 'running' && busyAction === null}
      testId="ocr-font-training-dialog"
      className="mfbe-ocr-modal-dialog mfbe-ocr-font-training-dialog"
      closeLabel={t('dialog.buttons.close')}
      dataAttributes={{ 'data-phase': viewMode }}
    >
      <div className="mfbe-ocr-training-body">
        {errorText ? (
          <div className="mfbe-ocr-inline-error" role="alert" data-testid="ocr-training-error">
            {errorText}
          </div>
        ) : null}

        {viewMode === 'running' ? (
          <div
            className="mfbe-ocr-training-progress-box"
            data-testid="ocr-font-training-progress"
            data-phase={progressState.phase}
          >
            <div
              className="mfbe-ocr-training-warning-title"
              data-testid="ocr-training-progress-phase"
            >
              {phaseText}
            </div>
            <div data-testid="ocr-training-progress-steps">
              {t('ocrTraining.trainer.progressStepReadout', {
                done: progressState.done,
                total: progressState.total,
                percent: progressState.percent,
              })}
            </div>
            <progress
              className="mfbe-ocr-training-progress-bar"
              max={100}
              value={progressState.percent}
              data-testid="ocr-training-progress-bar"
            />
            <div
              className="mfbe-ocr-training-metrics-grid"
              data-testid="ocr-training-progress-time"
            >
              <div className="mfbe-ocr-training-metric-card">
                <span className="mfbe-ocr-training-metric-label">
                  {t('ocrTraining.trainer.progressElapsed', {
                    time: formatTrainingDuration(progressState.elapsedMs),
                  })}
                </span>
              </div>
              <div className="mfbe-ocr-training-metric-card">
                <span className="mfbe-ocr-training-metric-label">
                  {t('ocrTraining.trainer.progressEta', {
                    time: formatTrainingDuration(progressState.etaMs),
                  })}
                </span>
              </div>
            </div>
            <div className="mfbe-ocr-training-metrics-grid" data-testid="ocr-training-progress-cer">
              <div className="mfbe-ocr-training-metric-card">
                <span className="mfbe-ocr-training-metric-label">
                  {t('ocrTraining.trainer.progressTrainCer', {
                    value: formatCerPercent(progressState.trainCer),
                  })}
                </span>
              </div>
              <div className="mfbe-ocr-training-metric-card">
                <span className="mfbe-ocr-training-metric-label">
                  {t('ocrTraining.trainer.progressEvalCer', {
                    value: formatCerPercent(progressState.evalCer),
                  })}
                </span>
              </div>
              <div className="mfbe-ocr-training-metric-card">
                <span className="mfbe-ocr-training-metric-label">
                  {t('ocrTraining.trainer.progressBestCer', {
                    value: formatCerPercent(progressState.bestEvalCer),
                  })}
                </span>
              </div>
            </div>
          </div>
        ) : viewMode === 'review' && trainResult ? (
          <div className="mfbe-ocr-training-progress-box" data-testid="ocr-font-training-review">
            <div className="mfbe-ocr-training-metrics-grid">
              <div className="mfbe-ocr-training-metric-card">
                <span className="mfbe-ocr-training-metric-label">
                  {t('ocrTraining.trainer.reviewBaselineLabel')}
                </span>
                <span
                  className="mfbe-ocr-training-metric-value"
                  data-testid="ocr-training-review-baseline-cer"
                >
                  {formatCerPercent(trainResult.baselineCer)}
                </span>
              </div>
              <div className="mfbe-ocr-training-metric-card">
                <span className="mfbe-ocr-training-metric-label">
                  {t('ocrTraining.trainer.reviewTrainedLabel')}
                </span>
                <span
                  className="mfbe-ocr-training-metric-value"
                  data-testid="ocr-training-review-trained-cer"
                >
                  {formatCerPercent(trainResult.trainedCer)}
                </span>
              </div>
            </div>

            <div className="mfbe-ocr-muted-hint" data-testid="ocr-training-review-stats">
              {t('ocrTraining.trainer.reviewStatsSummary', {
                steps: trainResult.stepsRun,
                train: trainResult.trainLines,
                eval: trainResult.evalLines,
              })}
            </div>

            {trainResult.stoppedEarly ? (
              <div className="mfbe-ocr-add-notice" data-testid="ocr-training-review-stopped-early">
                {t('ocrTraining.trainer.reviewStoppedEarly')}
              </div>
            ) : null}

            {isDegraded ? (
              <div
                className="mfbe-ocr-inline-error"
                role="alert"
                data-testid="ocr-training-review-degraded-warning"
              >
                {t('ocrTraining.trainer.reviewDegradedWarning', {
                  baseline: formatCerPercent(trainResult.baselineCer),
                  trained: formatCerPercent(trainResult.trainedCer),
                })}
              </div>
            ) : (
              <div className="mfbe-ocr-add-notice" data-testid="ocr-training-review-improved">
                {t('ocrTraining.trainer.reviewImprovedSummary', {
                  baseline: formatCerPercent(trainResult.baselineCer),
                  trained: formatCerPercent(trainResult.trainedCer),
                })}
              </div>
            )}

            {trainResult.evalSamples.length > 0 ? (
              <div className="mfbe-ocr-training-table-wrap">
                <table
                  className="mfbe-ocr-training-table"
                  data-testid="ocr-training-review-samples"
                >
                  <thead>
                    <tr>
                      <th>{t('ocrTraining.trainer.reviewColTruth')}</th>
                      <th>{t('ocrTraining.trainer.reviewColBefore')}</th>
                      <th>{t('ocrTraining.trainer.reviewColAfter')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {trainResult.evalSamples.map((sample) => (
                      <tr key={sample.id} data-testid={`ocr-training-review-sample-${sample.id}`}>
                        <td>{sample.truth}</td>
                        <td>{sample.before}</td>
                        <td>{sample.after}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="mfbe-ocr-muted-hint">{t('ocrTraining.trainer.reviewNoSamples')}</p>
            )}

            {reviewCombineSpec ? (
              <label className="mfbe-ocr-training-radio-label">
                <input
                  type="checkbox"
                  checked={combineWithAreaOnApply}
                  disabled={busyAction === 'apply'}
                  data-testid="ocr-training-combine-area-checkbox"
                  {...tip(t('tip.ocrTraining.reviewCombineArea'))}
                  onChange={(event) => setCombineWithAreaOnApply(event.target.checked)}
                />
                <span>
                  {t('ocrTraining.trainer.reviewCombineAreaLabel', {
                    combined: formatLanguageSpecDisplay(project, reviewCombineSpec).label,
                  })}
                </span>
              </label>
            ) : null}

            <label className="mfbe-ocr-training-radio-label">
              <input
                type="checkbox"
                checked={setAsDefaultOnApply}
                disabled={busyAction === 'apply'}
                data-testid="ocr-training-review-set-default"
                {...tip(t('tip.ocrTraining.reviewSetDefault'))}
                onChange={(event) => setSetAsDefaultOnApply(event.target.checked)}
              />
              <span>
                {t('ocrTraining.trainer.reviewSetDefaultLabel', { name: reviewDefaultDisplayName })}
              </span>
            </label>
          </div>
        ) : (
          <>
            {/* Editable Font Combobox + Searchable Base Language Picker */}
            <div className="mfbe-ocr-training-bar">
              <div className="mfbe-ocr-training-field">
                <span>{t('ocrTraining.trainer.fontSelectLabel')}</span>
                <div ref={fontComboRef} className="mfbe-ocr-combobox">
                  <input
                    type="text"
                    role="combobox"
                    aria-expanded={fontMenuOpen}
                    aria-autocomplete="list"
                    className={`mfbe-ocr-combobox-input${trainedFonts.length === 0 ? ' mfbe-ocr-combobox-input-full' : ''}`}
                    value={fontNameInput}
                    placeholder={t('ocrTraining.trainer.fontNamePlaceholder')}
                    maxLength={80}
                    disabled={busyAction !== null}
                    data-testid="ocr-training-font-input"
                    {...tip(t('tip.ocrTraining.fontCombobox'))}
                    onFocus={() => {
                      if (trainedFonts.length > 0) setFontMenuOpen(true);
                    }}
                    onChange={(event) => {
                      setFontNameTouched(true);
                      setFontNameInput(event.target.value);
                      setValidationResult(null);
                      setErrorText(null);
                      if (trainedFonts.length > 0) setFontMenuOpen(true);
                    }}
                    onKeyDown={(event) => {
                      if (event.key === 'Escape' && fontMenuOpen) {
                        event.preventDefault();
                        event.stopPropagation();
                        setFontMenuOpen(false);
                      } else if (event.key === 'ArrowDown' && trainedFonts.length > 0) {
                        event.preventDefault();
                        setFontMenuOpen(true);
                      }
                    }}
                  />
                  {trainedFonts.length > 0 ? (
                    <button
                      type="button"
                      className="mfbe-ocr-combobox-toggle"
                      disabled={busyAction !== null}
                      aria-label={t('ocrTraining.trainer.fontDropdownAria')}
                      data-testid="ocr-training-font-dropdown"
                      {...tip(t('tip.ocrTraining.fontDropdownToggle'))}
                      onClick={() => setFontMenuOpen((prev) => !prev)}
                    >
                      {'\u25BE'}
                    </button>
                  ) : null}
                  {fontMenuOpen && trainedFonts.length > 0 ? (
                    <div
                      className="mfbe-ocr-combobox-menu"
                      role="listbox"
                      aria-label={t('ocrTraining.trainer.fontDropdownAria')}
                      data-testid="ocr-training-font-menu"
                    >
                      {trainedFonts.map((font) => (
                        <button
                          key={font.id}
                          type="button"
                          role="option"
                          aria-selected={activeFont?.id === font.id}
                          className={`mfbe-ocr-combobox-option${activeFont?.id === font.id ? ' mfbe-ocr-combobox-option-active' : ''}`}
                          data-testid={`ocr-training-font-option-${font.id}`}
                          {...tip(t('tip.ocrTraining.fontSelect'))}
                          onMouseDown={(event) => {
                            event.preventDefault();
                            handleSelectExistingFont(font);
                          }}
                        >
                          <span>
                            {font.hasModel
                              ? `${font.name} (${font.baseLanguage}, #${font.iteration})`
                              : `${font.name} (${font.baseLanguage})`}
                          </span>
                        </button>
                      ))}
                    </div>
                  ) : null}
                </div>
              </div>

              {isDraftNewFont && fontNameInput.trim().length > 0 ? (
                <span
                  className="mfbe-ocr-training-draft-pill"
                  data-testid="ocr-training-draft-badge"
                >
                  {t('ocrTraining.trainer.newFontDraftBadge')}
                </span>
              ) : null}

              <div className="mfbe-ocr-training-field">
                <span>{t('ocrTraining.trainer.baseLangLabel')}</span>
                <div ref={langComboRef} className="mfbe-ocr-combobox">
                  <input
                    type="text"
                    role="combobox"
                    aria-expanded={langMenuOpen}
                    aria-autocomplete="list"
                    className="mfbe-ocr-combobox-input"
                    value={langMenuOpen ? langQuery : selectedLangOption.label}
                    placeholder={t('ocrTraining.trainer.langSearchPlaceholder')}
                    disabled={busyAction !== null}
                    data-testid="ocr-training-base-lang-input"
                    data-selected-code={workingBaseLanguage}
                    {...tip(t('tip.ocrTraining.langSearch'))}
                    onFocus={() => {
                      setLangMenuOpen(true);
                      setLangQuery('');
                      setLangHighlightIndex(0);
                    }}
                    onChange={(event) => {
                      setLangQuery(event.target.value);
                      setLangMenuOpen(true);
                      setLangHighlightIndex(0);
                    }}
                    onKeyDown={(event) => {
                      if (event.key === 'ArrowDown') {
                        event.preventDefault();
                        setLangMenuOpen(true);
                        setLangHighlightIndex((prev) =>
                          filteredLangOptions.length === 0
                            ? 0
                            : (prev + 1) % filteredLangOptions.length,
                        );
                      } else if (event.key === 'ArrowUp') {
                        event.preventDefault();
                        setLangMenuOpen(true);
                        setLangHighlightIndex((prev) =>
                          filteredLangOptions.length === 0
                            ? 0
                            : (prev - 1 + filteredLangOptions.length) % filteredLangOptions.length,
                        );
                      } else if (event.key === 'Enter' && langMenuOpen) {
                        event.preventDefault();
                        event.stopPropagation();
                        const chosen = filteredLangOptions[langHighlightIndex];
                        if (chosen) handleSelectBaseLanguage(chosen.code);
                      } else if (event.key === 'Escape' && langMenuOpen) {
                        event.preventDefault();
                        event.stopPropagation();
                        setLangMenuOpen(false);
                        setLangQuery('');
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="mfbe-ocr-combobox-toggle"
                    disabled={busyAction !== null}
                    aria-label={t('ocrTraining.trainer.langDropdownAria')}
                    data-testid="ocr-training-base-lang-toggle"
                    {...tip(t('tip.ocrTraining.newFontBaseLang'))}
                    onClick={() => {
                      setLangMenuOpen((prev) => {
                        if (!prev) {
                          setLangQuery('');
                          setLangHighlightIndex(0);
                        }
                        return !prev;
                      });
                    }}
                  >
                    {'\u25BE'}
                  </button>
                  {langMenuOpen ? (
                    <div
                      className="mfbe-ocr-combobox-menu"
                      role="listbox"
                      aria-label={t('ocrTraining.trainer.langDropdownAria')}
                      data-testid="ocr-training-base-lang-menu"
                    >
                      <OcrTrainingLanguageMenuList
                        options={filteredLangOptions}
                        selectedCode={workingBaseLanguage}
                        highlightIndex={langHighlightIndex}
                        onSelect={handleSelectBaseLanguage}
                      />
                    </div>
                  ) : null}
                </div>
              </div>

              {isDraftNewFont && trainedFonts.length > 0 ? (
                <label className="mfbe-ocr-training-field">
                  <span>{t('ocrTraining.trainer.forkLinesLabel')}</span>
                  <select
                    className="mfbe-ocr-tb-select"
                    value={forkFromFontId}
                    disabled={busyAction !== null}
                    data-testid="ocr-training-fork-select"
                    {...tip(t('tip.ocrTraining.forkLines'))}
                    onChange={(event) => setForkFromFontId(event.target.value)}
                  >
                    <option value="">{t('ocrTraining.trainer.forkNoneOption')}</option>
                    {trainedFonts.map((font) => (
                      <option key={font.id} value={font.id}>
                        {t('ocrTraining.trainer.forkOption', {
                          name: font.name,
                          count: font.samples.length,
                        })}
                      </option>
                    ))}
                  </select>
                </label>
              ) : null}

              {activeFont?.hasModel ? (
                <>
                  <button
                    type="button"
                    className="mfbe-button"
                    disabled={busyAction !== null || !ctx.rpc}
                    data-testid="ocr-training-export-btn"
                    {...tip(t('tip.ocrTraining.managerExport'))}
                    onClick={() => void handleExportActiveFont()}
                  >
                    {t('ocrTraining.manager.exportButton')}
                  </button>
                  <button
                    type="button"
                    className="mfbe-button"
                    disabled={busyAction !== null || !ctx.rpc}
                    data-testid="ocr-training-install-btn"
                    {...tip(t('tip.ocrTraining.managerInstall'))}
                    onClick={() => void handleInstallActiveFont()}
                  >
                    {t('ocrTraining.manager.installButton')}
                  </button>
                </>
              ) : null}
            </div>

            {/* Area-focused banner when opened from a specific text/notes area */}
            {isAreaFocusMode && initialSourcePage && initialTargetArea ? (
              <div className="mfbe-ocr-training-area-focus" data-testid="ocr-training-area-focus">
                <span className="mfbe-ocr-training-area-focus-title">
                  {t('ocrTraining.trainer.areaFocusTitle', {
                    page: pages.findIndex((p) => p.id === initialSourcePage.id) + 1,
                    order: initialTargetArea.order,
                  })}
                </span>
                <button
                  type="button"
                  className="mfbe-button"
                  disabled={busyAction !== null}
                  data-testid="ocr-training-toggle-more-sources"
                  {...tip(t('tip.ocrTraining.areaFocusToggleMore'))}
                  onClick={() => setShowExtraSources((prev) => !prev)}
                >
                  {showExtraSources
                    ? t('ocrTraining.trainer.areaFocusHideMore')
                    : t('ocrTraining.trainer.areaFocusToggleMore')}
                </button>
              </div>
            ) : null}

            {isAreaFocusMode &&
            !showExtraSources &&
            busyAction !== 'extract' &&
            samples.length > 0 &&
            samples.length < MIN_TRAINING_CONFIRMED_LINES ? (
              <p className="mfbe-ocr-muted-hint" data-testid="ocr-training-area-need-more">
                {t('ocrTraining.trainer.areaFocusOptionalMoreHint', {
                  recommended: MIN_TRAINING_CONFIRMED_LINES,
                })}
              </p>
            ) : null}

            {/* Source page & area extraction bar (always visible in full mode; expandable in area mode) */}
            {showExtraSources ? (
              <>
                <div className="mfbe-ocr-training-bar">
                  <span className="mfbe-ocr-tb-label">
                    {t('ocrTraining.trainer.sourceSectionLabel')}
                  </span>
                  <label className="mfbe-ocr-training-field">
                    <span>{t('ocrTraining.trainer.pageLabel')}</span>
                    <select
                      className="mfbe-ocr-tb-select"
                      value={selectedSourcePage?.id ?? ''}
                      disabled={pages.length === 0 || busyAction !== null}
                      data-testid="ocr-training-source-page"
                      {...tip(t('tip.ocrTraining.sourcePage'))}
                      onChange={(event) => setSourcePageId(event.target.value)}
                    >
                      {pages.map((p, idx) => (
                        <option key={p.id} value={p.id}>
                          {t('ocrEditor.pages.pageLabel', { num: idx + 1 })}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="mfbe-ocr-training-field">
                    <span>{t('ocrTraining.trainer.areaLabel')}</span>
                    <select
                      className="mfbe-ocr-tb-select"
                      value={effectiveSourceAreaId}
                      disabled={sourceTextAreas.length === 0 || busyAction !== null}
                      data-testid="ocr-training-source-area"
                      {...tip(t('tip.ocrTraining.sourceArea'))}
                      onChange={(event) => setSourceAreaId(event.target.value)}
                    >
                      <option value="__all__">{t('ocrTraining.trainer.allAreasOption')}</option>
                      {sourceTextAreas.map((area) => (
                        <option key={area.id} value={area.id}>
                          {t('ocrTraining.trainer.areaOption', {
                            order: area.order,
                            type: t(`ocrEditor.area.types.${area.type}`),
                          })}
                        </option>
                      ))}
                    </select>
                  </label>
                  <button
                    type="button"
                    className="mfbe-button"
                    disabled={sourceTextAreas.length === 0 || busyAction !== null || !ctx.rpc}
                    data-testid="ocr-training-extract-btn"
                    {...tip(t('tip.ocrTraining.extractLines'))}
                    onClick={() => void handleExtractLines()}
                  >
                    {busyAction === 'extract'
                      ? t('ocrTraining.trainer.extractingButton')
                      : t('ocrTraining.trainer.extractButton')}
                  </button>
                  <button
                    type="button"
                    className="mfbe-button"
                    disabled={!selectedSourcePage || busyAction !== null || !ctx.rpc}
                    data-testid="ocr-training-add-manual-btn"
                    {...tip(t('tip.ocrTraining.addManualCrop'))}
                    onClick={() => void handleAddManualCrop()}
                  >
                    {t('ocrTraining.trainer.addManualCropButton')}
                  </button>
                </div>

                {sourceTextAreas.length === 0 ? (
                  <p className="mfbe-ocr-muted-hint">{t('ocrTraining.trainer.noTextAreasHint')}</p>
                ) : null}
              </>
            ) : null}

            <>
              {/* Readiness & filter bar */}
              <div
                className={`mfbe-ocr-training-readiness${confirmedCount >= minRequiredLines ? ' mfbe-ocr-training-readiness-ready' : ''}`}
                data-testid="ocr-training-readiness"
              >
                <span>{readinessMessage}</span>
                <button
                  type="button"
                  className="mfbe-button"
                  disabled={busyAction !== null || !ctx.rpc}
                  data-testid="ocr-training-validate-btn"
                  {...tip(t('tip.ocrTraining.validateDataset'))}
                  onClick={() => void handleValidateClick()}
                >
                  {busyAction === 'validate'
                    ? t('ocrTraining.trainer.validatingButton')
                    : t('ocrTraining.trainer.validateButton')}
                </button>
              </div>

              {validationResult && validationResult.unsupportedChars.length > 0 ? (
                <div
                  className="mfbe-ocr-training-warning mfbe-ocr-training-warning-row"
                  role="alert"
                  data-testid="ocr-training-unsupported-warning"
                >
                  <span>
                    {t('ocrTraining.trainer.unsupportedCharsWarning', {
                      base: validationResult.baseLanguage || workingBaseLanguage,
                      chars: validationResult.unsupportedChars.join(' '),
                    })}
                  </span>
                  {bannerSuggestedLang ? (
                    <button
                      type="button"
                      className="mfbe-ocr-tb-btn mfbe-ocr-tb-btn-compact"
                      disabled={busyAction !== null}
                      data-testid="ocr-training-banner-switch-lang"
                      {...tip(t('tip.ocrTraining.switchBaseLang'))}
                      onClick={() =>
                        handleSelectBaseLanguage(bannerSuggestedLang, {
                          preserveEditedLines: true,
                          ...(unsupportedByLineId.size > 0
                            ? { preferConfirmedLineIds: new Set(unsupportedByLineId.keys()) }
                            : {}),
                        })
                      }
                    >
                      {t('ocrTraining.trainer.switchBaseLanguageButton', {
                        language: formatLangCodeLabel(bannerSuggestedLang),
                      })}
                    </button>
                  ) : null}
                </div>
              ) : null}

              <div className="mfbe-ocr-training-filter-bar">
                <div className="mfbe-ocr-segmented" role="tablist">
                  {(
                    [
                      ['all', t('ocrTraining.trainer.filterAll', { count: samples.length })],
                      ['pending', t('ocrTraining.trainer.filterPending', { count: pendingCount })],
                      [
                        'confirmed',
                        t('ocrTraining.trainer.filterConfirmed', { count: confirmedCount }),
                      ],
                      [
                        'excluded',
                        t('ocrTraining.trainer.filterExcluded', { count: excludedCount }),
                      ],
                    ] as const
                  ).map(([kind, label]) => (
                    <button
                      key={kind}
                      type="button"
                      role="tab"
                      aria-selected={filter === kind}
                      className={`mfbe-ocr-seg-btn${filter === kind ? ' mfbe-ocr-seg-btn-active' : ''}`}
                      data-testid={`ocr-training-filter-${kind}`}
                      {...tip(t('tip.ocrTraining.filterLines'))}
                      onClick={() => setFilter(kind)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  className="mfbe-ocr-tb-btn mfbe-ocr-tb-btn-compact"
                  disabled={busyAction !== null || pendingNonEmptyCount === 0}
                  data-testid="ocr-training-confirm-all-btn"
                  {...tip(t('tip.ocrTraining.confirmAllLines'))}
                  onClick={handleConfirmAllPending}
                >
                  {t('ocrTraining.trainer.confirmAllButton')}
                </button>
                <span className="mfbe-ocr-muted-hint">
                  {t('ocrTraining.trainer.lineHintEnter')}
                </span>
              </div>

              {/* Keyboard-first cropped training lines list */}
              <div className="mfbe-ocr-training-lines-list" data-testid="ocr-training-lines-list">
                {samples.length === 0 ? (
                  <p className="mfbe-ocr-muted-hint" data-testid="ocr-training-lines-empty">
                    {t('ocrTraining.trainer.emptyLinesHint')}
                  </p>
                ) : visibleSamples.length === 0 ? (
                  <p className="mfbe-ocr-muted-hint">{t('ocrTraining.trainer.emptyFilterHint')}</p>
                ) : (
                  visibleSamples.map((line, idx) => {
                    const cropOpen = openCropLineId === line.id && cropDraft !== null;
                    const lineBadChars = unsupportedByLineId.get(line.id) ?? null;
                    const lineSuggested = lineBadChars
                      ? suggestLanguageForUnsupportedChars(
                          lineBadChars,
                          validationResult?.baseLanguage || workingBaseLanguage,
                          installedPacks,
                          knownPacks,
                          enabledLanguages,
                        )
                      : null;
                    const statusLabel =
                      line.status === 'confirmed'
                        ? t('ocrTraining.trainer.lineStatusConfirmed')
                        : line.status === 'excluded'
                          ? t('ocrTraining.trainer.lineStatusExcluded')
                          : t('ocrTraining.trainer.lineStatusPending');
                    return (
                      <div
                        key={line.id}
                        className={[
                          'mfbe-ocr-training-line-card',
                          line.status === 'confirmed'
                            ? 'mfbe-ocr-training-line-card-confirmed'
                            : '',
                          line.status === 'excluded' ? 'mfbe-ocr-training-line-card-excluded' : '',
                        ]
                          .filter(Boolean)
                          .join(' ')}
                        data-testid={`ocr-training-line-${line.id}`}
                        data-status={line.status}
                      >
                        <div className="mfbe-ocr-training-line-header">
                          <div className="mfbe-ocr-training-line-meta">
                            <span className="mfbe-ocr-badge mfbe-ocr-badge-order">{idx + 1}</span>
                            <span className="mfbe-ocr-badge">{statusLabel}</span>
                            {line.manualCrop ? (
                              <span className="mfbe-ocr-badge">
                                {t('ocrTraining.trainer.lineManualBadge')}
                              </span>
                            ) : null}
                          </div>
                          <div className="mfbe-ocr-training-line-actions">
                            {(() => {
                              const samplePos = samples.findIndex(
                                (sample) => sample.id === line.id,
                              );
                              return (
                                <>
                                  <button
                                    type="button"
                                    className="mfbe-ocr-tb-btn mfbe-ocr-tb-btn-compact"
                                    disabled={busyAction !== null || samplePos <= 0}
                                    data-testid={`ocr-training-line-up-${line.id}`}
                                    {...tip(t('tip.ocrTraining.lineMoveUp'))}
                                    onClick={() => handleMoveLine(line.id, -1)}
                                  >
                                    {t('ocrTraining.trainer.lineMoveUpButton')}
                                  </button>
                                  <button
                                    type="button"
                                    className="mfbe-ocr-tb-btn mfbe-ocr-tb-btn-compact"
                                    disabled={
                                      busyAction !== null ||
                                      samplePos < 0 ||
                                      samplePos >= samples.length - 1
                                    }
                                    data-testid={`ocr-training-line-down-${line.id}`}
                                    {...tip(t('tip.ocrTraining.lineMoveDown'))}
                                    onClick={() => handleMoveLine(line.id, 1)}
                                  >
                                    {t('ocrTraining.trainer.lineMoveDownButton')}
                                  </button>
                                </>
                              );
                            })()}
                            <button
                              type="button"
                              className={`mfbe-ocr-tb-btn mfbe-ocr-tb-btn-compact${line.status === 'confirmed' ? ' mfbe-ocr-tb-btn-active' : ''}`}
                              disabled={line.text.trim().length === 0 || busyAction !== null}
                              data-testid={`ocr-training-line-confirm-${line.id}`}
                              {...tip(t('tip.ocrTraining.lineConfirm'))}
                              onClick={() => handleConfirmLineAndAdvance(line.id, false)}
                            >
                              {line.status === 'confirmed'
                                ? t('ocrTraining.trainer.lineConfirmedButton')
                                : t('ocrTraining.trainer.lineConfirmButton')}
                            </button>
                            <button
                              type="button"
                              className="mfbe-ocr-tb-btn mfbe-ocr-tb-btn-compact"
                              disabled={busyAction !== null}
                              data-testid={`ocr-training-line-exclude-${line.id}`}
                              {...tip(t('tip.ocrTraining.lineExclude'))}
                              onClick={() => handleToggleExclude(line.id)}
                            >
                              {line.status === 'excluded'
                                ? t('ocrTraining.trainer.lineIncludeButton')
                                : t('ocrTraining.trainer.lineExcludeButton')}
                            </button>
                            <button
                              type="button"
                              className={`mfbe-ocr-tb-btn mfbe-ocr-tb-btn-compact${cropOpen ? ' mfbe-ocr-tb-btn-active' : ''}`}
                              disabled={busyAction !== null}
                              data-testid={`ocr-training-line-crop-toggle-${line.id}`}
                              {...tip(t('tip.ocrTraining.lineCropToggle'))}
                              onClick={() => {
                                if (cropOpen) {
                                  setOpenCropLineId(null);
                                  setCropDraft(null);
                                } else {
                                  setOpenCropLineId(line.id);
                                  setCropDraft(rectToCropDraft(line.rect));
                                }
                              }}
                            >
                              {t('ocrTraining.trainer.lineCropButton')}
                            </button>
                            <button
                              type="button"
                              className="mfbe-ocr-tb-btn mfbe-ocr-tb-btn-compact mfbe-ocr-tb-btn-danger"
                              disabled={busyAction !== null}
                              data-testid={`ocr-training-line-remove-${line.id}`}
                              {...tip(t('tip.ocrTraining.lineRemove'))}
                              onClick={() => handleRemoveLine(line.id)}
                            >
                              {t('ocrTraining.trainer.lineRemoveButton')}
                            </button>
                          </div>
                        </div>

                        <div className="mfbe-ocr-training-line-img-wrap">
                          <img
                            className="mfbe-ocr-training-line-img"
                            src={ocrTrainingLineUrl(
                              sessionId,
                              workingFontId,
                              line.id,
                              cropRevByLine[line.id],
                            )}
                            alt={t('ocrTraining.trainer.lineImageAlt', { index: idx + 1 })}
                            draggable={false}
                            data-testid={`ocr-training-line-img-${line.id}`}
                          />
                        </div>

                        <input
                          ref={(el) => {
                            if (el) lineInputRefs.current.set(line.id, el);
                            else lineInputRefs.current.delete(line.id);
                          }}
                          type="text"
                          className="mfbe-ocr-training-line-input"
                          value={line.text}
                          disabled={busyAction !== null}
                          placeholder={t('ocrTraining.trainer.lineInputPlaceholder')}
                          data-testid={`ocr-training-line-input-${line.id}`}
                          {...tip(t('tip.ocrTraining.lineTextInput'))}
                          onChange={(event) => handleLineTextChange(line.id, event.target.value)}
                          onKeyDown={(event) => {
                            if (
                              event.key === 'Enter' &&
                              !event.shiftKey &&
                              !event.ctrlKey &&
                              !event.metaKey &&
                              !event.altKey
                            ) {
                              event.preventDefault();
                              event.stopPropagation();
                              handleConfirmLineAndAdvance(line.id, true);
                            }
                          }}
                        />

                        {line.rawOcrText && line.rawOcrText !== line.text ? (
                          <span className="mfbe-ocr-training-line-raw">
                            {t('ocrTraining.trainer.lineRawOcrRef', { text: line.rawOcrText })}
                          </span>
                        ) : null}

                        {lineBadChars ? (
                          <div
                            className="mfbe-ocr-training-line-warn"
                            role="status"
                            data-testid={`ocr-training-line-unsupported-${line.id}`}
                          >
                            <span>
                              {t('ocrTraining.trainer.lineUnsupportedCharsHint', {
                                base: validationResult?.baseLanguage || workingBaseLanguage,
                                chars: lineBadChars.join(' '),
                              })}
                            </span>
                            {lineSuggested ? (
                              <button
                                type="button"
                                className="mfbe-ocr-tb-btn mfbe-ocr-tb-btn-compact"
                                disabled={busyAction !== null}
                                data-testid={`ocr-training-line-switch-lang-${line.id}`}
                                {...tip(t('tip.ocrTraining.switchBaseLang'))}
                                onClick={() =>
                                  handleSelectBaseLanguage(lineSuggested, {
                                    preserveEditedLines: true,
                                    preferConfirmedLineIds: new Set([line.id]),
                                  })
                                }
                              >
                                {t('ocrTraining.trainer.switchBaseLanguageButton', {
                                  language: formatLangCodeLabel(lineSuggested),
                                })}
                              </button>
                            ) : null}
                          </div>
                        ) : null}

                        {cropOpen ? (
                          <div
                            className="mfbe-ocr-training-crop-editor"
                            data-testid={`ocr-training-line-crop-panel-${line.id}`}
                          >
                            <label className="mfbe-ocr-training-field">
                              <span>{t('ocrTraining.trainer.cropLeftLabel')}</span>
                              <input
                                type="number"
                                className="mfbe-ocr-pct-input"
                                min={0}
                                max={99}
                                step={0.5}
                                value={cropDraft.xPct}
                                data-testid={`ocr-training-crop-x-${line.id}`}
                                {...tip(t('tip.ocrTraining.cropCoord'))}
                                onChange={(event) => {
                                  const v = Number.parseFloat(event.target.value);
                                  if (Number.isFinite(v)) {
                                    setCropDraft((prev) => (prev ? { ...prev, xPct: v } : prev));
                                  }
                                }}
                              />
                            </label>
                            <label className="mfbe-ocr-training-field">
                              <span>{t('ocrTraining.trainer.cropTopLabel')}</span>
                              <input
                                type="number"
                                className="mfbe-ocr-pct-input"
                                min={0}
                                max={99}
                                step={0.5}
                                value={cropDraft.yPct}
                                data-testid={`ocr-training-crop-y-${line.id}`}
                                {...tip(t('tip.ocrTraining.cropCoord'))}
                                onChange={(event) => {
                                  const v = Number.parseFloat(event.target.value);
                                  if (Number.isFinite(v)) {
                                    setCropDraft((prev) => (prev ? { ...prev, yPct: v } : prev));
                                  }
                                }}
                              />
                            </label>
                            <label className="mfbe-ocr-training-field">
                              <span>{t('ocrTraining.trainer.cropWidthLabel')}</span>
                              <input
                                type="number"
                                className="mfbe-ocr-pct-input"
                                min={1}
                                max={100}
                                step={0.5}
                                value={cropDraft.wPct}
                                data-testid={`ocr-training-crop-w-${line.id}`}
                                {...tip(t('tip.ocrTraining.cropCoord'))}
                                onChange={(event) => {
                                  const v = Number.parseFloat(event.target.value);
                                  if (Number.isFinite(v)) {
                                    setCropDraft((prev) => (prev ? { ...prev, wPct: v } : prev));
                                  }
                                }}
                              />
                            </label>
                            <label className="mfbe-ocr-training-field">
                              <span>{t('ocrTraining.trainer.cropHeightLabel')}</span>
                              <input
                                type="number"
                                className="mfbe-ocr-pct-input"
                                min={1}
                                max={100}
                                step={0.5}
                                value={cropDraft.hPct}
                                data-testid={`ocr-training-crop-h-${line.id}`}
                                {...tip(t('tip.ocrTraining.cropCoord'))}
                                onChange={(event) => {
                                  const v = Number.parseFloat(event.target.value);
                                  if (Number.isFinite(v)) {
                                    setCropDraft((prev) => (prev ? { ...prev, hPct: v } : prev));
                                  }
                                }}
                              />
                            </label>
                            <button
                              type="button"
                              className="mfbe-button"
                              disabled={busyAction !== null || !ctx.rpc}
                              data-testid={`ocr-training-line-recrop-${line.id}`}
                              {...tip(t('tip.ocrTraining.recropLine'))}
                              onClick={() => void handleRecropLine(line)}
                            >
                              {t('ocrTraining.trainer.recropButton')}
                            </button>
                          </div>
                        ) : null}
                      </div>
                    );
                  })
                )}
              </div>

              {/* CPU-only training warning */}
              <div className="mfbe-ocr-training-warning" data-testid="ocr-training-cpu-warning">
                <div className="mfbe-ocr-training-warning-title">
                  {t('ocrTraining.trainer.cpuWarningTitle')}
                </div>
                <div>{t('ocrTraining.trainer.cpuWarningBody')}</div>
              </div>

              {/* Training configuration: Preset + Start From */}
              <div className="mfbe-ocr-training-config-grid">
                <label className="mfbe-ocr-training-field">
                  <span>{t('ocrTraining.trainer.presetLabel')}</span>
                  <select
                    className="mfbe-ocr-tb-select"
                    value={preset}
                    disabled={busyAction !== null}
                    data-testid="ocr-training-preset"
                    {...tip(t('tip.ocrTraining.presetSelect'))}
                    onChange={(event) => setPreset(event.target.value as OcrTrainingPreset)}
                  >
                    <option value="quick">
                      {t(
                        useSmallDatasetPresetLabels
                          ? 'ocrTraining.trainer.presetSmallQuick'
                          : 'ocrTraining.trainer.presetQuick',
                      )}
                    </option>
                    <option value="standard">
                      {t(
                        useSmallDatasetPresetLabels
                          ? 'ocrTraining.trainer.presetSmallStandard'
                          : 'ocrTraining.trainer.presetStandard',
                      )}
                    </option>
                    <option value="thorough">
                      {t(
                        useSmallDatasetPresetLabels
                          ? 'ocrTraining.trainer.presetSmallThorough'
                          : 'ocrTraining.trainer.presetThorough',
                      )}
                    </option>
                  </select>
                </label>

                <div
                  className="mfbe-ocr-training-radio-group"
                  role="radiogroup"
                  aria-label={t('ocrTraining.trainer.startFromLabel')}
                  data-testid="ocr-training-start-from"
                >
                  <label className="mfbe-ocr-training-radio-label">
                    <input
                      type="radio"
                      name="ocr-training-start-from"
                      value="base"
                      checked={effectiveStartFrom === 'base'}
                      disabled={busyAction !== null}
                      data-testid="ocr-training-start-base"
                      {...tip(t('tip.ocrTraining.startFromBase'))}
                      onChange={() => setStartFromChoice('base')}
                    />
                    <span>
                      {t('ocrTraining.trainer.startFromBase', { base: workingBaseLanguage })}
                    </span>
                  </label>
                  <label className="mfbe-ocr-training-radio-label">
                    <input
                      type="radio"
                      name="ocr-training-start-from"
                      value="previous"
                      checked={effectiveStartFrom === 'previous'}
                      disabled={
                        !activeFont?.hasModel || activeFont.iteration <= 0 || busyAction !== null
                      }
                      data-testid="ocr-training-start-previous"
                      {...tip(t('tip.ocrTraining.startFromPrevious'))}
                      onChange={() => setStartFromChoice('previous')}
                    />
                    <span>
                      {activeFont?.hasModel && activeFont.iteration > 0
                        ? t('ocrTraining.trainer.startFromPrevious', {
                            iteration: activeFont.iteration,
                          })
                        : t('ocrTraining.trainer.startFromPreviousUnavailable')}
                    </span>
                  </label>
                </div>
              </div>

              {/* Iteration History Table */}
              {activeFont && activeFont.history.length > 0 ? (
                <div>
                  <div className="mfbe-ocr-training-create-title">
                    {t('ocrTraining.trainer.historyTitle')}
                  </div>
                  <div className="mfbe-ocr-training-table-wrap">
                    <table
                      className="mfbe-ocr-training-table"
                      data-testid="ocr-training-history-table"
                    >
                      <thead>
                        <tr>
                          <th>{t('ocrTraining.trainer.historyColIteration')}</th>
                          <th>{t('ocrTraining.trainer.historyColStart')}</th>
                          <th>{t('ocrTraining.trainer.historyColPreset')}</th>
                          <th>{t('ocrTraining.trainer.historyColSteps')}</th>
                          <th>{t('ocrTraining.trainer.historyColLines')}</th>
                          <th>{t('ocrTraining.trainer.historyColCer')}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {activeFont.history.map((rec) => (
                          <tr key={rec.iteration}>
                            <td>{`#${rec.iteration}`}</td>
                            <td>
                              {t(
                                rec.startedFrom === 'previous'
                                  ? 'ocrTraining.trainer.historyStartPrevious'
                                  : 'ocrTraining.trainer.historyStartBase',
                              )}
                            </td>
                            <td>{t(presetLabelKey(rec.preset))}</td>
                            <td>{rec.stepsRun}</td>
                            <td>{`${rec.trainLines} / ${rec.evalLines}`}</td>
                            <td>{`${formatCerPercent(rec.baselineCer)} -> ${formatCerPercent(rec.trainedCer)}`}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              ) : null}
            </>
          </>
        )}
      </div>
    </Dialog>
  );
}
