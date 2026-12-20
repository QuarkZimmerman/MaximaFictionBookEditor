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
  computeTrainingHoldoutSplit,
  countConfirmedTrainingLines,
  formatCerPercent,
  formatTrainingDuration,
  generateManualLineId,
  MIN_TRAINING_CONFIRMED_LINES,
  RECOMMENDED_TRAINING_CONFIRMED_LINES,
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
    name: string;
    baseLanguage: string;
    forkFromFontId?: string;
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

export function OcrFontTrainingDialog({
  ctx,
  workspace,
  initialFontId,
  initialPageId,
  initialAreaId,
  onClose,
}: OcrFontTrainingDialogProps) {
  const { t, i18n } = useTranslation();
  const ocrState = useAppState((s) => s.ocrState, ctx.store);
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

  const defaultBaseLanguage = useMemo(() => {
    if (trainablePacks.length > 0) return trainablePacks[0]!.code;
    if (installedPacks.length > 0) return installedPacks[0]!.code;
    return 'eng';
  }, [installedPacks, trainablePacks]);

  const [selectedFontId, setSelectedFontId] = useState<string>(() => {
    if (initialFontId && trainedFonts.some((f) => f.id === initialFontId)) {
      return initialFontId;
    }
    return trainedFonts[0]?.id ?? '';
  });

  // Resolve effective active font (fallback to first font if current ID was removed via undo/etc.).
  const activeFont = useMemo(
    () => trainedFonts.find((f) => f.id === selectedFontId) ?? trainedFonts[0] ?? null,
    [selectedFontId, trainedFonts],
  );

  const [creatingFont, setCreatingFont] = useState<boolean>(() => trainedFonts.length === 0);
  const [newFontName, setNewFontName] = useState('');
  const [newFontBaseLangChoice, setNewFontBaseLang] = useState<string>('');
  const [forkFromFontId, setForkFromFontId] = useState<string>('');
  const [createNameTouched, setCreateNameTouched] = useState(false);

  const effectiveNewFontBaseLang = newFontBaseLangChoice || defaultBaseLanguage;

  const nonIgnoredPages = useMemo(() => {
    const filtered = pages.filter((p) => !p.ignored);
    return filtered.length > 0 ? filtered : pages;
  }, [pages]);

  const [sourcePageId, setSourcePageId] = useState<string>(() => {
    if (initialPageId && pages.some((p) => p.id === initialPageId)) return initialPageId;
    if (ocrState?.activePageId && pages.some((p) => p.id === ocrState.activePageId)) {
      return ocrState.activePageId;
    }
    return nonIgnoredPages[0]?.id ?? '';
  });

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
  const [preset, setPreset] = useState<OcrTrainingPreset>('standard');
  const [startFromChoice, setStartFromChoice] = useState<'base' | 'previous'>(() =>
    activeFont?.hasModel && activeFont.iteration > 0 ? 'previous' : 'base',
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

  const effectiveStartFrom: 'base' | 'previous' =
    activeFont?.hasModel && activeFont.iteration > 0 ? startFromChoice : 'base';

  const samples = useMemo(() => activeFont?.samples ?? [], [activeFont?.samples]);
  const confirmedCount = useMemo(() => countConfirmedTrainingLines(samples), [samples]);
  const pendingCount = useMemo(
    () => samples.filter((line) => line.status === 'pending').length,
    [samples],
  );
  const excludedCount = useMemo(
    () => samples.filter((line) => line.status === 'excluded').length,
    [samples],
  );
  const holdoutSplit = useMemo(() => computeTrainingHoldoutSplit(confirmedCount), [confirmedCount]);

  const visibleSamples = useMemo(() => {
    if (filter === 'all') return samples;
    return samples.filter((line) => line.status === filter);
  }, [filter, samples]);

  const createNameError = validateProjectFontName(newFontName, trainedFonts);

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

  const handleSelectFont = (fontId: string) => {
    setSelectedFontId(fontId);
    setCreatingFont(false);
    setValidationResult(null);
    setErrorText(null);
    setOpenCropLineId(null);
    setCropDraft(null);
    const chosen = trainedFonts.find((f) => f.id === fontId);
    setStartFromChoice(chosen?.hasModel && chosen.iteration > 0 ? 'previous' : 'base');
  };

  const handleCreateFont = async () => {
    setCreateNameTouched(true);
    if (createNameError) return;
    setErrorText(null);
    setBusyAction('create');
    try {
      const created = await workspace.createFont({
        name: newFontName.trim(),
        baseLanguage: effectiveNewFontBaseLang,
        ...(forkFromFontId ? { forkFromFontId } : {}),
      });
      if (!created) return;
      setSelectedFontId(created.id);
      setCreatingFont(false);
      setNewFontName('');
      setForkFromFontId('');
      setCreateNameTouched(false);
      setValidationResult(null);
      setStartFromChoice('base');
    } catch (error) {
      setErrorText(
        t(
          forkFromFontId
            ? 'ocrTraining.trainer.errorForkFailed'
            : 'ocrTraining.trainer.errorCreateFailed',
          { reason: errorDetail(error) },
        ),
      );
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  };

  const handleExtractLines = async () => {
    const rpc = ctx.rpc;
    if (!rpc || !activeFont || !selectedSourcePage || busyAction) return;
    const targets =
      effectiveSourceAreaId === '__all__'
        ? sourceTextAreas.map((area) => ({ pageId: selectedSourcePage.id, areaId: area.id }))
        : [{ pageId: selectedSourcePage.id, areaId: effectiveSourceAreaId }];
    if (targets.length === 0) return;

    setErrorText(null);
    setBusyAction('extract');
    try {
      await workspace.flushSync();
      const res = await rpc.runJob('ocrProject.extractTrainingLines', {
        sessionId,
        fontId: activeFont.id,
        targets,
        prefillRawOcr: true,
      });
      const extracted = res.lines ?? [];
      if (extracted.length > 0) {
        let firstNewId: string | null = null;
        workspace.updateFontSamples(
          activeFont.id,
          (prev) => {
            const existingIds = new Set(prev.map((l) => l.id));
            const next = [...prev];
            for (const line of extracted) {
              if (!existingIds.has(line.id)) {
                next.push(line);
                if (!firstNewId && line.status === 'pending') firstNewId = line.id;
              }
            }
            return next;
          },
          { label: t('ocrTraining.trainer.extractButton') },
        );
        setValidationResult(null);
        setFilter('all');
        if (firstNewId) focusLineInput(firstNewId);
      }
    } catch (error) {
      setErrorText(t('ocrTraining.trainer.errorExtractFailed', { reason: errorDetail(error) }));
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  };

  const handleAddManualCrop = async () => {
    const rpc = ctx.rpc;
    if (!rpc || !activeFont || !selectedSourcePage || busyAction) return;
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
      const lineId = generateManualLineId(activeFont.samples);
      const res = await rpc.runJob('ocrProject.cropTrainingLine', {
        sessionId,
        fontId: activeFont.id,
        lineId,
        pageId: selectedSourcePage.id,
        rect: defaultRect,
        prefillRawOcr: false,
      });
      const createdLine: OcrTrainingSampleLine = { ...res.line, manualCrop: true };
      workspace.updateFontSamples(activeFont.id, (prev) => [...prev, createdLine], {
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
      setErrorText(t('ocrTraining.trainer.errorCropFailed', { reason: errorDetail(error) }));
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  };

  const handleRecropLine = async (line: OcrTrainingSampleLine) => {
    const rpc = ctx.rpc;
    if (!rpc || !activeFont || !cropDraft || busyAction) return;
    const pageId = line.pageId || selectedSourcePage?.id || pages[0]?.id || '';
    if (!pageId) return;
    const rect = cropDraftToRect(cropDraft);

    setErrorText(null);
    setBusyAction('crop');
    try {
      await workspace.flushSync();
      const res = await rpc.runJob('ocrProject.cropTrainingLine', {
        sessionId,
        fontId: activeFont.id,
        lineId: line.id,
        pageId,
        rect,
        prefillRawOcr: false,
      });
      workspace.updateFontSamples(
        activeFont.id,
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
      setErrorText(t('ocrTraining.trainer.errorCropFailed', { reason: errorDetail(error) }));
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  };

  const handleLineTextChange = (lineId: string, rawValue: string) => {
    if (!activeFont) return;
    const cleaned = rawValue.replace(/[\r\n]+/g, ' ');
    workspace.updateFontSamples(
      activeFont.id,
      (prev) =>
        prev.map((line) => {
          if (line.id !== lineId) return line;
          const nextStatus =
            line.status === 'confirmed' && cleaned.trim().length === 0 ? 'pending' : line.status;
          return { ...line, text: cleaned, status: nextStatus };
        }),
      {
        label: t('ocrTraining.trainer.title'),
        coalesceKey: `ocr-training-line-${activeFont.id}-${lineId}`,
      },
    );
  };

  const handleConfirmLineAndAdvance = (lineId: string, advanceFocus: boolean) => {
    if (!activeFont) return;
    const currentIndex = samples.findIndex((l) => l.id === lineId);
    const current = currentIndex >= 0 ? samples[currentIndex] : null;
    if (!current || current.text.trim().length === 0) return;

    const alreadyConfirmed = current.status === 'confirmed';
    if (!alreadyConfirmed || !advanceFocus) {
      const nextStatus = !advanceFocus && alreadyConfirmed ? 'pending' : 'confirmed';
      workspace.updateFontSamples(
        activeFont.id,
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
    if (!activeFont) return;
    workspace.updateFontSamples(
      activeFont.id,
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
    if (!activeFont) return;
    workspace.updateFontSamples(
      activeFont.id,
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
    if (!activeFont) return;
    if (openCropLineId === lineId) {
      setOpenCropLineId(null);
      setCropDraft(null);
    }
    workspace.updateFontSamples(
      activeFont.id,
      (prev) => prev.filter((line) => line.id !== lineId),
      { label: t('ocrTraining.trainer.lineRemoveButton') },
    );
  };

  const runValidateWithBasePackCheck = async (
    promptOnIssue: boolean,
  ): Promise<OcrValidateTrainingResult | null> => {
    const rpc = ctx.rpc;
    if (!rpc || !activeFont) return null;
    await workspace.flushSync();
    let result = await rpc.runJob('ocrProject.validateTraining', {
      sessionId,
      fontId: activeFont.id,
      startFrom: effectiveStartFrom,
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
        code: result.baseLanguage || activeFont.baseLanguage,
        source: 'explicit',
      });
      if (!mountedRef.current) return null;
      if (outcome !== 'imported' && outcome !== 'enabled' && outcome !== 'recheckOk') {
        return null;
      }
      await workspace.flushSync();
      result = await rpc.runJob('ocrProject.validateTraining', {
        sessionId,
        fontId: activeFont.id,
        startFrom: effectiveStartFrom,
      });
      if (!mountedRef.current) return null;
      setValidationResult(result);
    }

    return result;
  };

  const handleValidateClick = async () => {
    if (!activeFont || busyAction) return;
    setErrorText(null);
    setBusyAction('validate');
    try {
      await runValidateWithBasePackCheck(true);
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
    if (!rpc || !activeFont || busyAction) return;
    if (confirmedCount < MIN_TRAINING_CONFIRMED_LINES) {
      setErrorText(
        t('ocrTraining.trainer.errorNotEnoughConfirmed', { min: MIN_TRAINING_CONFIRMED_LINES }),
      );
      return;
    }

    setErrorText(null);
    setBusyAction('validate');
    let validated: OcrValidateTrainingResult | null;
    try {
      validated = await runValidateWithBasePackCheck(true);
    } catch (error) {
      setErrorText(t('ocrTraining.trainer.errorValidateFailed', { reason: errorDetail(error) }));
      if (mountedRef.current) setBusyAction(null);
      return;
    }
    if (!mountedRef.current) return;
    setBusyAction(null);

    if (!validated || validated.baseStatus !== 'trainable') return;
    if (validated.confirmedCount < MIN_TRAINING_CONFIRMED_LINES || !validated.ok) {
      setErrorText(
        t('ocrTraining.trainer.errorNotEnoughConfirmed', { min: MIN_TRAINING_CONFIRMED_LINES }),
      );
      return;
    }

    if (validated.unsupportedChars.length > 0) {
      const answer = await ctx.dialogs.showMessage({
        text: t('ocrTraining.trainer.unsupportedCharsConfirmText', {
          base: validated.baseLanguage || activeFont.baseLanguage,
          chars: validated.unsupportedChars.join(' '),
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
          fontId: activeFont.id,
          startFrom: effectiveStartFrom,
          preset,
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
      setSetAsDefaultOnApply(!degraded && !project?.defaultTrainedFontId);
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

  const renderBaseLanguageOptions = () => (
    <>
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
    </>
  );

  const canStartTraining =
    viewMode === 'setup' &&
    Boolean(activeFont) &&
    confirmedCount >= MIN_TRAINING_CONFIRMED_LINES &&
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
                confirmedCount >= MIN_TRAINING_CONFIRMED_LINES
                  ? t('tip.ocrTraining.startTraining')
                  : t('tip.ocrTraining.startTrainingNeedMore', {
                      min: MIN_TRAINING_CONFIRMED_LINES,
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

  const dialogTitle =
    viewMode === 'running'
      ? t('ocrTraining.trainer.progressTitle', { name: activeFont?.name ?? '' })
      : viewMode === 'review'
        ? t('ocrTraining.trainer.reviewTitle', { name: activeFont?.name ?? '' })
        : t('ocrTraining.trainer.title');

  const phaseText =
    progressState.phase === 'finalizing'
      ? t('ocrTraining.trainer.phaseFinalizing')
      : progressState.phase === 'training'
        ? t('ocrTraining.trainer.phaseTraining')
        : t('ocrTraining.trainer.phaseBaseline');

  const readinessMessage =
    confirmedCount < MIN_TRAINING_CONFIRMED_LINES
      ? t('ocrTraining.trainer.readinessNeedMore', {
          confirmed: confirmedCount,
          min: MIN_TRAINING_CONFIRMED_LINES,
          remaining: MIN_TRAINING_CONFIRMED_LINES - confirmedCount,
          recommended: RECOMMENDED_TRAINING_CONFIRMED_LINES,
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
                {t('ocrTraining.trainer.reviewSetDefaultLabel', { name: activeFont?.name ?? '' })}
              </span>
            </label>
          </div>
        ) : (
          <>
            {/* Font selector bar */}
            <div className="mfbe-ocr-training-bar">
              <label className="mfbe-ocr-training-field">
                <span>{t('ocrTraining.trainer.fontSelectLabel')}</span>
                <select
                  className="mfbe-ocr-tb-select"
                  value={activeFont?.id ?? ''}
                  disabled={trainedFonts.length === 0 || busyAction !== null}
                  data-testid="ocr-training-font-select"
                  {...tip(t('tip.ocrTraining.fontSelect'))}
                  onChange={(event) => handleSelectFont(event.target.value)}
                >
                  {trainedFonts.map((font) => (
                    <option key={font.id} value={font.id}>
                      {font.hasModel
                        ? `${font.name} (${font.baseLanguage}, #${font.iteration})`
                        : `${font.name} (${font.baseLanguage})`}
                    </option>
                  ))}
                </select>
              </label>

              <button
                type="button"
                className="mfbe-button"
                disabled={busyAction !== null}
                data-testid="ocr-training-new-font-btn"
                {...tip(t('tip.ocrTraining.newFont'))}
                onClick={() => {
                  setCreatingFont((prev) => !prev);
                  setCreateNameTouched(false);
                  setErrorText(null);
                }}
              >
                {t('ocrTraining.trainer.newFontButton')}
              </button>

              {activeFont && !activeFont.hasModel ? (
                <label className="mfbe-ocr-training-field">
                  <span>{t('ocrTraining.trainer.baseLangLabel')}</span>
                  <select
                    className="mfbe-ocr-tb-select"
                    value={activeFont.baseLanguage}
                    disabled={busyAction !== null}
                    data-testid="ocr-training-base-lang-select"
                    {...tip(t('tip.ocrTraining.newFontBaseLang'))}
                    onChange={(event) => {
                      workspace.updateFontBaseLanguage(activeFont.id, event.target.value);
                      setValidationResult(null);
                    }}
                  >
                    {renderBaseLanguageOptions()}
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

            {/* Inline "+ New Font…" creator card */}
            {creatingFont ? (
              <div
                className="mfbe-ocr-training-create-card"
                data-testid="ocr-training-create-font-form"
              >
                <p className="mfbe-ocr-training-create-title">
                  {t('ocrTraining.trainer.createFormTitle')}
                </p>
                <div className="mfbe-ocr-training-create-grid">
                  <label className="mfbe-ocr-training-stack-field">
                    <span>{t('ocrTraining.trainer.fontNameLabel')}</span>
                    <input
                      type="text"
                      className="mfbe-ocr-training-input"
                      value={newFontName}
                      placeholder={t('ocrTraining.trainer.fontNamePlaceholder')}
                      maxLength={80}
                      disabled={busyAction !== null}
                      data-testid="ocr-training-new-font-name"
                      {...tip(t('tip.ocrTraining.newFontName'))}
                      onChange={(event) => {
                        setNewFontName(event.target.value);
                        setCreateNameTouched(true);
                      }}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') {
                          event.preventDefault();
                          event.stopPropagation();
                          void handleCreateFont();
                        }
                      }}
                    />
                  </label>
                  <label className="mfbe-ocr-training-stack-field">
                    <span>{t('ocrTraining.trainer.baseLangLabel')}</span>
                    <select
                      className="mfbe-ocr-tb-select"
                      value={effectiveNewFontBaseLang}
                      disabled={busyAction !== null}
                      data-testid="ocr-training-new-font-base-lang"
                      {...tip(t('tip.ocrTraining.newFontBaseLang'))}
                      onChange={(event) => setNewFontBaseLang(event.target.value)}
                    >
                      {renderBaseLanguageOptions()}
                    </select>
                  </label>
                  {trainedFonts.length > 0 ? (
                    <label className="mfbe-ocr-training-stack-field">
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
                </div>
                {createNameTouched && createNameError ? (
                  <div
                    className="mfbe-ocr-inline-error"
                    role="alert"
                    data-testid="ocr-training-new-font-error"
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
                    disabled={Boolean(createNameError) || busyAction !== null}
                    data-testid="ocr-training-create-confirm"
                    {...tip(t('tip.ocrTraining.createFontConfirm'))}
                    onClick={() => void handleCreateFont()}
                  >
                    {t('ocrTraining.trainer.createConfirmButton')}
                  </button>
                  {trainedFonts.length > 0 ? (
                    <button
                      type="button"
                      className="mfbe-button"
                      disabled={busyAction !== null}
                      data-testid="ocr-training-create-cancel"
                      {...tip(t('tip.ocrTraining.createFontCancel'))}
                      onClick={() => {
                        setCreatingFont(false);
                        setCreateNameTouched(false);
                      }}
                    >
                      {t('ocrTraining.trainer.createCancelButton')}
                    </button>
                  ) : null}
                </div>
              </div>
            ) : null}

            {activeFont ? (
              <>
                {/* Source page & area extraction bar */}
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

                {/* Readiness & filter bar */}
                <div
                  className={`mfbe-ocr-training-readiness${confirmedCount >= MIN_TRAINING_CONFIRMED_LINES ? ' mfbe-ocr-training-readiness-ready' : ''}`}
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
                    className="mfbe-ocr-training-warning"
                    role="alert"
                    data-testid="ocr-training-unsupported-warning"
                  >
                    {t('ocrTraining.trainer.unsupportedCharsWarning', {
                      base: validationResult.baseLanguage || activeFont.baseLanguage,
                      chars: validationResult.unsupportedChars.join(' '),
                    })}
                  </div>
                ) : null}

                <div className="mfbe-ocr-training-filter-bar">
                  <div className="mfbe-ocr-segmented" role="tablist">
                    {(
                      [
                        ['all', t('ocrTraining.trainer.filterAll', { count: samples.length })],
                        [
                          'pending',
                          t('ocrTraining.trainer.filterPending', { count: pendingCount }),
                        ],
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
                    <p className="mfbe-ocr-muted-hint">
                      {t('ocrTraining.trainer.emptyFilterHint')}
                    </p>
                  ) : (
                    visibleSamples.map((line, idx) => {
                      const cropOpen = openCropLineId === line.id && cropDraft !== null;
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
                            line.status === 'excluded'
                              ? 'mfbe-ocr-training-line-card-excluded'
                              : '',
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
                                const samplePos = activeFont.samples.findIndex(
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
                                        samplePos >= activeFont.samples.length - 1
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
                                activeFont.id,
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
                      <option value="quick">{t('ocrTraining.trainer.presetQuick')}</option>
                      <option value="standard">{t('ocrTraining.trainer.presetStandard')}</option>
                      <option value="thorough">{t('ocrTraining.trainer.presetThorough')}</option>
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
                        {t('ocrTraining.trainer.startFromBase', { base: activeFont.baseLanguage })}
                      </span>
                    </label>
                    <label className="mfbe-ocr-training-radio-label">
                      <input
                        type="radio"
                        name="ocr-training-start-from"
                        value="previous"
                        checked={effectiveStartFrom === 'previous'}
                        disabled={
                          !activeFont.hasModel || activeFont.iteration <= 0 || busyAction !== null
                        }
                        data-testid="ocr-training-start-previous"
                        {...tip(t('tip.ocrTraining.startFromPrevious'))}
                        onChange={() => setStartFromChoice('previous')}
                      />
                      <span>
                        {activeFont.hasModel && activeFont.iteration > 0
                          ? t('ocrTraining.trainer.startFromPrevious', {
                              iteration: activeFont.iteration,
                            })
                          : t('ocrTraining.trainer.startFromPreviousUnavailable')}
                      </span>
                    </label>
                  </div>
                </div>

                {/* Iteration History Table */}
                {activeFont.history.length > 0 ? (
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
            ) : null}
          </>
        )}
      </div>
    </Dialog>
  );
}
