/**
 * Interactive multi-iteration **Train Custom Book Font** dialog for Manual OCR Editor mode
 * (feature 027, US1 & US2; FR-001..FR-013).
 *
 * Lives exclusively inside the lazy `ocr-editor` chunk (`src/views/ocr/`). Supports:
 * - Single- or multi-language (1–4) `(Project font, Base language pack)` targets so bilingual areas
 *   such as Cyrillic + Roman numerals train separate fine-tuned models in one coordinated run
 * - Strict area-focus sample isolation: opening `Train Font…` on an area starts with only that
 *   area's extracted lines and language settings, never leaking lines from previously opened areas
 * - Keyboard-first cropped-line image + single-line editor (`Enter` confirms & advances)
 * - Live cross-script routing with one-click `+ Add <Language>` / `Switch to <Language>` actions,
 *   trainable-base validation (`OcrLanguagePackDialog`), and mixed-script single-line crop hints
 * - CPU-only warning, effort preset selector, Base vs Continue-from-previous toggle
 * - Responsive modal training progress (`Pass X of Y`, `Step X / Y (%)`, ETA, live CER, Stop &
 *   Keep Best, Cancel)
 * - Single- and multi-font Before-vs-After validation review with per-font apply checkboxes,
 *   combined area language assignment, per-base-language Project Default option, Keep & Apply
 *   (with Undo/Redo `restoreFontModel`), Discard, iteration history, Export & Install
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
  formatLanguageSpec,
  formatLanguageSpecDisplay,
  formatTrainingDuration,
  generateDefaultProjectFontName,
  generateManualLineId,
  generateProjectFontId,
  getDefaultProjectTrainedFonts,
  inferDefaultTrainingBaseLanguage,
  inferInitialTrainingBaseLanguages,
  isMultiLanguageSpec,
  isProjectFontInDefault,
  MAX_MULTI_LANGUAGE_TOKENS,
  mergeAdditiveTrainingLines,
  MIN_AREA_TRAINING_CONFIRMED_LINES,
  MIN_TRAINING_CONFIRMED_LINES,
  parseLanguageTokens,
  pickInitialProjectFontId,
  projectFontLanguageCode,
  RECOMMENDED_TRAINING_CONFIRMED_LINES,
  resolvePackCodeFromLanguage,
  resolveProjectDefaultLanguageSpec,
  routeSampleLineToTargets,
  suggestLanguageForUnsupportedChars,
  validateProjectFontName,
  type SampleLineRouteResult,
  type TrainingLineScript,
} from '@/features/ocr/workspace/ocrFontTrainingHelpers';
import { actions as storeActions, useAppState } from '@/model/store';
import { RpcError } from '@/rpc/client';
import {
  RpcErrorCode,
  type JobProgress,
  type NormalizedRect,
  type OcrFontStyleCalibration,
  type OcrInlineStyleSpan,
  type OcrLanguagePack,
  type OcrProjectTrainedFont,
  type OcrTrainFontResult,
  type OcrTrainingPreset,
  type OcrTrainingSampleLine,
  type OcrValidateTrainingResult,
} from '@/rpc/types';
import { normalizeInlineStyles, stylesEqual } from '@/features/ocr/workspace/ocrInlineStyles';

import {
  OcrVerificationRichEditor,
  type OcrVerificationRichEditorHandle,
} from './OcrVerificationRichEditor';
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
  applyTrainedFontBatch?: (params: {
    items: readonly {
      fontId: string;
      candidateId: string;
      trainedSamples?: readonly OcrTrainingSampleLine[];
    }[];
    setAsDefault?: boolean;
    areaLanguageUpdate?: { pageId: string; areaId: string; language: string };
  }) => Promise<{ appliedFontIds: string[]; error?: unknown }>;
  setAreaLanguage?: (pageId: string, areaId: string, language: string) => void;
  exportFont: (font: OcrProjectTrainedFont) => Promise<{ path: string; sizeBytes: number } | null>;
  installFont: (
    font: OcrProjectTrainedFont,
  ) => Promise<{ code: string; installedPath: string } | null>;
}

export interface OcrFontTrainingRunOutcome {
  decision: 'kept' | 'discarded' | 'cancelled' | 'failed';
  fontId?: string;
  fontName?: string;
  iteration?: number;
  beforeCer?: number;
  afterCer?: number;
  stepsRun?: number;
  sampleComparisons?: {
    lineId: string;
    rawBefore: string;
    after: string;
    groundTruth: string;
  }[];
  error?: string;
}

export interface OcrFontTrainingDialogProps {
  ctx: CommandContext;
  workspace: OcrFontTrainingWorkspaceActions;
  initialFontId?: string;
  initialPageId?: string;
  initialAreaId?: string;
  /** `'area'` focuses strictly on one area (auto-extracts on open); `'full'` shows book source pickers. */
  mode?: 'full' | 'area';
  /** Optional auto-start settings when launched via an approved AI Font Training proposal. */
  autoStartRun?: {
    preset?: OcrTrainingPreset;
    startFrom?: 'base' | 'previous';
    baseLanguage?: string;
    allowSmallDataset?: boolean;
  };
  /** Reports the user's final review outcome (kept/discarded/cancelled/failed) back to an AI caller. */
  onRunOutcome?: (outcome: OcrFontTrainingRunOutcome) => void;
  onClose: () => void;
}

type TrainerViewMode = 'setup' | 'running' | 'review';
type LineFilter = 'all' | 'pending' | 'confirmed' | 'excluded';

interface TrainingTargetRow {
  rowKey: string;
  draftFontId: string;
  fontNameInput: string;
  fontNameTouched: boolean;
  baseLangChoice: string;
  startFromChoice: 'base' | 'previous';
  /** ID of the existing project font whose saved samples were seeded for this row (if any). */
  seededFontId: string | null;
}

interface ResolvedTrainingTarget {
  row: TrainingTargetRow;
  existingFont: OcrProjectTrainedFont | null;
  isDraft: boolean;
  workingFontId: string;
  workingBaseLanguage: string;
  effectiveStartFrom: 'base' | 'previous';
}

interface TrainedCandidateReviewItem {
  fontId: string;
  fontName: string;
  baseLanguage: string;
  result: OcrTrainFontResult;
  degraded: boolean;
  include: boolean;
  trainedSamples: OcrTrainingSampleLine[];
}

interface TrainingPassBanner {
  passIndex: number;
  totalPasses: number;
  fontName: string;
  baseLanguage: string;
}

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

const BULLET_GLYPHS = new Set(['•', '●', '◦', '▪', '■']);

function extractBulletGlyphs(chars: readonly string[]): string[] {
  const found: string[] = [];
  for (const ch of chars) {
    if (BULLET_GLYPHS.has(ch) && !found.includes(ch)) {
      found.push(ch);
    }
  }
  return found;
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

function scriptNameKey(script: TrainingLineScript): string {
  switch (script) {
    case 'latin':
      return 'ocrTraining.trainer.scriptLatin';
    case 'cyrillic':
      return 'ocrTraining.trainer.scriptCyrillic';
    case 'greek':
      return 'ocrTraining.trainer.scriptGreek';
    case 'hebrew':
      return 'ocrTraining.trainer.scriptHebrew';
    case 'arabic':
      return 'ocrTraining.trainer.scriptArabic';
  }
}

/** Appends samples from another font into a shared multi-target list without dropping overlapping crops. */
function appendSamplesById(
  existing: readonly OcrTrainingSampleLine[],
  incoming: readonly OcrTrainingSampleLine[],
): OcrTrainingSampleLine[] {
  if (incoming.length === 0) return [...existing];
  const seen = new Set(existing.map((line) => line.id));
  const out = [...existing];
  for (const line of incoming) {
    if (!seen.has(line.id)) {
      seen.add(line.id);
      out.push(line);
    }
  }
  return out;
}

/**
 * Resolves the storage `fontId` from a sample's `imageEntry` (`fonts/<fontId>/lines/<lineId>.png`)
 * so thumbnails continue loading when samples are shared across multiple target fonts or after
 * switching the target font combobox.
 */
function resolveLineImageFontId(line: OcrTrainingSampleLine, fallbackFontId: string): string {
  const match = /^fonts\/([^/]+)\/lines\/[^/]+\.png$/i.exec(line.imageEntry || '');
  return match?.[1] || fallbackFontId;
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
  optionTestIdPrefix,
  onSelect,
}: {
  options: readonly SearchableLangOption[];
  selectedCode: string;
  highlightIndex: number;
  optionTestIdPrefix: string;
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
                data-testid={`${optionTestIdPrefix}${opt.code}`}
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
  autoStartRun,
  onRunOutcome,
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

  // When launched from an approved AI proposal (`autoStartRun`), lines are already curated on
  // `font.samples`, so do not replace them with an empty `areaSessionSamples` auto-extraction.
  const isAreaFocusMode =
    !autoStartRun && mode === 'area' && initialSourcePage !== null && initialTargetArea !== null;
  const allowSmallDataset =
    isAreaFocusMode ||
    Boolean(autoStartRun?.allowSmallDataset) ||
    (Boolean(autoStartRun) && mode === 'area');
  const minRequiredLines = allowSmallDataset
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

  const buildAutoFontName = useCallback(
    (langCode: string, extraReservedNames?: readonly string[]) => {
      const pack = installedPacks.find((p) => p.code === langCode);
      const known = knownPacks.find((p) => p.code === langCode);
      const displayName = ocrLanguageDisplayName(
        t,
        i18n,
        langCode,
        pack?.fb2Lang ?? known?.fb2Lang,
      );
      return generateDefaultProjectFontName(
        displayName,
        trainedFonts,
        (language, index) => t('ocrTraining.trainer.defaultFontNamePattern', { language, index }),
        extraReservedNames,
      );
    },
    [i18n, installedPacks, knownPacks, t, trainedFonts],
  );

  const rowCounterRef = useRef(1);
  const nextRowKey = () => {
    rowCounterRef.current += 1;
    return `tgt_${rowCounterRef.current}`;
  };

  const makeDraftFontIdExcluding = useCallback(
    (usedIds: readonly string[]): string => {
      const stubFonts: OcrProjectTrainedFont[] = [
        ...trainedFonts,
        ...usedIds.map(
          (id) =>
            ({
              id,
              name: '',
              baseLanguage: '',
              modelEntry: '',
              hasModel: false,
              iteration: 0,
              baselineCer: -1,
              trainedCer: -1,
              samples: [],
              history: [],
            }) satisfies OcrProjectTrainedFont,
        ),
      ];
      return generateProjectFontId(stubFonts);
    },
    [trainedFonts],
  );

  // Initialize 1..4 `(Project font, Base language pack)` targets from the area's full language
  // spec (e.g. `rus+eng` -> two rows) or explicit `initialFontId` / project default.
  const [trainingTargets, setTrainingTargets] = useState<TrainingTargetRow[]>(() => {
    const initialSpecs = inferInitialTrainingBaseLanguages({
      targetArea: initialTargetArea,
      activePage: initialSourcePage,
      project,
      enabledLanguages,
      installedPacks,
      knownPacks,
    });
    const fallbackPrimaryFontId = pickInitialProjectFontId({
      initialFontId,
      targetArea: initialTargetArea,
      project,
    });

    // When opened explicitly for a single font from Project Trained Fonts Manager (`!isAreaFocusMode`),
    // focus strictly on that font rather than dragging in unrelated multi-language area tokens.
    let orderedSpecs = [...initialSpecs];
    if (initialFontId) {
      const explicitFont = trainedFonts.find((f) => f.id === initialFontId);
      if (explicitFont) {
        if (!isAreaFocusMode) {
          orderedSpecs = [
            {
              baseLanguage: explicitFont.baseLanguage,
              preferredFontId: explicitFont.id,
            },
          ];
        } else {
          const existingIdx = orderedSpecs.findIndex(
            (s) => s.baseLanguage.toLowerCase() === explicitFont.baseLanguage.toLowerCase(),
          );
          if (existingIdx >= 0) {
            orderedSpecs[existingIdx] = {
              baseLanguage: explicitFont.baseLanguage,
              preferredFontId: explicitFont.id,
            };
            if (existingIdx > 0) {
              const [item] = orderedSpecs.splice(existingIdx, 1);
              orderedSpecs.unshift(item!);
            }
          } else {
            orderedSpecs.unshift({
              baseLanguage: explicitFont.baseLanguage,
              preferredFontId: explicitFont.id,
            });
          }
        }
      }
    }

    const usedFontIds = new Set<string>();
    const usedDraftIds: string[] = [];
    const usedNames: string[] = [];
    const rows: TrainingTargetRow[] = [];

    orderedSpecs.slice(0, MAX_MULTI_LANGUAGE_TOKENS).forEach((spec, idx) => {
      let matched: OcrProjectTrainedFont | null = null;
      if (spec.preferredFontId && !usedFontIds.has(spec.preferredFontId)) {
        matched = trainedFonts.find((f) => f.id === spec.preferredFontId) ?? null;
      }
      if (!matched && idx === 0 && !isAreaFocusMode && fallbackPrimaryFontId) {
        const cand = trainedFonts.find((f) => f.id === fallbackPrimaryFontId) ?? null;
        if (
          cand &&
          !usedFontIds.has(cand.id) &&
          (orderedSpecs.length === 1 ||
            cand.baseLanguage.toLowerCase() === spec.baseLanguage.toLowerCase())
        ) {
          matched = cand;
        }
      }
      if (!matched) {
        const byBase = findProjectFontForBaseLanguage(project, spec.baseLanguage);
        if (byBase && !usedFontIds.has(byBase.id)) {
          matched = byBase;
        }
      }
      const draftId = makeDraftFontIdExcluding(usedDraftIds);
      usedDraftIds.push(draftId);
      if (matched) {
        usedFontIds.add(matched.id);
        usedNames.push(matched.name);
        rows.push({
          rowKey: `tgt_init_${idx}`,
          draftFontId: draftId,
          fontNameInput: matched.name,
          fontNameTouched: false,
          baseLangChoice:
            idx === 0 && autoStartRun?.baseLanguage
              ? autoStartRun.baseLanguage
              : matched.baseLanguage,
          startFromChoice:
            idx === 0 && autoStartRun?.startFrom
              ? autoStartRun.startFrom === 'previous' && matched.hasModel && matched.iteration > 0
                ? 'previous'
                : 'base'
              : matched.hasModel && matched.iteration > 0
                ? 'previous'
                : 'base',
          seededFontId: matched.id,
        });
      } else {
        const autoName = buildAutoFontName(spec.baseLanguage, usedNames);
        usedNames.push(autoName);
        rows.push({
          rowKey: `tgt_init_${idx}`,
          draftFontId: draftId,
          fontNameInput: autoName,
          fontNameTouched: false,
          baseLangChoice: spec.baseLanguage,
          startFromChoice: 'base',
          seededFontId: null,
        });
      }
    });

    if (rows.length === 0) {
      const draftId = makeDraftFontIdExcluding([]);
      rows.push({
        rowKey: 'tgt_init_0',
        draftFontId: draftId,
        fontNameInput: buildAutoFontName(defaultBaseLanguage),
        fontNameTouched: false,
        baseLangChoice: defaultBaseLanguage,
        startFromChoice: 'base',
        seededFontId: null,
      });
    }
    return rows;
  });

  // Resolve each row against live `project.trainedFonts` (case-insensitive name match -> existing).
  const resolvedTargets = useMemo<ResolvedTrainingTarget[]>(
    () =>
      trainingTargets.map((row) => {
        const lowered = row.fontNameInput.trim().toLocaleLowerCase();
        const existingFont = lowered
          ? (trainedFonts.find((f) => f.name.trim().toLocaleLowerCase() === lowered) ?? null)
          : null;
        const workingBaseLanguage = existingFont
          ? existingFont.baseLanguage
          : row.baseLangChoice || defaultBaseLanguage;
        return {
          row,
          existingFont,
          isDraft: existingFont === null,
          workingFontId: existingFont ? existingFont.id : row.draftFontId,
          workingBaseLanguage,
          effectiveStartFrom:
            existingFont?.hasModel && existingFont.iteration > 0 ? row.startFromChoice : 'base',
        };
      }),
    [defaultBaseLanguage, trainedFonts, trainingTargets],
  );

  const primaryTarget = resolvedTargets[0]!;
  const activeExistingFont = primaryTarget.existingFont;
  const activeFont = activeExistingFont;
  const isDraftNewFont = primaryTarget.isDraft;
  const workingFontId = primaryTarget.workingFontId;
  const workingBaseLanguage = primaryTarget.workingBaseLanguage;
  const effectiveStartFrom = primaryTarget.effectiveStartFrom;
  const isMultiTarget = resolvedTargets.length > 1;

  // Area-focus sessions isolate samples in local dialog state (never leaking lines from earlier
  // areas on the same font and never mutating `project.trainedFonts` until Keep & Apply).
  const [areaSessionSamples, setAreaSessionSamples] = useState<OcrTrainingSampleLine[]>([]);
  const [draftSamples, setDraftSamples] = useState<OcrTrainingSampleLine[]>([]);
  const [sharedMultiSamples, setSharedMultiSamples] = useState<OcrTrainingSampleLine[] | null>(
    () => {
      if (isAreaFocusMode || trainingTargets.length <= 1) return null;
      let seeded: OcrTrainingSampleLine[] = [];
      for (const row of trainingTargets) {
        const lowered = row.fontNameInput.trim().toLocaleLowerCase();
        const existing = lowered
          ? trainedFonts.find((f) => f.name.trim().toLocaleLowerCase() === lowered)
          : null;
        if (existing && existing.samples.length > 0) {
          seeded = appendSamplesById(seeded, existing.samples);
        }
      }
      return seeded;
    },
  );
  const [forkFromFontId, setForkFromFontId] = useState<string>('');
  const [extractStorageFontId, setExtractStorageFontId] = useState<string>(workingFontId);

  // Combobox popup state shared cleanly across all target rows (`-1` = no option arrow-selected).
  const [openMenu, setOpenMenu] = useState<{ rowKey: string; kind: 'font' | 'lang' } | null>(null);
  const [fontHighlightIndex, setFontHighlightIndex] = useState(-1);
  const [langQuery, setLangQuery] = useState('');
  const [langHighlightIndex, setLangHighlightIndex] = useState(0);
  const comboRefs = useRef(new Map<string, HTMLDivElement>());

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

  const effectiveSourceAreaId =
    sourceAreaId === '__all__' || sourceTextAreas.some((a) => a.id === sourceAreaId)
      ? sourceAreaId
      : '__all__';

  const [filter, setFilter] = useState<LineFilter>('all');
  const [preset, setPreset] = useState<OcrTrainingPreset>(
    () => autoStartRun?.preset ?? (isAreaFocusMode ? 'quick' : 'standard'),
  );
  const [viewMode, setViewMode] = useState<TrainerViewMode>('setup');
  const [busyAction, setBusyAction] = useState<
    'create' | 'extract' | 'crop' | 'validate' | 'apply' | 'export' | 'install' | null
  >(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [validationResult, setValidationResult] = useState<OcrValidateTrainingResult | null>(null);
  const [unsupportedBaseByLineId, setUnsupportedBaseByLineId] = useState<Map<string, string>>(
    () => new Map(),
  );
  const [cropRevByLine, setCropRevByLine] = useState<Record<string, number>>({});
  const [openCropLineId, setOpenCropLineId] = useState<string | null>(null);
  const [cropDraft, setCropDraft] = useState<CropDraft | null>(null);

  // Running job state
  const [activeJobId, setActiveJobId] = useState<string | null>(null);
  const activeJobIdRef = useRef<string | null>(null);
  const cancelPendingRef = useRef(false);
  const mountedRef = useRef(true);
  const autoExtractedAreaRef = useRef(false);
  const autoStartedRunRef = useRef(false);
  const outcomeReportedRef = useRef(false);
  const lastRunErrorRef = useRef<string | null>(null);
  const onRunOutcomeRef = useRef(onRunOutcome);
  useEffect(() => {
    onRunOutcomeRef.current = onRunOutcome;
  }, [onRunOutcome]);

  const reportRunOutcome = useCallback((outcome: OcrFontTrainingRunOutcome) => {
    if (outcomeReportedRef.current) return;
    outcomeReportedRef.current = true;
    onRunOutcomeRef.current?.(outcome);
  }, []);

  useEffect(() => {
    return () => {
      if (!outcomeReportedRef.current) {
        outcomeReportedRef.current = true;
        const err = lastRunErrorRef.current;
        onRunOutcomeRef.current?.(
          err ? { decision: 'failed', error: err } : { decision: 'cancelled' },
        );
      }
    };
  }, []);
  const [stoppingBest, setStoppingBest] = useState(false);
  const [cancellingRun, setCancellingRun] = useState(false);
  const [activePassBanner, setActivePassBanner] = useState<TrainingPassBanner | null>(null);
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

  // Review state (supports 1 or multiple trained fonts in one run; `appliedReviewItems` tracks
  // items already applied before a partial batch failure so retrying keeps them in the area spec).
  const [reviewCandidates, setReviewCandidates] = useState<TrainedCandidateReviewItem[]>([]);
  const [appliedReviewItems, setAppliedReviewItems] = useState<TrainedCandidateReviewItem[]>([]);
  const [setAsDefaultOnApply, setSetAsDefaultOnApply] = useState(false);
  const [combineWithAreaOnApply, setCombineWithAreaOnApply] = useState(false);

  const lineInputRefs = useRef(new Map<string, OcrVerificationRichEditorHandle>());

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

  // Close open combobox popup when clicking outside it.
  useEffect(() => {
    if (!openMenu) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      const key = `${openMenu.rowKey}:${openMenu.kind}`;
      const el = comboRefs.current.get(key);
      if (el && target && !el.contains(target)) {
        setOpenMenu(null);
        setLangQuery('');
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    return () => document.removeEventListener('mousedown', onPointerDown);
  }, [openMenu]);

  // Unified sample list:
  // - Area-focus mode: strictly `areaSessionSamples` (isolated to this area session).
  // - Multi-target full mode: `sharedMultiSamples` so all lines stay visible and routed by script.
  // - Single-target full mode: existing font's `samples` or `draftSamples`.
  const samples = useMemo(() => {
    if (isAreaFocusMode) return areaSessionSamples;
    if (sharedMultiSamples !== null) return sharedMultiSamples;
    return activeExistingFont ? activeExistingFont.samples : draftSamples;
  }, [activeExistingFont, areaSessionSamples, draftSamples, isAreaFocusMode, sharedMultiSamples]);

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

  const activeTargetBaseLanguages = useMemo(
    () => resolvedTargets.map((tgt) => tgt.workingBaseLanguage),
    [resolvedTargets],
  );

  // Live script routing for every non-excluded non-empty sample line.
  const lineRoutingById = useMemo(() => {
    const map = new Map<string, SampleLineRouteResult>();
    for (const line of samples) {
      if (line.status === 'excluded' || line.text.trim().length === 0) continue;
      map.set(
        line.id,
        routeSampleLineToTargets(
          line.text,
          activeTargetBaseLanguages,
          installedPacks,
          knownPacks,
          enabledLanguages,
        ),
      );
    }
    return map;
  }, [activeTargetBaseLanguages, enabledLanguages, installedPacks, knownPacks, samples]);

  // Live unmatched-script summary across confirmed lines (shows warning immediately on edit!).
  const liveUnmatchedSummary = useMemo(() => {
    const chars: string[] = [];
    const seenChars = new Set<string>();
    const lineIds: string[] = [];
    const suggestedCounts = new Map<string, number>();
    for (const line of samples) {
      if (line.status !== 'confirmed' || line.text.trim().length === 0) continue;
      const route = lineRoutingById.get(line.id);
      if (!route || route.kind !== 'unmatchedScript') continue;
      lineIds.push(line.id);
      for (const ch of route.offendingChars) {
        if (!seenChars.has(ch)) {
          seenChars.add(ch);
          chars.push(ch);
        }
      }
      if (route.suggestedCode) {
        suggestedCounts.set(
          route.suggestedCode,
          (suggestedCounts.get(route.suggestedCode) ?? 0) + 1,
        );
      }
    }
    if (lineIds.length === 0) return null;
    let topSuggested: string | null = null;
    let topCount = 0;
    for (const [code, count] of suggestedCounts) {
      if (count > topCount) {
        topSuggested = code;
        topCount = count;
      }
    }
    return { chars, lineIds, suggestedCode: topSuggested };
  }, [lineRoutingById, samples]);

  const unsupportedByLineId = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const entry of validationResult?.unsupportedLines ?? []) {
      if (entry.id && entry.chars.length > 0) {
        map.set(entry.id, entry.chars);
      }
    }
    return map;
  }, [validationResult?.unsupportedLines]);

  const serverUnsupportedChars = useMemo(
    () => validationResult?.unsupportedChars ?? [],
    [validationResult?.unsupportedChars],
  );
  const bannerUnsupportedChars =
    serverUnsupportedChars.length > 0
      ? serverUnsupportedChars
      : (liveUnmatchedSummary?.chars ?? []);

  const bannerSuggestedLang = useMemo(() => {
    if (serverUnsupportedChars.length > 0) {
      return suggestLanguageForUnsupportedChars(
        serverUnsupportedChars,
        validationResult?.baseLanguage || workingBaseLanguage,
        installedPacks,
        knownPacks,
        enabledLanguages,
      );
    }
    return liveUnmatchedSummary?.suggestedCode ?? null;
  }, [
    enabledLanguages,
    installedPacks,
    knownPacks,
    liveUnmatchedSummary?.suggestedCode,
    serverUnsupportedChars,
    validationResult?.baseLanguage,
    workingBaseLanguage,
  ]);

  const canAddSuggestedLang = Boolean(
    bannerSuggestedLang &&
    resolvedTargets.length < MAX_MULTI_LANGUAGE_TOKENS &&
    !activeTargetBaseLanguages.some((b) => b.toLowerCase() === bannerSuggestedLang.toLowerCase()),
  );

  const formatLangCodeLabel = useCallback(
    (code: string) => {
      const pack = installedPacks.find((p) => p.code === code);
      const known = knownPacks.find((p) => p.code === code);
      return formatOcrLanguageLabel(t, i18n, code, pack?.fb2Lang ?? known?.fb2Lang);
    },
    [i18n, installedPacks, knownPacks, t],
  );

  const selectedReviewCandidates = useMemo(
    () => reviewCandidates.filter((item) => item.include),
    [reviewCandidates],
  );

  const singleReviewItem = reviewCandidates.length === 1 ? (reviewCandidates[0] ?? null) : null;

  const hasExplicitProjectDefault = parseLanguageTokens(project?.defaultLanguage).length > 0;

  const reviewDefaultDisplayName = useMemo(() => {
    const items = selectedReviewCandidates.length > 0 ? selectedReviewCandidates : reviewCandidates;
    if (items.length === 0) return activeFont?.name ?? '';
    if (!project) return items.map((i) => i.fontName).join(' + ');
    if (hasExplicitProjectDefault && project.defaultLanguage) {
      let spec = project.defaultLanguage;
      for (const item of items) {
        spec = combineLanguageTokens(spec, projectFontLanguageCode(item.fontId), project);
      }
      return formatLanguageSpecDisplay(project, spec).label;
    }
    return items.map((i) => i.fontName).join(' + ');
  }, [
    activeFont?.name,
    hasExplicitProjectDefault,
    project,
    reviewCandidates,
    selectedReviewCandidates,
  ]);

  // Computes the combined target area language spec when applying 1 or more trained fonts in
  // area-focus mode (e.g. `rus` + `English Font 1` -> `rus+project:pf_en1`, or
  // `Russian Font 1 + English Font 1` -> `project:pf_ru1+project:pf_en1`, or `rus` -> `project:pf_ru1`).
  const computeAreaApplySpec = useCallback(
    (items: readonly TrainedCandidateReviewItem[], proj: typeof project): string | null => {
      if (
        items.length === 0 ||
        !isAreaFocusMode ||
        !initialSourcePage ||
        !initialTargetArea ||
        !workspace.setAreaLanguage
      ) {
        return null;
      }
      const latestPage =
        proj?.pages.find((p) => p.id === initialSourcePage.id) ?? initialSourcePage;
      const latestArea =
        latestPage.areas.find((a) => a.id === initialTargetArea.id) ?? initialTargetArea;
      let existingSpec =
        latestArea.language && latestArea.language !== 'auto'
          ? latestArea.language
          : formatLanguageSpec(parseLanguageTokens(proj?.defaultLanguage), '');
      if (!existingSpec && latestArea.recognition?.detectedLang) {
        const detectedPack = resolvePackCodeFromLanguage(
          latestArea.recognition.detectedLang,
          installedPacks,
          knownPacks,
        );
        if (detectedPack) {
          // If an Auto area was detected as a language that has an active per-base default font
          // (e.g. Russian), preserve that same-base default font without dragging in defaults from
          // unrelated languages (e.g. Russian default must never contaminate a pure English area).
          const matchingBaseDefault = getDefaultProjectTrainedFonts(proj).find(
            (f) => f.baseLanguage.toLowerCase() === detectedPack.toLowerCase(),
          );
          existingSpec = matchingBaseDefault
            ? projectFontLanguageCode(matchingBaseDefault.id)
            : detectedPack;
        }
      }
      if (!existingSpec) {
        existingSpec = formatLanguageSpec(activeTargetBaseLanguages, '');
      }
      let nextSpec = existingSpec;
      for (const item of items) {
        nextSpec = nextSpec
          ? combineLanguageTokens(nextSpec, projectFontLanguageCode(item.fontId), proj)
          : projectFontLanguageCode(item.fontId);
      }
      if (!nextSpec) return null;
      // Avoid offering a redundant checkbox when the area already uses this exact spec (e.g. Iter 2).
      if (
        latestArea.language &&
        latestArea.language !== 'auto' &&
        nextSpec === latestArea.language
      ) {
        return null;
      }
      return nextSpec;
    },
    [
      activeTargetBaseLanguages,
      initialSourcePage,
      initialTargetArea,
      installedPacks,
      isAreaFocusMode,
      knownPacks,
      workspace.setAreaLanguage,
    ],
  );

  const reviewAreaApplySpec = useMemo(
    () => computeAreaApplySpec([...appliedReviewItems, ...selectedReviewCandidates], project),
    [appliedReviewItems, computeAreaApplySpec, project, selectedReviewCandidates],
  );

  const filteredLangOptions = useMemo(() => {
    const q = langQuery.trim().toLocaleLowerCase();
    if (!q) return searchableLangOptions;
    return searchableLangOptions.filter((opt) => opt.searchText.includes(q));
  }, [langQuery, searchableLangOptions]);

  const focusLineInput = useCallback((lineId: string) => {
    const focusNow = (): boolean => {
      const handle = lineInputRefs.current.get(lineId);
      if (handle) {
        handle.focus();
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
      if (isAreaFocusMode) {
        setAreaSessionSamples((prev) => updater(prev));
      } else if (sharedMultiSamples !== null) {
        setSharedMultiSamples((prev) => updater(prev ?? []));
      } else if (activeExistingFont) {
        workspace.updateFontSamples(activeExistingFont.id, updater, opts);
      } else {
        setDraftSamples((prev) => updater(prev));
      }
    },
    [activeExistingFont, isAreaFocusMode, sharedMultiSamples, workspace],
  );

  const clearValidationAndErrors = useCallback(() => {
    setValidationResult(null);
    setUnsupportedBaseByLineId(new Map());
    setErrorText(null);
  }, []);

  const updateTargetRow = useCallback(
    (rowKey: string, updater: (row: TrainingTargetRow) => TrainingTargetRow) => {
      setTrainingTargets((prev) => prev.map((row) => (row.rowKey === rowKey ? updater(row) : row)));
    },
    [],
  );

  // Reconciles `sharedMultiSamples` when a row transitions from `prevSeededId` to `nextFont` in
  // full multi-target mode: no-ops when unchanged (so removed lines are never resurrected), prunes
  // samples exclusively owned by the replaced font, and appends the newly chosen font's samples.
  const reconcileRowFontTransition = (
    rowKey: string,
    prevSeededId: string | null,
    nextFont: OcrProjectTrainedFont | null,
  ) => {
    const nextId = nextFont?.id ?? null;
    if (isAreaFocusMode || sharedMultiSamples === null || nextId === prevSeededId) return;
    const otherOwnedIds = new Set<string>();
    for (const r of resolvedTargets) {
      if (r.row.rowKey === rowKey) continue;
      for (const fid of [r.existingFont?.id, r.row.seededFontId]) {
        if (!fid) continue;
        const otherFont = trainedFonts.find((f) => f.id === fid);
        for (const line of otherFont?.samples ?? []) {
          otherOwnedIds.add(line.id);
        }
      }
    }
    const nextOwnIds = new Set((nextFont?.samples ?? []).map((line) => line.id));
    const prevFont = prevSeededId
      ? (trainedFonts.find((f) => f.id === prevSeededId) ?? null)
      : null;
    const pruneIds = new Set(
      (prevFont?.samples ?? [])
        .map((line) => line.id)
        .filter((id) => !otherOwnedIds.has(id) && !nextOwnIds.has(id)),
    );
    setSharedMultiSamples((prev) => {
      const pruned =
        pruneIds.size > 0 ? (prev ?? []).filter((line) => !pruneIds.has(line.id)) : (prev ?? []);
      return nextFont && nextFont.samples.length > 0
        ? appendSamplesById(pruned, nextFont.samples)
        : pruned;
    });
  };

  const handleSelectExistingFont = (rowKey: string, font: OcrProjectTrainedFont) => {
    const currentRow = trainingTargets.find((r) => r.rowKey === rowKey);
    reconcileRowFontTransition(rowKey, currentRow?.seededFontId ?? null, font);
    updateTargetRow(rowKey, (row) => ({
      ...row,
      fontNameTouched: false,
      fontNameInput: font.name,
      baseLangChoice: font.baseLanguage,
      startFromChoice: font.hasModel && font.iteration > 0 ? 'previous' : 'base',
      seededFontId: font.id,
    }));
    setOpenMenu(null);
    setFontHighlightIndex(-1);
    clearValidationAndErrors();
    setOpenCropLineId(null);
    setCropDraft(null);
  };

  const buildTargetRowForLanguage = useCallback(
    (code: string, existingRows: readonly TrainingTargetRow[]): TrainingTargetRow => {
      const existingNames = existingRows.map((r) => r.fontNameInput.trim());
      const existingIds = new Set(
        existingRows.map((r) => {
          const lowered = r.fontNameInput.trim().toLocaleLowerCase();
          return (
            trainedFonts.find((f) => f.name.trim().toLocaleLowerCase() === lowered)?.id ??
            r.draftFontId
          );
        }),
      );
      const existingDraftIds = existingRows.map((r) => r.draftFontId);
      const matchingExisting = findProjectFontForBaseLanguage(project, code);
      const draftId = makeDraftFontIdExcluding(existingDraftIds);
      if (matchingExisting && !existingIds.has(matchingExisting.id)) {
        return {
          rowKey: nextRowKey(),
          draftFontId: draftId,
          fontNameInput: matchingExisting.name,
          fontNameTouched: false,
          baseLangChoice: matchingExisting.baseLanguage,
          startFromChoice:
            matchingExisting.hasModel && matchingExisting.iteration > 0 ? 'previous' : 'base',
          seededFontId: matchingExisting.id,
        };
      }
      return {
        rowKey: nextRowKey(),
        draftFontId: draftId,
        fontNameInput: buildAutoFontName(code, existingNames),
        fontNameTouched: false,
        baseLangChoice: code,
        startFromChoice: 'base',
        seededFontId: null,
      };
    },
    [buildAutoFontName, makeDraftFontIdExcluding, project, trainedFonts],
  );

  const pickNextLanguageToAdd = useCallback(
    (preferredCode?: string): string | null => {
      const usedLower = new Set(activeTargetBaseLanguages.map((c) => c.toLowerCase()));
      if (preferredCode && !usedLower.has(preferredCode.toLowerCase())) {
        return preferredCode;
      }
      if (bannerSuggestedLang && !usedLower.has(bannerSuggestedLang.toLowerCase())) {
        return bannerSuggestedLang;
      }
      for (const code of enabledLanguages ?? []) {
        if (!usedLower.has(code.toLowerCase()) && installedCodeSet.has(code)) {
          return code;
        }
      }
      if (!usedLower.has('eng') && installedCodeSet.has('eng')) return 'eng';
      const anyTrainable = trainablePacks.find((p) => !usedLower.has(p.code.toLowerCase()));
      if (anyTrainable) return anyTrainable.code;
      const anyKnown = knownPacks.find((p) => !usedLower.has(p.code.toLowerCase()));
      return anyKnown?.code ?? null;
    },
    [
      activeTargetBaseLanguages,
      bannerSuggestedLang,
      enabledLanguages,
      installedCodeSet,
      knownPacks,
      trainablePacks,
    ],
  );

  const handleAddTargetLanguage = (preferredCode?: string): TrainingTargetRow | null => {
    if (trainingTargets.length >= MAX_MULTI_LANGUAGE_TOKENS) return null;
    const code = pickNextLanguageToAdd(preferredCode);
    if (!code) return null;
    const newRow = buildTargetRowForLanguage(code, trainingTargets);
    if (!isAreaFocusMode) {
      const lowered = newRow.fontNameInput.trim().toLocaleLowerCase();
      const matchedExisting = lowered
        ? (trainedFonts.find((f) => f.name.trim().toLocaleLowerCase() === lowered) ?? null)
        : null;
      const baseSamples = sharedMultiSamples ?? [...samples];
      const nextShared =
        matchedExisting && matchedExisting.samples.length > 0
          ? appendSamplesById(baseSamples, matchedExisting.samples)
          : baseSamples;
      setSharedMultiSamples(nextShared);
    }
    setTrainingTargets((prev) => [...prev, newRow]);
    clearValidationAndErrors();
    return newRow;
  };

  const handleRemoveTarget = (rowKey: string) => {
    if (trainingTargets.length <= 1) return;
    const removedTarget = resolvedTargets.find((t) => t.row.rowKey === rowKey) ?? null;
    const nextRows = trainingTargets.filter((row) => row.rowKey !== rowKey);
    setTrainingTargets(nextRows);
    if (!isAreaFocusMode && sharedMultiSamples !== null) {
      const remainingOwnedIds = new Set<string>();
      for (const row of nextRows) {
        const lowered = row.fontNameInput.trim().toLocaleLowerCase();
        const matched = lowered
          ? trainedFonts.find((f) => f.name.trim().toLocaleLowerCase() === lowered)
          : null;
        for (const fid of [matched?.id, row.seededFontId]) {
          if (!fid) continue;
          const font = trainedFonts.find((f) => f.id === fid);
          for (const line of font?.samples ?? []) {
            remainingOwnedIds.add(line.id);
          }
        }
      }
      const removedOnlyIds = new Set<string>();
      for (const fid of [removedTarget?.existingFont?.id, removedTarget?.row.seededFontId]) {
        if (!fid) continue;
        const font = trainedFonts.find((f) => f.id === fid);
        for (const line of font?.samples ?? []) {
          if (!remainingOwnedIds.has(line.id)) {
            removedOnlyIds.add(line.id);
          }
        }
      }

      if (nextRows.length > 1) {
        if (removedOnlyIds.size > 0) {
          setSharedMultiSamples((prev) =>
            prev ? prev.filter((line) => !removedOnlyIds.has(line.id)) : prev,
          );
        }
      } else {
        const remaining = nextRows[0]!;
        const lowered = remaining.fontNameInput.trim().toLocaleLowerCase();
        const remainingExisting = lowered
          ? (trainedFonts.find((f) => f.name.trim().toLocaleLowerCase() === lowered) ?? null)
          : null;
        const remainingBase = remainingExisting
          ? remainingExisting.baseLanguage
          : remaining.baseLangChoice || defaultBaseLanguage;
        const ownExistingIds = new Set((remainingExisting?.samples ?? []).map((line) => line.id));
        // Exclude samples owned by the removed font or clearly belonging to another script so
        // removing Row 0 never contaminates the remaining font with another font's lines.
        const relevantForRemaining = sharedMultiSamples.filter((line) => {
          if (ownExistingIds.has(line.id)) return true;
          if (removedOnlyIds.has(line.id)) return false;
          if (line.text.trim().length > 0) {
            const route = routeSampleLineToTargets(
              line.text,
              [remainingBase],
              installedPacks,
              knownPacks,
              enabledLanguages,
            );
            if (route.kind === 'unmatchedScript') return false;
          }
          return true;
        });
        if (remainingExisting) {
          if (relevantForRemaining.length > 0) {
            const byId = new Map(relevantForRemaining.map((line) => [line.id, line]));
            const prevSamples = remainingExisting.samples;
            const seen = new Set(prevSamples.map((line) => line.id));
            const merged = [
              ...prevSamples.map((line) => byId.get(line.id) ?? line),
              ...relevantForRemaining.filter((line) => !seen.has(line.id)),
            ];
            const changed =
              merged.length !== prevSamples.length ||
              merged.some((line, i) => {
                const prev = prevSamples[i]!;
                return (
                  line.id !== prev.id ||
                  line.text !== prev.text ||
                  !stylesEqual(line.styles, prev.styles) ||
                  line.status !== prev.status ||
                  line.imageEntry !== prev.imageEntry ||
                  Boolean(line.manualCrop) !== Boolean(prev.manualCrop) ||
                  line.rect.x !== prev.rect.x ||
                  line.rect.y !== prev.rect.y ||
                  line.rect.w !== prev.rect.w ||
                  line.rect.h !== prev.rect.h
                );
              });
            if (changed) {
              workspace.updateFontSamples(remainingExisting.id, () => merged, {
                label: t('ocrTraining.trainer.removeTargetButton'),
              });
            }
          }
          setSharedMultiSamples(null);
        } else {
          setDraftSamples(relevantForRemaining);
          setSharedMultiSamples(null);
        }
      }
    }
    setOpenMenu(null);
    setFontHighlightIndex(-1);
    clearValidationAndErrors();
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
        replaceTargetAreaCompletely?: { pageId: string; areaId: string };
        preservedEdits?: readonly OcrTrainingSampleLine[];
        preferConfirmedLineIds?: ReadonlySet<string>;
      },
    ) => {
      const rpc = ctx.rpc;
      if (!rpc || targets.length === 0) return;
      const targetFontId =
        options?.fontIdOverride ?? (isAreaFocusMode ? extractStorageFontId : workingFontId);
      const targetIsDraft = options?.isDraftOverride ?? (isAreaFocusMode ? true : isDraftNewFont);
      const targetPrefillLang =
        options?.prefillLanguageOverride ??
        formatLanguageSpec(activeTargetBaseLanguages, workingBaseLanguage);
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
            let base = prev;
            if (options?.replaceTargetAreaCompletely) {
              base = prev.filter(
                (line) =>
                  !(
                    line.pageId === options.replaceTargetAreaCompletely!.pageId &&
                    line.areaId === options.replaceTargetAreaCompletely!.areaId
                  ),
              );
            } else if (options?.replaceUneditedTargetArea) {
              base = prev.filter((line) => {
                const sameArea =
                  line.pageId === options.replaceUneditedTargetArea!.pageId &&
                  line.areaId === options.replaceUneditedTargetArea!.areaId;
                if (!sameArea) return true;
                return (
                  line.status !== 'pending' ||
                  (line.rawOcrText !== undefined && line.text !== line.rawOcrText)
                );
              });
            }
            const { merged, firstAddedId } = mergeAdditiveTrainingLines(base, extracted);
            firstNewId = firstAddedId;
            return merged;
          };
          if (isAreaFocusMode) {
            setAreaSessionSamples(applyMerge);
          } else if (sharedMultiSamples !== null) {
            setSharedMultiSamples((prev) => applyMerge(prev ?? []));
          } else if (targetIsDraft) {
            setDraftSamples(applyMerge);
          } else {
            workspace.updateFontSamples(targetFontId, applyMerge, {
              label: t('ocrTraining.trainer.extractButton'),
            });
          }
          setValidationResult(null);
          setUnsupportedBaseByLineId(new Map());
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
      activeTargetBaseLanguages,
      ctx.rpc,
      extractStorageFontId,
      focusLineInput,
      isAreaFocusMode,
      isDraftNewFont,
      sessionId,
      sharedMultiSamples,
      t,
      workingBaseLanguage,
      workingFontId,
      workspace,
    ],
  );

  // In area-focus mode, auto-extract ONLY the target area's lines on mount into isolated state.
  useEffect(() => {
    if (!isAreaFocusMode || !initialSourcePage || !initialTargetArea || !ctx.rpc) return;
    if (autoExtractedAreaRef.current) return;
    autoExtractedAreaRef.current = true;
    void runExtractForTargets(
      [{ pageId: initialSourcePage.id, areaId: initialTargetArea.id }],
      true,
      {
        fontIdOverride: extractStorageFontId,
        isDraftOverride: true,
        prefillLanguageOverride: formatLanguageSpec(activeTargetBaseLanguages, workingBaseLanguage),
      },
    );
  }, [
    activeTargetBaseLanguages,
    ctx.rpc,
    extractStorageFontId,
    initialSourcePage,
    initialTargetArea,
    isAreaFocusMode,
    runExtractForTargets,
    workingBaseLanguage,
  ]);

  const handleSelectBaseLanguage = (
    rowKey: string,
    code: string,
    options?: { preserveEditedLines?: boolean; preferConfirmedLineIds?: ReadonlySet<string> },
  ) => {
    setOpenMenu(null);
    setLangQuery('');
    clearValidationAndErrors();

    const target = resolvedTargets.find((r) => r.row.rowKey === rowKey);
    if (!target) return;
    if (code === target.workingBaseLanguage) return;

    const isPrimaryOnly = resolvedTargets.length === 1 && rowKey === primaryTarget.row.rowKey;
    const otherNames = trainingTargets
      .filter((r) => r.rowKey !== rowKey)
      .map((r) => r.fontNameInput.trim());
    const otherFontIds = new Set(
      resolvedTargets
        .filter((r) => r.row.rowKey !== rowKey && r.existingFont)
        .map((r) => r.existingFont!.id),
    );

    const preserveEdits = Boolean(options?.preserveEditedLines);
    const preservedLines = preserveEdits
      ? samples.filter(
          (line) =>
            line.status === 'confirmed' ||
            (line.rawOcrText !== undefined && line.text !== line.rawOcrText) ||
            Boolean(options?.preferConfirmedLineIds?.has(line.id)),
        )
      : [];

    const matchingExisting = findProjectFontForBaseLanguage(project, code);
    const usableExisting =
      matchingExisting && !otherFontIds.has(matchingExisting.id) ? matchingExisting : null;
    let nextFontId: string;
    let nextIsDraft: boolean;

    if (
      usableExisting &&
      (target.existingFont !== null || !target.row.fontNameTouched || preserveEdits)
    ) {
      handleSelectExistingFont(rowKey, usableExisting);
      nextFontId = usableExisting.id;
      nextIsDraft = false;
    } else if (!preserveEdits && target.existingFont && !target.existingFont.hasModel) {
      workspace.updateFontBaseLanguage(target.existingFont.id, code);
      updateTargetRow(rowKey, (row) => ({ ...row, baseLangChoice: code }));
      nextFontId = target.existingFont.id;
      nextIsDraft = false;
    } else {
      const nextAutoName =
        target.existingFont !== null || !target.row.fontNameTouched || preserveEdits
          ? buildAutoFontName(code, otherNames)
          : target.row.fontNameInput;
      reconcileRowFontTransition(rowKey, target.row.seededFontId, null);
      updateTargetRow(rowKey, (row) => ({
        ...row,
        baseLangChoice: code,
        fontNameInput: nextAutoName,
        fontNameTouched:
          target.existingFont !== null || !row.fontNameTouched || preserveEdits
            ? false
            : row.fontNameTouched,
        startFromChoice: 'base',
        seededFontId: null,
      }));
      nextFontId = target.row.draftFontId;
      nextIsDraft = true;
    }

    // Secondary target rows in a multi-target run share the already-extracted area samples directly.
    if (!isPrimaryOnly) {
      return;
    }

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
        const existingList = isAreaFocusMode
          ? areaSessionSamples
          : nextIsDraft
            ? draftSamples
            : (ctx.store.getState().ocrState?.project.trainedFonts?.find((f) => f.id === nextFontId)
                ?.samples ?? []);
        const liveProjectSamples = (
          ctx.store.getState().ocrState?.project.trainedFonts ?? trainedFonts
        ).flatMap((f) => f.samples);
        const accrued: OcrTrainingSampleLine[] = [...existingList, ...liveProjectSamples];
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
            ...(nextIsDraft || isAreaFocusMode ? { allowDraft: true, prefillLanguage: code } : {}),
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
          if (isAreaFocusMode) {
            setAreaSessionSamples((prev) => mergeAdditiveTrainingLines(prev, created).merged);
          } else if (nextIsDraft) {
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
      if (isAreaFocusMode) {
        setExtractStorageFontId(nextFontId);
      }
      void (async () => {
        if (extractTargets.length > 0) {
          await runExtractForTargets(extractTargets, false, {
            fontIdOverride: nextFontId,
            prefillLanguageOverride: code,
            isDraftOverride: isAreaFocusMode ? true : nextIsDraft,
            ...(isAreaFocusMode && initialSourcePage && initialTargetArea
              ? preserveEdits
                ? {
                    replaceTargetAreaCompletely: {
                      pageId: initialSourcePage.id,
                      areaId: initialTargetArea.id,
                    },
                  }
                : {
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
      if (isAreaFocusMode) {
        setAreaSessionSamples((prev) => mergeAdditiveTrainingLines(prev, carried).merged);
      } else if (nextIsDraft) {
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
    clearValidationAndErrors();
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
      const allProjectSamples = (
        ctx.store.getState().ocrState?.project.trainedFonts ?? trainedFonts
      ).flatMap((f) => f.samples);
      const lineId = generateManualLineId([...samples, ...allProjectSamples]);
      const storageFontId = isAreaFocusMode ? extractStorageFontId : workingFontId;
      const storageIsDraft =
        isAreaFocusMode ||
        !(ctx.store.getState().ocrState?.project.trainedFonts ?? trainedFonts).some(
          (f) => f.id === storageFontId,
        );
      const res = await rpc.runJob('ocrProject.cropTrainingLine', {
        sessionId,
        fontId: storageFontId,
        lineId,
        pageId: selectedSourcePage.id,
        rect: defaultRect,
        prefillRawOcr: false,
        ...(storageIsDraft
          ? {
              allowDraft: true,
              prefillLanguage: formatLanguageSpec(activeTargetBaseLanguages, workingBaseLanguage),
            }
          : {}),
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

    clearValidationAndErrors();
    setBusyAction('crop');
    try {
      await workspace.flushSync();
      const storageFontId = resolveLineImageFontId(
        line,
        isAreaFocusMode ? extractStorageFontId : workingFontId,
      );
      const storageIsDraft =
        isAreaFocusMode ||
        !(ctx.store.getState().ocrState?.project.trainedFonts ?? trainedFonts).some(
          (f) => f.id === storageFontId,
        );
      const res = await rpc.runJob('ocrProject.cropTrainingLine', {
        sessionId,
        fontId: storageFontId,
        lineId: line.id,
        pageId,
        rect,
        prefillRawOcr: false,
        ...(storageIsDraft
          ? {
              allowDraft: true,
              prefillLanguage: formatLanguageSpec(activeTargetBaseLanguages, workingBaseLanguage),
            }
          : {}),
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

  const handleLineTextChange = (
    lineId: string,
    rawValue: string,
    nextStyles?: readonly OcrInlineStyleSpan[],
  ) => {
    const cleaned = rawValue.replace(/[\r\n]+/g, ' ');
    const normalizedStyles =
      nextStyles !== undefined ? normalizeInlineStyles(nextStyles, cleaned) : undefined;
    clearValidationAndErrors();
    updateWorkingSamples(
      (prev) =>
        prev.map((line) => {
          if (line.id !== lineId) return line;
          const nonEmpty = cleaned.trim().length > 0;
          const resolvedStyles = normalizedStyles ?? line.styles ?? [];
          const textOrStyleChanged =
            cleaned !== line.text || !stylesEqual(resolvedStyles, line.styles);
          // Auto-confirm non-empty lines as soon as the user corrects text or marks inline styles
          // so Start Training enables immediately without requiring a redundant Confirm click.
          const nextStatus = !nonEmpty
            ? 'pending'
            : line.status === 'pending' && textOrStyleChanged
              ? 'confirmed'
              : line.status;
          return {
            ...line,
            text: cleaned,
            styles: resolvedStyles,
            status: nextStatus,
          };
        }),
      {
        label: t('ocrTraining.trainer.title'),
        coalesceKey: `ocr-training-line-${workingFontId}-${lineId}`,
      },
    );
  };

  const formatStyleCalibrationSummary = (
    cal: OcrFontStyleCalibration | undefined,
  ): string | null => {
    if (!cal) return null;
    const parts: string[] = [];
    if (cal.italicSlantThresholdDeg !== undefined) {
      parts.push(
        t('ocrTraining.trainer.calibrationItalic', {
          deg: cal.italicSlantThresholdDeg.toFixed(1),
        }),
      );
    }
    if (cal.boldStrokeRatio !== undefined) {
      parts.push(
        t('ocrTraining.trainer.calibrationBold', {
          ratio: cal.boldStrokeRatio.toFixed(2),
        }),
      );
    }
    if (cal.supMaxHeightRatio !== undefined) {
      parts.push(t('ocrTraining.trainer.calibrationSup'));
    }
    if (cal.subMaxHeightRatio !== undefined) {
      parts.push(t('ocrTraining.trainer.calibrationSub'));
    }
    if (parts.length === 0) return null;
    return t('ocrTraining.trainer.calibrationSummary', { details: parts.join(' · ') });
  };

  const handleConfirmAllPending = () => {
    if (pendingNonEmptyCount === 0 || busyAction) return;
    clearValidationAndErrors();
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
      clearValidationAndErrors();
      const nextStatus = !advanceFocus && alreadyConfirmed ? 'pending' : 'confirmed';
      updateWorkingSamples(
        (prev) => prev.map((line) => (line.id === lineId ? { ...line, status: nextStatus } : line)),
        { label: t('ocrTraining.trainer.lineConfirmButton') },
      );
    }

    if (advanceFocus) {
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
    clearValidationAndErrors();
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

  const handleRemoveLine = (lineId: string) => {
    clearValidationAndErrors();
    if (openCropLineId === lineId) {
      setOpenCropLineId(null);
      setCropDraft(null);
    }
    updateWorkingSamples((prev) => prev.filter((line) => line.id !== lineId), {
      label: t('ocrTraining.trainer.lineRemoveButton'),
    });
  };

  const runValidateForTarget = async (
    params: {
      fontId: string;
      baseLanguage: string;
      startFrom: 'base' | 'previous';
      allowDraft: boolean;
      overrideSamples?: OcrTrainingSampleLine[];
    },
    promptOnIssue: boolean,
  ): Promise<OcrValidateTrainingResult | null> => {
    const rpc = ctx.rpc;
    if (!rpc) return null;
    await workspace.flushSync();
    const callPayload = {
      sessionId,
      fontId: params.fontId,
      startFrom: params.startFrom,
      ...(params.allowDraft ? { allowDraft: true, baseLanguage: params.baseLanguage } : {}),
      ...(params.overrideSamples !== undefined ? { samples: params.overrideSamples } : {}),
    };
    let result = await rpc.runJob('ocrProject.validateTraining', callPayload);
    if (!mountedRef.current) return null;

    for (
      let attempt = 0;
      attempt < 3 && promptOnIssue && result.baseStatus !== 'trainable';
      attempt += 1
    ) {
      const outcome = await workspace.promptLanguagePack({
        mode: result.baseStatus,
        code: result.baseLanguage || params.baseLanguage,
        source: 'explicit',
      });
      if (!mountedRef.current) return null;
      if (outcome !== 'imported' && outcome !== 'enabled' && outcome !== 'recheckOk') {
        return null;
      }
      await workspace.flushSync();
      result = await rpc.runJob('ocrProject.validateTraining', callPayload);
      if (!mountedRef.current) return null;
    }

    return result;
  };

  const handleValidateClick = async () => {
    if (busyAction) return;
    setErrorText(null);
    // When the user explicitly chose to fork samples from an existing font on a draft in full
    // mode, commit the new font first so the forked lines are materialized and validated together.
    let activeResolvedTargets = resolvedTargets;
    if (
      !isAreaFocusMode &&
      resolvedTargets.length === 1 &&
      primaryTarget.isDraft &&
      forkFromFontId
    ) {
      const trimmed = primaryTarget.row.fontNameInput.trim();
      const nameErr = validateProjectFontName(trimmed, trainedFonts);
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
        return;
      }
      const answer = await ctx.dialogs.showMessage({
        caption: t('ocrTraining.trainer.confirmCreateFontCaption'),
        text: t('ocrTraining.trainer.confirmCreateForValidateText', {
          name: trimmed,
          language: formatLangCodeLabel(primaryTarget.workingBaseLanguage),
        }),
        buttons: 'yesNo',
        defaultButton: 'yes',
        icon: 'question',
        testId: 'ocr-training-create-confirm-dialog',
      });
      if (!mountedRef.current || answer !== 'yes') return;
      setBusyAction('create');
      try {
        const created = await workspace.createFont({
          id: primaryTarget.row.draftFontId,
          name: trimmed,
          baseLanguage: primaryTarget.workingBaseLanguage,
          forkFromFontId,
          ...(draftSamples.length > 0 ? { initialSamples: draftSamples } : {}),
        });
        if (!mountedRef.current || !created) return;
        setDraftSamples([]);
        setForkFromFontId('');
        updateTargetRow(primaryTarget.row.rowKey, (row) => ({
          ...row,
          fontNameInput: created.name,
          fontNameTouched: false,
          baseLangChoice: created.baseLanguage,
          startFromChoice: 'base',
          seededFontId: created.id,
        }));
        activeResolvedTargets = [
          {
            ...primaryTarget,
            existingFont: created,
            isDraft: false,
            workingFontId: created.id,
            workingBaseLanguage: created.baseLanguage,
            effectiveStartFrom: 'base',
          },
        ];
      } catch (error) {
        if (mountedRef.current) {
          setErrorText(t('ocrTraining.trainer.errorForkFailed', { reason: errorDetail(error) }));
        }
        return;
      } finally {
        if (mountedRef.current) setBusyAction(null);
      }
    }

    setBusyAction('validate');
    try {
      const confirmed = samples.filter((l) => l.status === 'confirmed' && l.text.trim().length > 0);
      const bases = activeResolvedTargets.map((tgt) => tgt.workingBaseLanguage);
      const aggregatedUnsupportedChars: string[] = [];
      const seenChars = new Set<string>();
      const aggregatedUnsupportedLines: { id: string; chars: string[] }[] = [];
      const nextUnsupportedBaseByLineId = new Map<string, string>();
      let firstUnsupportedBase: string | null = null;
      let lastResult: OcrValidateTrainingResult | null = null;

      for (let i = 0; i < activeResolvedTargets.length; i += 1) {
        const tgt = activeResolvedTargets[i]!;
        const targetSamples =
          activeResolvedTargets.length === 1
            ? isAreaFocusMode || tgt.isDraft || sharedMultiSamples !== null
              ? samples
              : undefined
            : confirmed.filter((line) => {
                const route = routeSampleLineToTargets(
                  line.text,
                  bases,
                  installedPacks,
                  knownPacks,
                  enabledLanguages,
                );
                return route.kind === 'matched' && route.targetIndex === i;
              });
        // Skip empty secondary targets in multi-target Validate unless every target has 0 lines.
        if (
          activeResolvedTargets.length > 1 &&
          (targetSamples?.length ?? 0) === 0 &&
          confirmed.length > 0
        ) {
          continue;
        }
        const res = await runValidateForTarget(
          {
            fontId: tgt.workingFontId,
            baseLanguage: tgt.workingBaseLanguage,
            startFrom: tgt.effectiveStartFrom,
            allowDraft: tgt.isDraft,
            ...(targetSamples !== undefined ? { overrideSamples: targetSamples } : {}),
          },
          true,
        );
        if (!mountedRef.current) return;
        if (!res) return;
        lastResult = res;
        const effectiveBase = res.baseLanguage || tgt.workingBaseLanguage;
        if (res.unsupportedChars.length > 0 && !firstUnsupportedBase) {
          firstUnsupportedBase = effectiveBase;
        }
        for (const ch of res.unsupportedChars) {
          if (!seenChars.has(ch)) {
            seenChars.add(ch);
            aggregatedUnsupportedChars.push(ch);
          }
        }
        for (const ul of res.unsupportedLines ?? []) {
          aggregatedUnsupportedLines.push(ul);
          if (ul.id) {
            nextUnsupportedBaseByLineId.set(ul.id, effectiveBase);
          }
        }
      }
      if (lastResult && mountedRef.current) {
        setValidationResult({
          ...lastResult,
          baseLanguage: firstUnsupportedBase ?? lastResult.baseLanguage,
          unsupportedChars: aggregatedUnsupportedChars,
          unsupportedLines: aggregatedUnsupportedLines,
        });
        setUnsupportedBaseByLineId(nextUnsupportedBaseByLineId);
      }
    } catch (error) {
      if (mountedRef.current) {
        setErrorText(t('ocrTraining.trainer.errorValidateFailed', { reason: errorDetail(error) }));
      }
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
    lastRunErrorRef.current = null;
    outcomeReportedRef.current = false;
    let workingRows = [...trainingTargets];
    const resolveRows = (rows: readonly TrainingTargetRow[]): ResolvedTrainingTarget[] => {
      const liveFonts = ctx.store.getState().ocrState?.project.trainedFonts ?? trainedFonts;
      return rows.map((row) => {
        const lowered = row.fontNameInput.trim().toLocaleLowerCase();
        const existingFont = lowered
          ? (liveFonts.find((f) => f.name.trim().toLocaleLowerCase() === lowered) ?? null)
          : null;
        const baseLang = existingFont
          ? existingFont.baseLanguage
          : row.baseLangChoice || defaultBaseLanguage;
        return {
          row,
          existingFont,
          isDraft: existingFont === null,
          workingFontId: existingFont ? existingFont.id : row.draftFontId,
          workingBaseLanguage: baseLang,
          effectiveStartFrom:
            existingFont?.hasModel && existingFont.iteration > 0 ? row.startFromChoice : 'base',
        };
      });
    };

    let workingSamples = samples;
    let confirmedLines = workingSamples.filter(
      (line) => line.status === 'confirmed' && line.text.trim().length > 0,
    );

    const failAutoStart = (message: string) => {
      setErrorText(message);
      if (autoStartRun) {
        reportRunOutcome({
          decision: 'failed',
          ...(activeFont ? { fontId: activeFont.id, fontName: activeFont.name } : {}),
          error: message,
        });
        onClose();
      }
    };

    // 1. Check for single lines mixing 2+ scripts (e.g. "Глава I" in one line).
    let mixedLineCount = 0;
    for (const line of confirmedLines) {
      const route = routeSampleLineToTargets(
        line.text,
        resolveRows(workingRows).map((r) => r.workingBaseLanguage),
        installedPacks,
        knownPacks,
        enabledLanguages,
      );
      if (route.kind === 'mixedLine') mixedLineCount += 1;
    }
    if (mixedLineCount > 0) {
      failAutoStart(t('ocrTraining.trainer.errorMixedScriptLines', { count: mixedLineCount }));
      return;
    }

    // 2. One-click cross-script prompt when single-target confirmed lines span another script.
    // Skip under `autoStartRun` because AI pre-validation already warned on the proposal card (`T081`).
    let skipPrimaryUnsupportedPrompt = false;
    if (
      !autoStartRun &&
      workingRows.length === 1 &&
      liveUnmatchedSummary &&
      liveUnmatchedSummary.suggestedCode
    ) {
      const suggestedCode = liveUnmatchedSummary.suggestedCode;
      const primaryResolved = resolveRows(workingRows)[0]!;
      const primaryBase = primaryResolved.workingBaseLanguage;
      if (suggestedCode.toLowerCase() !== primaryBase.toLowerCase()) {
        const matchedPrimaryCount = confirmedLines.filter((line) => {
          const r = routeSampleLineToTargets(
            line.text,
            [primaryBase],
            installedPacks,
            knownPacks,
            enabledLanguages,
          );
          return r.kind === 'matched';
        }).length;
        const proposedSecondRow = buildTargetRowForLanguage(suggestedCode, workingRows);
        const appendSecondTarget = () => {
          if (!isAreaFocusMode) {
            const liveFonts = ctx.store.getState().ocrState?.project.trainedFonts ?? trainedFonts;
            const lowered = proposedSecondRow.fontNameInput.trim().toLocaleLowerCase();
            const matchedSecond = lowered
              ? (liveFonts.find((f) => f.name.trim().toLocaleLowerCase() === lowered) ?? null)
              : null;
            const baseList = sharedMultiSamples ?? [...samples];
            const nextShared =
              matchedSecond && matchedSecond.samples.length > 0
                ? appendSamplesById(baseList, matchedSecond.samples)
                : baseList;
            setSharedMultiSamples(nextShared);
            workingSamples = nextShared;
            confirmedLines = workingSamples.filter(
              (line) => line.status === 'confirmed' && line.text.trim().length > 0,
            );
          }
          workingRows = [...workingRows, proposedSecondRow];
          setTrainingTargets(workingRows);
        };
        const charsDisplay = liveUnmatchedSummary.chars.join(' ');
        if (matchedPrimaryCount === 0) {
          const answer = await ctx.dialogs.showMessage({
            caption: t('ocrTraining.trainer.crossScriptAddOnlyCaption'),
            text: t('ocrTraining.trainer.crossScriptAddOnlyText', {
              current: formatLangCodeLabel(primaryBase),
              chars: charsDisplay,
              suggested: formatLangCodeLabel(suggestedCode),
              fontName: proposedSecondRow.fontNameInput,
            }),
            buttons: 'yesNo',
            defaultButton: 'yes',
            labels: {
              yes: t('ocrTraining.trainer.crossScriptAddAndTrainButton', {
                language: formatLangCodeLabel(suggestedCode),
              }),
              no: t('ocrTraining.trainer.createCancelButton'),
            },
            icon: 'question',
            testId: 'ocr-training-cross-script-prompt',
          });
          if (!mountedRef.current || answer !== 'yes') return;
          appendSecondTarget();
        } else {
          const answer = await ctx.dialogs.showMessage({
            caption: t('ocrTraining.trainer.crossScriptBothCaption'),
            text: t('ocrTraining.trainer.crossScriptBothText', {
              current: formatLangCodeLabel(primaryBase),
              suggested: formatLangCodeLabel(suggestedCode),
              chars: charsDisplay,
              fonts: `${primaryResolved.row.fontNameInput.trim()} + ${proposedSecondRow.fontNameInput.trim()}`,
            }),
            buttons: 'yesNoCancel',
            defaultButton: 'yes',
            labels: {
              yes: t('ocrTraining.trainer.crossScriptTrainBothButton'),
              no: t('ocrTraining.trainer.crossScriptPrimaryOnlyButton', {
                language: formatLangCodeLabel(primaryBase),
              }),
              cancel: t('ocrTraining.trainer.createCancelButton'),
            },
            icon: 'question',
            testId: 'ocr-training-cross-script-prompt',
          });
          if (!mountedRef.current || answer === 'cancel') return;
          if (answer === 'yes') {
            appendSecondTarget();
          } else {
            skipPrimaryUnsupportedPrompt = true;
          }
        }
      }
    }

    const currentResolved = resolveRows(workingRows);
    const currentBases = currentResolved.map((r) => r.workingBaseLanguage);

    // 3. Validate no duplicate target base languages or duplicate target font names.
    const seenBaseLower = new Set<string>();
    const seenNameLower = new Set<string>();
    const liveFontsForNameCheck =
      ctx.store.getState().ocrState?.project.trainedFonts ?? trainedFonts;
    for (const tgt of currentResolved) {
      const baseKey = tgt.workingBaseLanguage.toLowerCase();
      if (seenBaseLower.has(baseKey)) {
        failAutoStart(
          t('ocrTraining.trainer.errorDuplicateTargetLang', { base: tgt.workingBaseLanguage }),
        );
        return;
      }
      seenBaseLower.add(baseKey);
      const trimmedName = tgt.row.fontNameInput.trim();
      const nameErr = tgt.existingFont
        ? null
        : validateProjectFontName(trimmedName, liveFontsForNameCheck);
      if (nameErr) {
        failAutoStart(
          t(
            nameErr === 'empty'
              ? 'ocrTraining.trainer.nameErrorEmpty'
              : nameErr === 'tooLong'
                ? 'ocrTraining.trainer.nameErrorTooLong'
                : 'ocrTraining.trainer.nameErrorDuplicate',
          ),
        );
        return;
      }
      const lowerName = trimmedName.toLocaleLowerCase();
      if (seenNameLower.has(lowerName)) {
        failAutoStart(t('ocrTraining.trainer.errorDuplicateTargetFont', { name: trimmedName }));
        return;
      }
      seenNameLower.add(lowerName);
    }

    // 4. Partition confirmed lines across targets.
    interface PlannedTrainingPass {
      target: ResolvedTrainingTarget;
      samplesForPass: OcrTrainingSampleLine[];
      useOverrideSamples: boolean;
    }
    const plannedPasses: PlannedTrainingPass[] = [];
    if (currentResolved.length === 1) {
      plannedPasses.push({
        target: currentResolved[0]!,
        samplesForPass: confirmedLines,
        useOverrideSamples: isAreaFocusMode || sharedMultiSamples !== null,
      });
    } else {
      const buckets: OcrTrainingSampleLine[][] = currentResolved.map(() => []);
      const unmatchedRemaining: string[] = [];
      for (const line of confirmedLines) {
        const route = routeSampleLineToTargets(
          line.text,
          currentBases,
          installedPacks,
          knownPacks,
          enabledLanguages,
        );
        if (route.kind === 'matched') {
          buckets[route.targetIndex]!.push(line);
        } else if (route.kind === 'unmatchedScript') {
          for (const ch of route.offendingChars) {
            if (!unmatchedRemaining.includes(ch)) unmatchedRemaining.push(ch);
          }
        }
      }
      for (let i = 0; i < currentResolved.length; i += 1) {
        const tgt = currentResolved[i]!;
        const bucket = buckets[i]!;
        if (bucket.length === 0) continue;
        if (bucket.length < minRequiredLines) {
          failAutoStart(
            t('ocrTraining.trainer.errorTargetNotEnoughLines', {
              name: tgt.row.fontNameInput.trim(),
              base: tgt.workingBaseLanguage,
              min: minRequiredLines,
              count: bucket.length,
            }),
          );
          return;
        }
        plannedPasses.push({
          target: tgt,
          samplesForPass: bucket,
          useOverrideSamples: true,
        });
      }
      if (plannedPasses.length === 0) {
        failAutoStart(
          t('ocrTraining.trainer.errorAllLinesUnsupported', {
            base: currentBases.join(' + '),
            chars: unmatchedRemaining.join(' '),
          }),
        );
        return;
      }
    }

    // 5. Confirm creating any new draft font(s) ONCE before validation & training, explicitly
    //    separating existing fonts being updated from new font(s) that do not exist yet.
    const existingPasses = plannedPasses.filter((p) => !p.target.isDraft);
    const draftPasses = plannedPasses.filter((p) => p.target.isDraft);
    const createdByRowKey = new Map<string, OcrProjectTrainedFont>();
    if (draftPasses.length > 0) {
      const describePass = (pass: PlannedTrainingPass) =>
        t('ocrTraining.trainer.confirmCreateFontListItem', {
          name: pass.target.existingFont?.name ?? pass.target.row.fontNameInput.trim(),
          language: formatLangCodeLabel(pass.target.workingBaseLanguage),
        });
      const existingSummary = existingPasses.map(describePass).join(', ');
      const draftSummary = draftPasses.map(describePass).join(', ');
      const onlyDraft = draftPasses.length === 1 ? draftPasses[0]! : null;
      const confirmText = onlyDraft
        ? existingPasses.length > 0
          ? t('ocrTraining.trainer.confirmCreateFontWithExistingText', {
              existing: existingSummary,
              name: onlyDraft.target.row.fontNameInput.trim(),
              language: formatLangCodeLabel(onlyDraft.target.workingBaseLanguage),
            })
          : t('ocrTraining.trainer.confirmCreateFontText', {
              name: onlyDraft.target.row.fontNameInput.trim(),
              language: formatLangCodeLabel(onlyDraft.target.workingBaseLanguage),
            })
        : existingPasses.length > 0
          ? t('ocrTraining.trainer.confirmCreateMultiFontsWithExistingText', {
              existing: existingSummary,
              names: draftSummary,
            })
          : t('ocrTraining.trainer.confirmCreateMultiFontsText', {
              names: draftSummary,
            });
      const answer = await ctx.dialogs.showMessage({
        caption: t('ocrTraining.trainer.confirmCreateFontCaption'),
        text: confirmText,
        buttons: 'yesNo',
        defaultButton: 'yes',
        icon: 'question',
        testId: 'ocr-training-create-confirm-dialog',
      });
      if (!mountedRef.current || answer !== 'yes') return;

      setBusyAction('create');
      try {
        const fullModePendingSamples = sharedMultiSamples ?? draftSamples;
        for (const pass of draftPasses) {
          const initialSamplesForFont =
            !isAreaFocusMode && currentResolved.length === 1 && fullModePendingSamples.length > 0
              ? fullModePendingSamples
              : [];
          const created = await workspace.createFont({
            id: pass.target.row.draftFontId,
            name: pass.target.row.fontNameInput.trim(),
            baseLanguage: pass.target.workingBaseLanguage,
            ...(currentResolved.length === 1 && !isAreaFocusMode && forkFromFontId
              ? { forkFromFontId }
              : {}),
            ...(initialSamplesForFont.length > 0 ? { initialSamples: initialSamplesForFont } : {}),
          });
          if (!mountedRef.current || !created) return;
          createdByRowKey.set(pass.target.row.rowKey, created);
        }
        if (!isAreaFocusMode && currentResolved.length === 1) {
          setDraftSamples([]);
          setSharedMultiSamples(null);
          setForkFromFontId('');
        }
        setTrainingTargets((prev) =>
          prev.map((row) => {
            const created = createdByRowKey.get(row.rowKey);
            if (!created) return row;
            return {
              ...row,
              fontNameInput: created.name,
              fontNameTouched: false,
              baseLangChoice: created.baseLanguage,
              startFromChoice: 'base',
              seededFontId: created.id,
            };
          }),
        );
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
        return;
      } finally {
        if (mountedRef.current) setBusyAction(null);
      }
    }

    // 6. Validate every planned pass against its base pack (triggering OcrLanguagePackDialog if needed).
    interface ReadyTrainingPass {
      font: OcrProjectTrainedFont;
      startFrom: 'base' | 'previous';
      samplesForPass: OcrTrainingSampleLine[];
      useOverrideSamples: boolean;
    }
    const readyPasses: ReadyTrainingPass[] = [];
    setBusyAction('validate');
    try {
      const latestFonts = ctx.store.getState().ocrState?.project.trainedFonts ?? trainedFonts;
      for (const pass of plannedPasses) {
        const font =
          createdByRowKey.get(pass.target.row.rowKey) ??
          pass.target.existingFont ??
          latestFonts.find((f) => f.id === pass.target.workingFontId) ??
          null;
        if (!font) {
          if (mountedRef.current) setBusyAction(null);
          return;
        }
        const startMode: 'base' | 'previous' =
          font.hasModel && font.iteration > 0 ? pass.target.row.startFromChoice : 'base';
        const validated = await runValidateForTarget(
          {
            fontId: font.id,
            baseLanguage:
              autoStartRun?.baseLanguage && !font.hasModel
                ? autoStartRun.baseLanguage
                : font.baseLanguage,
            startFrom: startMode,
            allowDraft: false,
            ...(pass.useOverrideSamples ? { overrideSamples: pass.samplesForPass } : {}),
          },
          true,
        );
        if (!mountedRef.current) return;
        if (!validated || validated.baseStatus !== 'trainable') {
          setBusyAction(null);
          if (autoStartRun) {
            reportRunOutcome({
              decision: 'failed',
              fontId: font.id,
              fontName: font.name,
              error: `Base language pack "${font.baseLanguage}" is not trainable.`,
            });
            onClose();
          }
          return;
        }
        setValidationResult(validated);
        setUnsupportedBaseByLineId(() => {
          const next = new Map<string, string>();
          const effBase = validated.baseLanguage || font.baseLanguage;
          for (const ul of validated.unsupportedLines ?? []) {
            if (ul.id) next.set(ul.id, effBase);
          }
          return next;
        });
        if (validated.confirmedCount < minRequiredLines || !validated.ok) {
          const msg = t('ocrTraining.trainer.errorNotEnoughConfirmed', { min: minRequiredLines });
          setErrorText(msg);
          setBusyAction(null);
          if (autoStartRun) {
            reportRunOutcome({
              decision: 'failed',
              fontId: font.id,
              fontName: font.name,
              error: msg,
            });
            onClose();
          }
          return;
        }
        if (validated.unsupportedChars.length > 0) {
          const baseLang = validated.baseLanguage || font.baseLanguage;
          const badChars = validated.unsupportedChars.join(' ');
          const skippedCount =
            validated.skippedConfirmedCount ?? validated.unsupportedLines?.length ?? 0;
          const usableCount =
            validated.usableConfirmedCount ?? Math.max(0, validated.confirmedCount - skippedCount);
          if (usableCount === 0) {
            const msg = t('ocrTraining.trainer.errorAllLinesUnsupported', {
              base: baseLang,
              chars: badChars,
            });
            setErrorText(msg);
            setBusyAction(null);
            if (autoStartRun) {
              reportRunOutcome({
                decision: 'failed',
                fontId: font.id,
                fontName: font.name,
                error: msg,
              });
              onClose();
            }
            return;
          }
          if (usableCount < minRequiredLines) {
            const msg = t('ocrTraining.trainer.errorNotEnoughUsableLines', {
              base: baseLang,
              chars: badChars,
              usable: usableCount,
              skipped: skippedCount,
              min: minRequiredLines,
            });
            setErrorText(msg);
            setBusyAction(null);
            if (autoStartRun) {
              reportRunOutcome({
                decision: 'failed',
                fontId: font.id,
                fontName: font.name,
                error: msg,
              });
              onClose();
            }
            return;
          }
          // Skip redundant confirmation popup when the user already approved an AI proposal card.
          if (!skipPrimaryUnsupportedPrompt && !autoStartRun) {
            setBusyAction(null);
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
            setBusyAction('validate');
          }
        }
        const skippedLineIds = new Set((validated.unsupportedLines ?? []).map((entry) => entry.id));
        const effectiveSamplesForPass =
          skippedLineIds.size > 0
            ? pass.samplesForPass.filter((line) => !skippedLineIds.has(line.id))
            : pass.samplesForPass;
        readyPasses.push({
          font,
          startFrom: startMode,
          samplesForPass: effectiveSamplesForPass,
          useOverrideSamples: pass.useOverrideSamples,
        });
      }
    } catch (error) {
      if (mountedRef.current) {
        const msg = t('ocrTraining.trainer.errorValidateFailed', { reason: errorDetail(error) });
        setErrorText(msg);
        setBusyAction(null);
        if (autoStartRun) {
          reportRunOutcome({ decision: 'failed', error: msg });
          onClose();
        }
      }
      return;
    }
    if (!mountedRef.current) return;
    setBusyAction(null);

    if (readyPasses.length === 0) return;

    // 7. Run sequential training pass(es) with responsive modal progress.
    cancelPendingRef.current = false;
    activeJobIdRef.current = null;
    setActiveJobId(null);
    setStoppingBest(false);
    setCancellingRun(false);
    setViewMode('running');
    workspace.setActiveTraining({
      jobId: null,
      cancel: cancelRunningJob,
    });

    const completed: TrainedCandidateReviewItem[] = [];
    let currentPassBase = readyPasses[0]!.font.baseLanguage;

    try {
      for (let passIdx = 0; passIdx < readyPasses.length; passIdx += 1) {
        if (cancelPendingRef.current) {
          throw new RpcError(RpcErrorCode.cancelled, 'Font training cancelled');
        }
        const pass = readyPasses[passIdx]!;
        currentPassBase = pass.font.baseLanguage;
        setActivePassBanner({
          passIndex: passIdx + 1,
          totalPasses: readyPasses.length,
          fontName: pass.font.name,
          baseLanguage: pass.font.baseLanguage,
        });
        setStoppingBest(false);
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

        const result = await rpc.runJob(
          'ocrProject.trainFont',
          {
            sessionId,
            fontId: pass.font.id,
            startFrom: pass.startFrom,
            preset,
            ...(allowSmallDataset ? { allowSmallDataset: true } : {}),
            ...(pass.useOverrideSamples ? { samples: pass.samplesForPass } : {}),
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
                progress.percent !== undefined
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
        if (!mountedRef.current) {
          for (const prev of completed) {
            void rpc
              .call('ocrProject.discardTrainedFont', {
                sessionId,
                candidateId: prev.result.candidateId,
              })
              .catch(() => undefined);
          }
          void rpc
            .call('ocrProject.discardTrainedFont', { sessionId, candidateId: result.candidateId })
            .catch(() => undefined);
          return;
        }
        const degraded = Boolean(result.degraded || result.trainedCer > result.baselineCer);
        completed.push({
          fontId: pass.font.id,
          fontName: pass.font.name,
          baseLanguage: pass.font.baseLanguage,
          result: { ...result, degraded },
          degraded,
          include: !degraded || readyPasses.length === 1,
          trainedSamples: pass.samplesForPass,
        });
      }

      workspace.setActiveTraining(null);
      setActivePassBanner(null);
      if (!mountedRef.current) return;

      const latestProject = ctx.store.getState().ocrState?.project ?? project;
      const anyDegraded = completed.some((c) => c.degraded);
      const selectedForArea = completed.filter((c) => c.include);
      const areaSpec = computeAreaApplySpec(selectedForArea, latestProject);
      const anyAlreadyDefault = completed.some((c) =>
        isProjectFontInDefault(latestProject, c.fontId),
      );
      setReviewCandidates(completed);
      setAppliedReviewItems([]);
      setCombineWithAreaOnApply(!anyDegraded && Boolean(areaSpec));
      // Area-focus mode defaults Project Default to UNCHECKED so single-area refinement never
      // silently alters other Auto areas; full-project mode pre-checks it on first non-degraded run.
      setSetAsDefaultOnApply(
        !isAreaFocusMode &&
          !anyDegraded &&
          !anyAlreadyDefault &&
          !resolveProjectDefaultLanguageSpec(latestProject),
      );
      setViewMode('review');
    } catch (error) {
      activeJobIdRef.current = null;
      workspace.setActiveTraining(null);
      setActivePassBanner(null);
      // Clean up any candidates completed in earlier passes before cancel/failure.
      for (const prev of completed) {
        void rpc
          .call('ocrProject.discardTrainedFont', {
            sessionId,
            candidateId: prev.result.candidateId,
          })
          .catch(() => undefined);
      }
      if (!mountedRef.current) return;
      setViewMode('setup');
      if (
        cancelPendingRef.current ||
        (error instanceof RpcError && error.code === RpcErrorCode.cancelled)
      ) {
        storeActions.setStatusMessage(ctx.store, t('ocrTraining.trainer.statusCancelled'));
        if (autoStartRun) {
          reportRunOutcome({ decision: 'cancelled' });
          onClose();
        }
        return;
      }
      const errCode =
        error instanceof RpcError
          ? (error.data as { code?: unknown } | undefined)?.code
          : undefined;
      if (errCode === 'noUsableSamples') {
        const msg = t('ocrTraining.trainer.errorNoUsableSamples', {
          base: currentPassBase,
        });
        setErrorText(msg);
        if (autoStartRun) {
          reportRunOutcome({ decision: 'failed', error: msg });
          onClose();
        }
        return;
      }
      const errMsg = errorDetail(error);
      lastRunErrorRef.current = errMsg;
      setErrorText(t('ocrTraining.trainer.errorTrainFailed', { reason: errMsg }));
      if (autoStartRun) {
        reportRunOutcome({ decision: 'failed', error: errMsg });
        onClose();
      }
    }
  };

  const handleApplyCandidate = async () => {
    if (reviewCandidates.length === 0 || busyAction) return;
    const toApply = reviewCandidates.filter((item) => item.include);
    const toDiscard = reviewCandidates.filter((item) => !item.include);
    if (toApply.length === 0) return;
    setErrorText(null);
    setBusyAction('apply');
    try {
      if (ctx.rpc && sessionId) {
        for (const item of toDiscard) {
          await ctx.rpc
            .call('ocrProject.discardTrainedFont', {
              sessionId,
              candidateId: item.result.candidateId,
            })
            .catch(() => undefined);
        }
      }

      const persistTrainedSamples =
        isAreaFocusMode || sharedMultiSamples !== null || reviewCandidates.length > 1;
      const areaLanguageUpdate =
        combineWithAreaOnApply &&
        reviewAreaApplySpec &&
        initialSourcePage &&
        initialTargetArea &&
        workspace.setAreaLanguage
          ? {
              pageId: initialSourcePage.id,
              areaId: initialTargetArea.id,
              language: reviewAreaApplySpec,
            }
          : undefined;

      let appliedIds: string[] = [];
      let batchError: unknown;
      if (workspace.applyTrainedFontBatch) {
        const outcome = await workspace.applyTrainedFontBatch({
          items: toApply.map((item) => ({
            fontId: item.fontId,
            candidateId: item.result.candidateId,
            ...(persistTrainedSamples && item.trainedSamples.length > 0
              ? { trainedSamples: item.trainedSamples }
              : {}),
          })),
          setAsDefault: setAsDefaultOnApply,
          ...(areaLanguageUpdate ? { areaLanguageUpdate } : {}),
        });
        appliedIds = outcome.appliedFontIds;
        batchError = outcome.error;
      } else {
        for (const item of toApply) {
          try {
            const ok = await workspace.applyTrainedFont({
              fontId: item.fontId,
              candidateId: item.result.candidateId,
              setAsDefault: setAsDefaultOnApply,
            });
            if (!mountedRef.current) return;
            if (!ok) {
              if (appliedIds.length > 0) {
                const appliedSet = new Set(appliedIds);
                setReviewCandidates((prev) =>
                  prev.filter((c) => c.include && !appliedSet.has(c.fontId)),
                );
              }
              return;
            }
            appliedIds.push(item.fontId);
            if (persistTrainedSamples && item.trainedSamples.length > 0) {
              workspace.updateFontSamples(
                item.fontId,
                (prev) => mergeAdditiveTrainingLines(prev, item.trainedSamples).merged,
                { label: t('ocrTraining.trainer.reviewApplyButton') },
              );
              await workspace.flushSync();
            }
          } catch (error) {
            batchError = error;
            break;
          }
        }
        if (batchError === undefined && areaLanguageUpdate && workspace.setAreaLanguage) {
          workspace.setAreaLanguage(
            areaLanguageUpdate.pageId,
            areaLanguageUpdate.areaId,
            areaLanguageUpdate.language,
          );
        }
      }

      if (!mountedRef.current) return;
      if (batchError !== undefined) {
        const appliedSet = new Set(appliedIds);
        if (appliedIds.length > 0) {
          const newlyApplied = toApply.filter((item) => appliedSet.has(item.fontId));
          setAppliedReviewItems((prev) => [...prev, ...newlyApplied]);
        }
        setReviewCandidates((prev) =>
          prev.filter((item) => item.include && !appliedSet.has(item.fontId)),
        );
        setErrorText(
          t('ocrTraining.trainer.errorApplyFailed', { reason: errorDetail(batchError) }),
        );
        return;
      }
      if (appliedIds.length === 0) return;

      const appliedSet = new Set(appliedIds);
      const appliedItems = [
        ...appliedReviewItems,
        ...toApply.filter((item) => appliedSet.has(item.fontId)),
      ];

      if (appliedItems.length === 1) {
        const only = appliedItems[0]!;
        const updatedFont = ctx.store
          .getState()
          .ocrState?.project.trainedFonts?.find((f) => f.id === only.fontId);
        storeActions.setStatusMessage(
          ctx.store,
          t('ocrTraining.trainer.statusApplied', {
            name: updatedFont?.name ?? only.fontName,
            iteration: updatedFont?.iteration ?? 1,
          }),
        );
      } else {
        storeActions.setStatusMessage(
          ctx.store,
          t('ocrTraining.trainer.statusAppliedMulti', {
            count: appliedItems.length,
            names: appliedItems.map((i) => i.fontName).join(', '),
          }),
        );
      }
      const primaryApplied = appliedItems[0];
      const appliedFontAfter = primaryApplied
        ? ctx.store
            .getState()
            .ocrState?.project.trainedFonts?.find((f) => f.id === primaryApplied.fontId)
        : undefined;
      reportRunOutcome({
        decision: 'kept',
        ...(primaryApplied
          ? {
              fontId: primaryApplied.fontId,
              fontName: primaryApplied.fontName,
              iteration: appliedFontAfter?.iteration ?? 1,
              beforeCer: primaryApplied.result.baselineCer,
              afterCer: primaryApplied.result.trainedCer,
              stepsRun: primaryApplied.result.stepsRun,
              sampleComparisons: (primaryApplied.result.evalSamples ?? []).slice(0, 5).map((s) => ({
                lineId: s.id,
                rawBefore: s.before,
                after: s.after,
                groundTruth: s.truth,
              })),
            }
          : {}),
      });
      setReviewCandidates([]);
      setAppliedReviewItems([]);
      onClose();
    } catch (error) {
      setErrorText(t('ocrTraining.trainer.errorApplyFailed', { reason: errorDetail(error) }));
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  };

  const handleDiscardCandidate = async (closeAfter = false) => {
    if (reviewCandidates.length === 0) {
      if (closeAfter) onClose();
      return;
    }
    const items = reviewCandidates;
    setReviewCandidates([]);
    setAppliedReviewItems([]);
    if (ctx.rpc && sessionId) {
      for (const item of items) {
        await ctx.rpc
          .call('ocrProject.discardTrainedFont', {
            sessionId,
            candidateId: item.result.candidateId,
          })
          .catch(() => undefined);
      }
    }
    const primaryDiscarded = items[0];
    const discardedFont = primaryDiscarded
      ? ctx.store
          .getState()
          .ocrState?.project.trainedFonts?.find((f) => f.id === primaryDiscarded.fontId)
      : undefined;
    reportRunOutcome({
      decision: 'discarded',
      ...(primaryDiscarded
        ? {
            fontId: primaryDiscarded.fontId,
            fontName: primaryDiscarded.fontName,
            iteration: (discardedFont?.iteration ?? 0) + 1,
            beforeCer: primaryDiscarded.result.baselineCer,
            afterCer: primaryDiscarded.result.trainedCer,
            stepsRun: primaryDiscarded.result.stepsRun,
            sampleComparisons: (primaryDiscarded.result.evalSamples ?? []).slice(0, 5).map((s) => ({
              lineId: s.id,
              rawBefore: s.before,
              after: s.after,
              groundTruth: s.truth,
            })),
          }
        : {}),
    });
    storeActions.setStatusMessage(ctx.store, t('ocrTraining.trainer.statusDiscarded'));
    if (closeAfter || autoStartRun) {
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

  const allTargetsNamed = trainingTargets.every((r) => r.fontNameInput.trim().length > 0);
  const canStartTraining =
    viewMode === 'setup' &&
    allTargetsNamed &&
    confirmedCount >= minRequiredLines &&
    !busyAction &&
    Boolean(ctx.rpc);

  const handleStartTrainingRef = useRef(handleStartTraining);
  useEffect(() => {
    handleStartTrainingRef.current = handleStartTraining;
  });

  // Auto-start training once when launched from an approved AI Font Training proposal.
  useEffect(() => {
    if (!autoStartRun || autoStartedRunRef.current) return;
    if (!canStartTraining || installedPacks.length === 0) return;
    autoStartedRunRef.current = true;
    void handleStartTrainingRef.current();
  }, [autoStartRun, canStartTraining, installedPacks.length]);

  const allReviewDegraded =
    reviewCandidates.length > 0 && reviewCandidates.every((item) => item.degraded);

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
              disabled: busyAction === 'apply' || selectedReviewCandidates.length === 0,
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

  const activeDisplayName = activeFont?.name ?? primaryTarget.row.fontNameInput.trim();
  const dialogTitle =
    viewMode === 'running'
      ? activePassBanner && activePassBanner.totalPasses > 1
        ? t('ocrTraining.trainer.progressTitleMulti', { count: activePassBanner.totalPasses })
        : t('ocrTraining.trainer.progressTitle', {
            name: activePassBanner?.fontName ?? activeDisplayName,
          })
      : viewMode === 'review'
        ? reviewCandidates.length > 1
          ? t('ocrTraining.trainer.reviewTitleMulti', { count: reviewCandidates.length })
          : t('ocrTraining.trainer.reviewTitle', {
              name: singleReviewItem?.fontName ?? activeDisplayName,
            })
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

  const renderTargetRow = (tgt: ResolvedTrainingTarget, idx: number) => {
    const isRow0 = idx === 0;
    const fontMenuIsOpen = openMenu?.rowKey === tgt.row.rowKey && openMenu.kind === 'font';
    const langMenuIsOpen = openMenu?.rowKey === tgt.row.rowKey && openMenu.kind === 'lang';
    const selectedLangOption = searchableLangOptions.find(
      (opt) => opt.code === tgt.workingBaseLanguage,
    ) ?? {
      code: tgt.workingBaseLanguage,
      label: formatOcrLanguageLabel(t, i18n, tgt.workingBaseLanguage),
      searchText: tgt.workingBaseLanguage.toLocaleLowerCase(),
      group: 'notInstalled' as const,
    };
    const optionPrefix = isRow0
      ? 'ocr-training-base-lang-option-'
      : `ocr-training-base-lang-option-${idx}-`;

    return (
      <div
        key={tgt.row.rowKey}
        className="mfbe-ocr-training-bar mfbe-ocr-training-target-row"
        data-testid={isRow0 ? undefined : `ocr-training-target-row-${idx}`}
      >
        <div className="mfbe-ocr-training-field">
          <span>{t('ocrTraining.trainer.fontSelectLabel')}</span>
          <div
            ref={(el) => {
              const k = `${tgt.row.rowKey}:font`;
              if (el) comboRefs.current.set(k, el);
              else comboRefs.current.delete(k);
            }}
            className="mfbe-ocr-combobox"
            onBlur={(event) => {
              const nextTarget = event.relatedTarget as Node | null;
              if (!nextTarget || !event.currentTarget.contains(nextTarget)) {
                const nextFontId = tgt.existingFont?.id ?? null;
                if (nextFontId !== tgt.row.seededFontId) {
                  if (tgt.existingFont) {
                    handleSelectExistingFont(tgt.row.rowKey, tgt.existingFont);
                  } else {
                    reconcileRowFontTransition(tgt.row.rowKey, tgt.row.seededFontId, null);
                    updateTargetRow(tgt.row.rowKey, (row) => ({
                      ...row,
                      startFromChoice: 'base',
                      seededFontId: null,
                    }));
                  }
                }
                setFontHighlightIndex(-1);
                setOpenMenu((prev) =>
                  prev?.rowKey === tgt.row.rowKey && prev.kind === 'font' ? null : prev,
                );
              }
            }}
          >
            <input
              type="text"
              role="combobox"
              aria-expanded={fontMenuIsOpen}
              aria-autocomplete="list"
              className={`mfbe-ocr-combobox-input${trainedFonts.length === 0 ? ' mfbe-ocr-combobox-input-full' : ''}`}
              value={tgt.row.fontNameInput}
              placeholder={t('ocrTraining.trainer.fontNamePlaceholder')}
              maxLength={80}
              disabled={busyAction !== null}
              data-testid={isRow0 ? 'ocr-training-font-input' : `ocr-training-font-input-${idx}`}
              {...tip(t('tip.ocrTraining.fontCombobox'))}
              onFocus={() => {
                if (trainedFonts.length > 0) {
                  const matchIdx = tgt.existingFont
                    ? trainedFonts.findIndex((f) => f.id === tgt.existingFont!.id)
                    : -1;
                  setFontHighlightIndex(matchIdx);
                  setOpenMenu({ rowKey: tgt.row.rowKey, kind: 'font' });
                }
              }}
              onChange={(event) => {
                const value = event.target.value;
                updateTargetRow(tgt.row.rowKey, (row) => ({
                  ...row,
                  fontNameTouched: true,
                  fontNameInput: value,
                }));
                clearValidationAndErrors();
                if (trainedFonts.length > 0) {
                  setFontHighlightIndex(-1);
                  setOpenMenu({ rowKey: tgt.row.rowKey, kind: 'font' });
                }
              }}
              onKeyDown={(event) => {
                if (event.key === 'Escape' && fontMenuIsOpen) {
                  event.preventDefault();
                  event.stopPropagation();
                  setFontHighlightIndex(-1);
                  setOpenMenu(null);
                } else if (event.key === 'ArrowDown' && trainedFonts.length > 0) {
                  event.preventDefault();
                  setOpenMenu({ rowKey: tgt.row.rowKey, kind: 'font' });
                  setFontHighlightIndex((prev) =>
                    !fontMenuIsOpen || prev < 0 ? 0 : (prev + 1) % trainedFonts.length,
                  );
                } else if (event.key === 'ArrowUp' && trainedFonts.length > 0) {
                  event.preventDefault();
                  setOpenMenu({ rowKey: tgt.row.rowKey, kind: 'font' });
                  setFontHighlightIndex((prev) =>
                    !fontMenuIsOpen || prev < 0
                      ? trainedFonts.length - 1
                      : (prev - 1 + trainedFonts.length) % trainedFonts.length,
                  );
                } else if (event.key === 'Enter' && fontMenuIsOpen && trainedFonts.length > 0) {
                  event.preventDefault();
                  event.stopPropagation();
                  const chosen =
                    fontHighlightIndex >= 0 ? trainedFonts[fontHighlightIndex] : undefined;
                  if (chosen) {
                    handleSelectExistingFont(tgt.row.rowKey, chosen);
                  } else if (tgt.existingFont) {
                    if (tgt.existingFont.id !== tgt.row.seededFontId) {
                      handleSelectExistingFont(tgt.row.rowKey, tgt.existingFont);
                    } else {
                      setFontHighlightIndex(-1);
                      setOpenMenu(null);
                    }
                  } else {
                    if (tgt.row.seededFontId !== null) {
                      reconcileRowFontTransition(tgt.row.rowKey, tgt.row.seededFontId, null);
                      updateTargetRow(tgt.row.rowKey, (row) => ({
                        ...row,
                        startFromChoice: 'base',
                        seededFontId: null,
                      }));
                    }
                    setFontHighlightIndex(-1);
                    setOpenMenu(null);
                  }
                }
              }}
            />
            {trainedFonts.length > 0 ? (
              <button
                type="button"
                className="mfbe-ocr-combobox-toggle"
                disabled={busyAction !== null}
                aria-label={t('ocrTraining.trainer.fontDropdownAria')}
                data-testid={
                  isRow0 ? 'ocr-training-font-dropdown' : `ocr-training-font-dropdown-${idx}`
                }
                {...tip(t('tip.ocrTraining.fontDropdownToggle'))}
                onClick={() => {
                  const matchIdx = tgt.existingFont
                    ? trainedFonts.findIndex((f) => f.id === tgt.existingFont!.id)
                    : -1;
                  setFontHighlightIndex(matchIdx);
                  setOpenMenu((prev) =>
                    prev?.rowKey === tgt.row.rowKey && prev.kind === 'font'
                      ? null
                      : { rowKey: tgt.row.rowKey, kind: 'font' },
                  );
                }}
              >
                {'\u25BE'}
              </button>
            ) : null}
            {fontMenuIsOpen && trainedFonts.length > 0 ? (
              <div
                className="mfbe-ocr-combobox-menu"
                role="listbox"
                aria-label={t('ocrTraining.trainer.fontDropdownAria')}
                data-testid={isRow0 ? 'ocr-training-font-menu' : `ocr-training-font-menu-${idx}`}
              >
                {trainedFonts.map((font, fontIdx) => (
                  <button
                    key={font.id}
                    type="button"
                    role="option"
                    aria-selected={tgt.existingFont?.id === font.id}
                    className={`mfbe-ocr-combobox-option${fontIdx === fontHighlightIndex ? ' mfbe-ocr-combobox-option-active' : ''}`}
                    data-testid={
                      isRow0
                        ? `ocr-training-font-option-${font.id}`
                        : `ocr-training-font-option-${idx}-${font.id}`
                    }
                    {...tip(t('tip.ocrTraining.fontSelect'))}
                    onMouseDown={(event) => {
                      event.preventDefault();
                      handleSelectExistingFont(tgt.row.rowKey, font);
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

        {tgt.isDraft && tgt.row.fontNameInput.trim().length > 0 ? (
          <span
            className="mfbe-ocr-training-draft-pill"
            data-testid={isRow0 ? 'ocr-training-draft-badge' : `ocr-training-draft-badge-${idx}`}
          >
            {t('ocrTraining.trainer.newFontDraftBadge')}
          </span>
        ) : null}

        <div className="mfbe-ocr-training-field">
          <span>{t('ocrTraining.trainer.baseLangLabel')}</span>
          <div
            ref={(el) => {
              const k = `${tgt.row.rowKey}:lang`;
              if (el) comboRefs.current.set(k, el);
              else comboRefs.current.delete(k);
            }}
            className="mfbe-ocr-combobox"
            onBlur={(event) => {
              const nextTarget = event.relatedTarget as Node | null;
              if (!nextTarget || !event.currentTarget.contains(nextTarget)) {
                setOpenMenu((prev) => {
                  if (prev?.rowKey === tgt.row.rowKey && prev.kind === 'lang') {
                    setLangQuery('');
                    return null;
                  }
                  return prev;
                });
              }
            }}
          >
            <input
              type="text"
              role="combobox"
              aria-expanded={langMenuIsOpen}
              aria-autocomplete="list"
              className="mfbe-ocr-combobox-input"
              value={langMenuIsOpen ? langQuery : selectedLangOption.label}
              placeholder={t('ocrTraining.trainer.langSearchPlaceholder')}
              disabled={busyAction !== null}
              data-testid={
                isRow0 ? 'ocr-training-base-lang-input' : `ocr-training-base-lang-input-${idx}`
              }
              data-selected-code={tgt.workingBaseLanguage}
              {...tip(t('tip.ocrTraining.langSearch'))}
              onFocus={() => {
                setOpenMenu({ rowKey: tgt.row.rowKey, kind: 'lang' });
                setLangQuery('');
                setLangHighlightIndex(0);
              }}
              onChange={(event) => {
                setLangQuery(event.target.value);
                setOpenMenu({ rowKey: tgt.row.rowKey, kind: 'lang' });
                setLangHighlightIndex(0);
              }}
              onKeyDown={(event) => {
                if (event.key === 'ArrowDown') {
                  event.preventDefault();
                  setOpenMenu({ rowKey: tgt.row.rowKey, kind: 'lang' });
                  setLangHighlightIndex((prev) =>
                    filteredLangOptions.length === 0 ? 0 : (prev + 1) % filteredLangOptions.length,
                  );
                } else if (event.key === 'ArrowUp') {
                  event.preventDefault();
                  setOpenMenu({ rowKey: tgt.row.rowKey, kind: 'lang' });
                  setLangHighlightIndex((prev) =>
                    filteredLangOptions.length === 0
                      ? 0
                      : (prev - 1 + filteredLangOptions.length) % filteredLangOptions.length,
                  );
                } else if (event.key === 'Enter' && langMenuIsOpen) {
                  event.preventDefault();
                  event.stopPropagation();
                  const chosen = filteredLangOptions[langHighlightIndex];
                  if (chosen) handleSelectBaseLanguage(tgt.row.rowKey, chosen.code);
                } else if (event.key === 'Escape' && langMenuIsOpen) {
                  event.preventDefault();
                  event.stopPropagation();
                  setOpenMenu(null);
                  setLangQuery('');
                }
              }}
            />
            <button
              type="button"
              className="mfbe-ocr-combobox-toggle"
              disabled={busyAction !== null}
              aria-label={t('ocrTraining.trainer.langDropdownAria')}
              data-testid={
                isRow0 ? 'ocr-training-base-lang-toggle' : `ocr-training-base-lang-toggle-${idx}`
              }
              {...tip(t('tip.ocrTraining.newFontBaseLang'))}
              onClick={() => {
                setOpenMenu((prev) => {
                  if (prev?.rowKey === tgt.row.rowKey && prev.kind === 'lang') {
                    setLangQuery('');
                    return null;
                  }
                  setLangQuery('');
                  setLangHighlightIndex(0);
                  return { rowKey: tgt.row.rowKey, kind: 'lang' };
                });
              }}
            >
              {'\u25BE'}
            </button>
            {langMenuIsOpen ? (
              <div
                className="mfbe-ocr-combobox-menu"
                role="listbox"
                aria-label={t('ocrTraining.trainer.langDropdownAria')}
                data-testid={
                  isRow0 ? 'ocr-training-base-lang-menu' : `ocr-training-base-lang-menu-${idx}`
                }
              >
                <OcrTrainingLanguageMenuList
                  options={filteredLangOptions}
                  selectedCode={tgt.workingBaseLanguage}
                  highlightIndex={langHighlightIndex}
                  optionTestIdPrefix={optionPrefix}
                  onSelect={(code) => handleSelectBaseLanguage(tgt.row.rowKey, code)}
                />
              </div>
            ) : null}
          </div>
        </div>

        {isMultiTarget && tgt.existingFont?.hasModel && tgt.existingFont.iteration > 0 ? (
          <select
            className="mfbe-ocr-training-select"
            value={tgt.effectiveStartFrom}
            disabled={busyAction !== null}
            data-testid={`ocr-training-target-start-from-${idx}`}
            {...tip(t('tip.ocrTraining.targetStartFrom'))}
            onChange={(event) => {
              const val = event.target.value as 'base' | 'previous';
              updateTargetRow(tgt.row.rowKey, (row) => ({ ...row, startFromChoice: val }));
              clearValidationAndErrors();
            }}
          >
            <option value="base">
              {t('ocrTraining.trainer.targetBaseShort', { base: tgt.workingBaseLanguage })}
            </option>
            <option value="previous">
              {t('ocrTraining.trainer.targetContinueShort', {
                iteration: tgt.existingFont.iteration,
              })}
            </option>
          </select>
        ) : null}

        {isRow0 &&
        !isMultiTarget &&
        isDraftNewFont &&
        trainedFonts.length > 0 &&
        !isAreaFocusMode ? (
          <label className="mfbe-ocr-training-field">
            <span>{t('ocrTraining.trainer.forkLinesLabel')}</span>
            <select
              className="mfbe-ocr-training-select"
              value={forkFromFontId}
              disabled={busyAction !== null}
              data-testid="ocr-training-fork-select"
              {...tip(t('tip.ocrTraining.forkLines'))}
              onChange={(event) => {
                setForkFromFontId(event.target.value);
                clearValidationAndErrors();
              }}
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

        {isRow0 && !isMultiTarget && activeFont?.hasModel ? (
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

        {isMultiTarget ? (
          <button
            type="button"
            className="mfbe-ocr-tb-btn mfbe-ocr-tb-btn-compact mfbe-ocr-tb-btn-danger"
            disabled={busyAction !== null}
            data-testid={`ocr-training-remove-target-${idx}`}
            {...tip(t('tip.ocrTraining.removeTargetLang'))}
            onClick={() => handleRemoveTarget(tgt.row.rowKey)}
          >
            {t('ocrTraining.trainer.removeTargetButton')}
          </button>
        ) : null}

        {idx === resolvedTargets.length - 1 &&
        resolvedTargets.length < MAX_MULTI_LANGUAGE_TOKENS ? (
          <button
            type="button"
            className="mfbe-ocr-tb-btn mfbe-ocr-tb-btn-compact"
            disabled={busyAction !== null}
            data-testid="ocr-training-add-lang-btn"
            {...tip(t('tip.ocrTraining.addTargetLang'))}
            onClick={() => {
              handleAddTargetLanguage();
            }}
          >
            {t('ocrTraining.trainer.addLanguageButton')}
          </button>
        ) : null}
      </div>
    );
  };

  return (
    <Dialog
      title={dialogTitle}
      buttons={buttons}
      defaultButtonId={viewMode === 'review' && allReviewDegraded ? 'discard' : null}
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
            {activePassBanner && activePassBanner.totalPasses > 1 ? (
              <div
                className="mfbe-ocr-training-pass-badge"
                data-testid="ocr-training-progress-pass"
              >
                {t('ocrTraining.trainer.progressPassBadge', {
                  pass: activePassBanner.passIndex,
                  total: activePassBanner.totalPasses,
                  name: activePassBanner.fontName,
                  base: activePassBanner.baseLanguage,
                })}
              </div>
            ) : null}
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
        ) : viewMode === 'review' && reviewCandidates.length > 0 ? (
          <div className="mfbe-ocr-training-progress-box" data-testid="ocr-font-training-review">
            {singleReviewItem ? (
              <>
                <div className="mfbe-ocr-training-metrics-grid">
                  <div className="mfbe-ocr-training-metric-card">
                    <span className="mfbe-ocr-training-metric-label">
                      {t('ocrTraining.trainer.reviewBaselineLabel')}
                    </span>
                    <span
                      className="mfbe-ocr-training-metric-value"
                      data-testid="ocr-training-review-baseline-cer"
                    >
                      {formatCerPercent(singleReviewItem.result.baselineCer)}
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
                      {formatCerPercent(singleReviewItem.result.trainedCer)}
                    </span>
                  </div>
                </div>

                <div className="mfbe-ocr-muted-hint" data-testid="ocr-training-review-stats">
                  {t('ocrTraining.trainer.reviewStatsSummary', {
                    steps: singleReviewItem.result.stepsRun,
                    train: singleReviewItem.result.trainLines,
                    eval: singleReviewItem.result.evalLines,
                  })}
                </div>

                {formatStyleCalibrationSummary(singleReviewItem.result.styleCalibration) ? (
                  <div
                    className="mfbe-ocr-add-notice"
                    data-testid="ocr-training-review-calibration"
                  >
                    {formatStyleCalibrationSummary(singleReviewItem.result.styleCalibration)}
                  </div>
                ) : null}

                {singleReviewItem.result.stoppedEarly ? (
                  <div
                    className="mfbe-ocr-add-notice"
                    data-testid="ocr-training-review-stopped-early"
                  >
                    {t('ocrTraining.trainer.reviewStoppedEarly')}
                  </div>
                ) : null}

                {singleReviewItem.degraded ? (
                  <div
                    className="mfbe-ocr-inline-error"
                    role="alert"
                    data-testid="ocr-training-review-degraded-warning"
                  >
                    {t('ocrTraining.trainer.reviewDegradedWarning', {
                      baseline: formatCerPercent(singleReviewItem.result.baselineCer),
                      trained: formatCerPercent(singleReviewItem.result.trainedCer),
                    })}
                  </div>
                ) : (
                  <div className="mfbe-ocr-add-notice" data-testid="ocr-training-review-improved">
                    {t('ocrTraining.trainer.reviewImprovedSummary', {
                      baseline: formatCerPercent(singleReviewItem.result.baselineCer),
                      trained: formatCerPercent(singleReviewItem.result.trainedCer),
                    })}
                  </div>
                )}

                {singleReviewItem.result.evalSamples.length > 0 ? (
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
                        {singleReviewItem.result.evalSamples.map((sample) => (
                          <tr
                            key={sample.id}
                            data-testid={`ocr-training-review-sample-${sample.id}`}
                          >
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
              </>
            ) : (
              <div className="mfbe-ocr-training-review-cards">
                {reviewCandidates.map((item) => (
                  <div
                    key={item.fontId}
                    className="mfbe-ocr-training-review-card"
                    data-testid={`ocr-training-review-card-${item.fontId}`}
                  >
                    <label className="mfbe-ocr-training-radio-label mfbe-ocr-training-review-card-head">
                      <input
                        type="checkbox"
                        checked={item.include}
                        disabled={busyAction === 'apply'}
                        data-testid={`ocr-training-review-include-${item.fontId}`}
                        {...tip(t('tip.ocrTraining.reviewIncludeFont'))}
                        onChange={(event) => {
                          const checked = event.target.checked;
                          setReviewCandidates((prev) =>
                            prev.map((c) =>
                              c.fontId === item.fontId ? { ...c, include: checked } : c,
                            ),
                          );
                        }}
                      />
                      <span>
                        {t('ocrTraining.trainer.reviewIncludeFontLabel', {
                          name: item.fontName,
                          base: item.baseLanguage,
                        })}
                      </span>
                    </label>

                    <div className="mfbe-ocr-training-metrics-grid">
                      <div className="mfbe-ocr-training-metric-card">
                        <span className="mfbe-ocr-training-metric-label">
                          {t('ocrTraining.trainer.reviewBaselineLabel')}
                        </span>
                        <span className="mfbe-ocr-training-metric-value">
                          {formatCerPercent(item.result.baselineCer)}
                        </span>
                      </div>
                      <div className="mfbe-ocr-training-metric-card">
                        <span className="mfbe-ocr-training-metric-label">
                          {t('ocrTraining.trainer.reviewTrainedLabel')}
                        </span>
                        <span className="mfbe-ocr-training-metric-value">
                          {formatCerPercent(item.result.trainedCer)}
                        </span>
                      </div>
                    </div>

                    <div className="mfbe-ocr-muted-hint">
                      {t('ocrTraining.trainer.reviewStatsSummary', {
                        steps: item.result.stepsRun,
                        train: item.result.trainLines,
                        eval: item.result.evalLines,
                      })}
                    </div>

                    {formatStyleCalibrationSummary(item.result.styleCalibration) ? (
                      <div
                        className="mfbe-ocr-add-notice"
                        data-testid={`ocr-training-review-calibration-${item.fontId}`}
                      >
                        {formatStyleCalibrationSummary(item.result.styleCalibration)}
                      </div>
                    ) : null}

                    {item.result.stoppedEarly ? (
                      <div
                        className="mfbe-ocr-add-notice"
                        data-testid={`ocr-training-review-stopped-early-${item.fontId}`}
                      >
                        {t('ocrTraining.trainer.reviewStoppedEarly')}
                      </div>
                    ) : null}

                    {item.degraded ? (
                      <div className="mfbe-ocr-inline-error" role="alert">
                        {t('ocrTraining.trainer.reviewDegradedWarning', {
                          baseline: formatCerPercent(item.result.baselineCer),
                          trained: formatCerPercent(item.result.trainedCer),
                        })}
                      </div>
                    ) : (
                      <div className="mfbe-ocr-add-notice">
                        {t('ocrTraining.trainer.reviewImprovedSummary', {
                          baseline: formatCerPercent(item.result.baselineCer),
                          trained: formatCerPercent(item.result.trainedCer),
                        })}
                      </div>
                    )}

                    {item.result.evalSamples.length > 0 ? (
                      <div className="mfbe-ocr-training-table-wrap">
                        <table className="mfbe-ocr-training-table">
                          <thead>
                            <tr>
                              <th>{t('ocrTraining.trainer.reviewColTruth')}</th>
                              <th>{t('ocrTraining.trainer.reviewColBefore')}</th>
                              <th>{t('ocrTraining.trainer.reviewColAfter')}</th>
                            </tr>
                          </thead>
                          <tbody>
                            {item.result.evalSamples.map((sample) => (
                              <tr key={sample.id}>
                                <td>{sample.truth}</td>
                                <td>{sample.before}</td>
                                <td>{sample.after}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    ) : null}
                  </div>
                ))}
              </div>
            )}

            {reviewAreaApplySpec ? (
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
                  {isMultiLanguageSpec(reviewAreaApplySpec)
                    ? t('ocrTraining.trainer.reviewCombineAreaLabel', {
                        combined: formatLanguageSpecDisplay(project, reviewAreaApplySpec).label,
                      })
                    : t('ocrTraining.trainer.reviewApplyAreaLabel', {
                        spec: formatLanguageSpecDisplay(project, reviewAreaApplySpec).label,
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
                {hasExplicitProjectDefault
                  ? t('ocrTraining.trainer.reviewSetDefaultLabel', {
                      name: reviewDefaultDisplayName,
                    })
                  : t('ocrTraining.trainer.reviewSetDefaultAutoLabel', {
                      name: reviewDefaultDisplayName,
                    })}
              </span>
            </label>
          </div>
        ) : (
          <>
            {/* 1..4 Editable Project Font + Searchable Base Language Target Rows */}
            <div className="mfbe-ocr-training-targets" data-testid="ocr-training-targets">
              {resolvedTargets.map((tgt, idx) => renderTargetRow(tgt, idx))}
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
                      className="mfbe-ocr-training-select"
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
                      className="mfbe-ocr-training-select"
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
              {/* Readiness & Validate bar */}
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

              {/* Live or server-validated cross-script / unsupported-character warning banner */}
              {bannerUnsupportedChars.length > 0 ? (
                <div
                  className="mfbe-ocr-training-warning mfbe-ocr-training-warning-row"
                  role="alert"
                  data-testid="ocr-training-unsupported-warning"
                >
                  <span>
                    {serverUnsupportedChars.length > 0
                      ? t('ocrTraining.trainer.unsupportedCharsWarning', {
                          base: validationResult?.baseLanguage || workingBaseLanguage,
                          chars: bannerUnsupportedChars.join(' '),
                        })
                      : bannerSuggestedLang
                        ? t('ocrTraining.trainer.liveCrossScriptWarning', {
                            bases: activeTargetBaseLanguages.join(' + '),
                            chars: bannerUnsupportedChars.join(' '),
                            language: formatLangCodeLabel(bannerSuggestedLang),
                          })
                        : t('ocrTraining.trainer.liveCrossScriptWarningNoSuggest', {
                            bases: activeTargetBaseLanguages.join(' + '),
                            chars: bannerUnsupportedChars.join(' '),
                          })}
                  </span>
                  {extractBulletGlyphs(bannerUnsupportedChars).length > 0 ? (
                    <div
                      className="mfbe-ocr-training-bullet-hint"
                      data-testid="ocr-training-bullet-hint"
                    >
                      {t('ocrTraining.trainer.unsupportedBulletHint', {
                        chars: extractBulletGlyphs(bannerUnsupportedChars).join(' '),
                      })}
                    </div>
                  ) : null}
                  <div className="mfbe-ocr-training-warning-actions">
                    {canAddSuggestedLang && bannerSuggestedLang ? (
                      <button
                        type="button"
                        className="mfbe-ocr-tb-btn mfbe-ocr-tb-btn-compact"
                        disabled={busyAction !== null}
                        data-testid="ocr-training-banner-add-lang"
                        {...tip(t('tip.ocrTraining.addSuggestedLang'))}
                        onClick={() => {
                          handleAddTargetLanguage(bannerSuggestedLang);
                        }}
                      >
                        {t('ocrTraining.trainer.addLanguageActionButton', {
                          language: formatLangCodeLabel(bannerSuggestedLang),
                        })}
                      </button>
                    ) : null}
                    {bannerSuggestedLang && !isMultiTarget ? (
                      <button
                        type="button"
                        className="mfbe-ocr-tb-btn mfbe-ocr-tb-btn-compact"
                        disabled={busyAction !== null}
                        data-testid="ocr-training-banner-switch-lang"
                        {...tip(t('tip.ocrTraining.switchBaseLang'))}
                        onClick={() => {
                          const preferredIds =
                            unsupportedByLineId.size > 0
                              ? new Set(unsupportedByLineId.keys())
                              : liveUnmatchedSummary
                                ? new Set(liveUnmatchedSummary.lineIds)
                                : undefined;
                          handleSelectBaseLanguage(primaryTarget.row.rowKey, bannerSuggestedLang, {
                            preserveEditedLines: true,
                            ...(preferredIds ? { preferConfirmedLineIds: preferredIds } : {}),
                          });
                        }}
                      >
                        {t('ocrTraining.trainer.switchBaseLanguageButton', {
                          language: formatLangCodeLabel(bannerSuggestedLang),
                        })}
                      </button>
                    ) : null}
                  </div>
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
                    const route = lineRoutingById.get(line.id);
                    const serverBadChars = unsupportedByLineId.get(line.id) ?? null;
                    const liveBadChars =
                      route?.kind === 'unmatchedScript' && line.status === 'confirmed'
                        ? route.offendingChars
                        : null;
                    const lineBadChars = serverBadChars ?? liveBadChars;
                    const lineServerBase =
                      unsupportedBaseByLineId.get(line.id) ||
                      validationResult?.baseLanguage ||
                      workingBaseLanguage;
                    const lineSuggested = serverBadChars
                      ? suggestLanguageForUnsupportedChars(
                          serverBadChars,
                          lineServerBase,
                          installedPacks,
                          knownPacks,
                          enabledLanguages,
                        )
                      : route?.kind === 'unmatchedScript'
                        ? route.suggestedCode
                        : null;
                    const canAddLineSuggested = Boolean(
                      lineSuggested &&
                      resolvedTargets.length < MAX_MULTI_LANGUAGE_TOKENS &&
                      !activeTargetBaseLanguages.some(
                        (b) => b.toLowerCase() === lineSuggested.toLowerCase(),
                      ),
                    );
                    const statusLabel =
                      line.status === 'confirmed'
                        ? t('ocrTraining.trainer.lineStatusConfirmed')
                        : line.status === 'excluded'
                          ? t('ocrTraining.trainer.lineStatusExcluded')
                          : t('ocrTraining.trainer.lineStatusPending');
                    const lineImageFontId = resolveLineImageFontId(
                      line,
                      isAreaFocusMode ? extractStorageFontId : workingFontId,
                    );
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
                            {isMultiTarget && route?.kind === 'matched' ? (
                              <span
                                className="mfbe-ocr-badge mfbe-ocr-training-route-chip"
                                data-testid={`ocr-training-line-route-${line.id}`}
                                {...tip(
                                  t('tip.ocrTraining.lineRouteBadge', { base: route.baseLanguage }),
                                )}
                              >
                                {route.baseLanguage}
                              </span>
                            ) : null}
                            {line.manualCrop ? (
                              <span className="mfbe-ocr-badge">
                                {t('ocrTraining.trainer.lineManualBadge')}
                              </span>
                            ) : null}
                          </div>
                          <div className="mfbe-ocr-training-line-actions">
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
                              lineImageFontId,
                              line.id,
                              cropRevByLine[line.id],
                            )}
                            alt={t('ocrTraining.trainer.lineImageAlt', { index: idx + 1 })}
                            draggable={false}
                            data-testid={`ocr-training-line-img-${line.id}`}
                          />
                        </div>

                        <OcrVerificationRichEditor
                          ref={(handle) => {
                            if (handle) lineInputRefs.current.set(line.id, handle);
                            else lineInputRefs.current.delete(line.id);
                          }}
                          mode="training"
                          text={line.text}
                          styles={line.styles ?? []}
                          disabled={busyAction !== null}
                          placeholder={t('ocrTraining.trainer.lineInputPlaceholder')}
                          testId={`ocr-training-line-input-${line.id}`}
                          toolbarTestIdPrefix={`ocr-training-line-style-${line.id}`}
                          ariaLabel={t('ocrTraining.trainer.lineInputPlaceholder')}
                          tooltip={t('tip.ocrTraining.lineTextInput')}
                          onChange={(nextText, nextStyles) =>
                            handleLineTextChange(line.id, nextText, nextStyles)
                          }
                          onEnterConfirm={() => handleConfirmLineAndAdvance(line.id, true)}
                        />

                        {line.rawOcrText && line.rawOcrText !== line.text ? (
                          <span className="mfbe-ocr-training-line-raw">
                            {t('ocrTraining.trainer.lineRawOcrRef', { text: line.rawOcrText })}
                          </span>
                        ) : null}

                        {route?.kind === 'mixedLine' ? (
                          <div
                            className="mfbe-ocr-training-line-warn"
                            role="status"
                            data-testid={`ocr-training-line-mixed-${line.id}`}
                          >
                            <span>
                              {t('ocrTraining.trainer.lineMixedScriptHint', {
                                scripts: route.scripts.map((s) => t(scriptNameKey(s))).join(' + '),
                              })}
                            </span>
                          </div>
                        ) : lineBadChars ? (
                          <div
                            className="mfbe-ocr-training-line-warn"
                            role="status"
                            data-testid={`ocr-training-line-unsupported-${line.id}`}
                          >
                            <span>
                              {t('ocrTraining.trainer.lineUnsupportedCharsHint', {
                                base: serverBadChars
                                  ? lineServerBase
                                  : activeTargetBaseLanguages.join(' + '),
                                chars: lineBadChars.join(' '),
                              })}
                              {extractBulletGlyphs(lineBadChars).length > 0
                                ? ` ${t('ocrTraining.trainer.unsupportedBulletHint', {
                                    chars: extractBulletGlyphs(lineBadChars).join(' '),
                                  })}`
                                : ''}
                            </span>
                            <div className="mfbe-ocr-training-warning-actions">
                              {canAddLineSuggested && lineSuggested ? (
                                <button
                                  type="button"
                                  className="mfbe-ocr-tb-btn mfbe-ocr-tb-btn-compact"
                                  disabled={busyAction !== null}
                                  data-testid={`ocr-training-line-add-lang-${line.id}`}
                                  {...tip(t('tip.ocrTraining.addSuggestedLang'))}
                                  onClick={() => {
                                    handleAddTargetLanguage(lineSuggested);
                                  }}
                                >
                                  {t('ocrTraining.trainer.addLanguageActionButton', {
                                    language: formatLangCodeLabel(lineSuggested),
                                  })}
                                </button>
                              ) : null}
                              {lineSuggested && !isMultiTarget ? (
                                <button
                                  type="button"
                                  className="mfbe-ocr-tb-btn mfbe-ocr-tb-btn-compact"
                                  disabled={busyAction !== null}
                                  data-testid={`ocr-training-line-switch-lang-${line.id}`}
                                  {...tip(t('tip.ocrTraining.switchBaseLang'))}
                                  onClick={() =>
                                    handleSelectBaseLanguage(
                                      primaryTarget.row.rowKey,
                                      lineSuggested,
                                      {
                                        preserveEditedLines: true,
                                        preferConfirmedLineIds: new Set([line.id]),
                                      },
                                    )
                                  }
                                >
                                  {t('ocrTraining.trainer.switchBaseLanguageButton', {
                                    language: formatLangCodeLabel(lineSuggested),
                                  })}
                                </button>
                              ) : null}
                            </div>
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
                    className="mfbe-ocr-training-select"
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

                {!isMultiTarget ? (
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
                        onChange={() => {
                          updateTargetRow(primaryTarget.row.rowKey, (row) => ({
                            ...row,
                            startFromChoice: 'base',
                          }));
                          clearValidationAndErrors();
                        }}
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
                        onChange={() => {
                          updateTargetRow(primaryTarget.row.rowKey, (row) => ({
                            ...row,
                            startFromChoice: 'previous',
                          }));
                          clearValidationAndErrors();
                        }}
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
                ) : null}
              </div>

              {/* Iteration History Table */}
              {!isMultiTarget && activeFont && activeFont.history.length > 0 ? (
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
