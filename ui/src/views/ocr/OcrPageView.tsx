/**
 * Interactive **Page** view for Manual OCR Editor mode (feature 025, T028 & T034;
 * FR-005, FR-010..FR-014).
 *
 * Lives exclusively inside the lazy `ocr-editor` chunk (`src/views/ocr/`). Separates three
 * distinct canvas-scoped chrome rows above the page image so viewport controls, pointer modes,
 * and contextual properties never blur into top-bar operations:
 * 1. **Page Viewport Bar**: page stepping, zoom level, segmented fit switch, and Verification Pane toggle.
 * 2. **Canvas Mode Strip**: mutually exclusive pointer radio strip (`Select`, color-coded `Text`/`Notes`/`Image`/`Ignored`, `Cut V`/`Cut H`).
 * 3. **Contextual Bar**: Cut actions when cutting, live Selected Area Inspector when an area is selected, or a calm next-step hint + page cover toggle otherwise.
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
} from 'react';
import { useTranslation } from 'react-i18next';

import { PopupMenu, type PopupMenuItem } from '@/app/PopupMenu';
import { useAppServices, useCommandContext } from '@/app/services';
import { tip } from '@/app/tooltips';
import { addOcrAiAreaRef, requestOcrAiPrompt } from '@/features/ocr/ocrAiChannel';
import { ocrLanguageDisplayName } from '@/features/ocr/ocrLanguageDisplay';
import { ocrRenderUrl } from '@/features/ocr/ocrPreviewUrls';
import { activeOcrPage, selectedOcrArea, type OcrTool } from '@/features/ocr/ocrSessionModel';
import {
  areasAtPoint,
  clampDrawRectAgainstObstacles,
  clampMoveRectAgainstObstacles,
  clampResizeRectAgainstObstacles,
  hitTestAreas,
  isPageFullCover,
  moveRect,
  pointInsideRect,
  rectsOverlap,
  type ResizeHandle,
} from '@/features/ocr/workspace/ocrAreaGeometry';
import {
  formatLanguageSpecDisplay,
  isMultiLanguageSpec,
  MULTI_LANGUAGE_PICKER_VALUE,
  parseLanguageTokens,
  projectFontLanguageCode,
  resolveAreaLanguageBadge,
  resolveProjectDefaultLanguageSpec,
} from '@/features/ocr/workspace/ocrFontTrainingHelpers';
import {
  addAreaWithCoverGuard,
  clearAreasForPageIds,
  copyAreaImageToClipboard,
  copyPageToClipboard,
  cropPagesAtCut,
  effectiveAreaSemanticRole,
  extractEmbeddedText,
  extractPageToPng,
  markPageAsImage,
  OCR_SEMANTIC_ROLES,
  openFontTrainingCommand,
  recognizeArea,
  removeArea,
  reorderArea,
  runCutScopeAction,
  selectArea,
  selectAreaLanguageWithPrompt,
  setActiveTool,
  setAreaAsCover,
  setAreaLanguage,
  setAreaSemanticRole,
  setAreaType,
  setPageAsCover,
  setZoom,
  splitPage,
  stepPage,
  toggleAreaApplyCleanup,
  toggleHideAreaOverlays,
  toggleIgnorePages,
  unsetCover,
  updateAreaRect,
  useOcrCatalog,
  zoomBy,
} from '@/features/ocr/workspace/ocrWorkspaceCommands';
import { isRunLocked, useAppState } from '@/model/store';
import type {
  NormalizedRect,
  OcrAreaSemanticRole,
  OcrPageArea,
  OcrPageAreaType,
} from '@/rpc/types';

import { OcrEmptyProjectState } from './OcrEmptyProjectState';
import {
  OcrIconChevronLeft,
  OcrIconChevronRight,
  OcrIconClear,
  OcrIconCutHorizontal,
  OcrIconCutVertical,
  OcrIconInfo,
  OcrIconPointer,
  OcrIconRecognize,
  OcrIconStar,
  OcrIconTrainFont,
} from './OcrToolbarIcons';
import { OcrVerificationPane } from './OcrVerificationPane';
import './ocrWorkspace.css';

const DEFAULT_PAGE_WIDTH = 640;
const DEFAULT_PAGE_HEIGHT = 900;
const DRAG_THRESHOLD_PX = 3;
const RESIZE_HANDLES: readonly ResizeHandle[] = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];
const AREA_TYPES: readonly OcrPageAreaType[] = ['text', 'image', 'ignored'];

interface ModeToolDef {
  tool: OcrTool;
  testId: string;
  labelKey: string;
  tipKey: string;
  swatch?: OcrPageAreaType;
}

const AREA_MODE_TOOLS: readonly ModeToolDef[] = [
  {
    tool: 'select',
    testId: 'ocr-tb-tool-select',
    labelKey: 'ocrEditor.toolbar.select',
    tipKey: 'tip.ocrEditor.toolSelect',
  },
  {
    tool: 'drawText',
    testId: 'ocr-tb-tool-text',
    labelKey: 'ocrEditor.toolbar.text',
    tipKey: 'tip.ocrEditor.toolDrawText',
    swatch: 'text',
  },
  {
    tool: 'drawImage',
    testId: 'ocr-tb-tool-image',
    labelKey: 'ocrEditor.toolbar.image',
    tipKey: 'tip.ocrEditor.toolDrawImage',
    swatch: 'image',
  },
  {
    tool: 'drawIgnored',
    testId: 'ocr-tb-tool-ignored',
    labelKey: 'ocrEditor.toolbar.ignored',
    tipKey: 'tip.ocrEditor.toolDrawIgnored',
    swatch: 'ignored',
  },
];

const CUT_MODE_TOOLS: readonly ModeToolDef[] = [
  {
    tool: 'cutVertical',
    testId: 'ocr-tb-tool-cut-v',
    labelKey: 'ocrEditor.toolbar.cutV',
    tipKey: 'tip.ocrEditor.toolCutVertical',
  },
  {
    tool: 'cutHorizontal',
    testId: 'ocr-tb-tool-cut-h',
    labelKey: 'ocrEditor.toolbar.cutH',
    tipKey: 'tip.ocrEditor.toolCutHorizontal',
  },
];

function drawToolAreaType(tool: OcrTool): OcrPageAreaType | null {
  switch (tool) {
    case 'drawText':
      return 'text';
    case 'drawImage':
      return 'image';
    case 'drawIgnored':
      return 'ignored';
    default:
      return null;
  }
}

type DragInteraction =
  | {
      kind: 'draw';
      areaType: OcrPageAreaType;
      startX: number;
      startY: number;
      current: NormalizedRect | null;
      obstacles: NormalizedRect[];
    }
  | {
      kind: 'move';
      areaId: string;
      origRect: NormalizedRect;
      startX: number;
      startY: number;
      startClientX: number;
      startClientY: number;
      moved: boolean;
      wasAlreadySelected: boolean;
      clickPoint: { x: number; y: number };
      preview: NormalizedRect;
      obstacles: NormalizedRect[];
    }
  | {
      kind: 'resize';
      areaId: string;
      handle: ResizeHandle;
      origRect: NormalizedRect;
      startX: number;
      startY: number;
      preview: NormalizedRect;
      obstacles: NormalizedRect[];
    }
  | {
      kind: 'pan';
      startClientX: number;
      startClientY: number;
      startScrollLeft: number;
      startScrollTop: number;
    }
  | {
      kind: 'cut';
      orientation: 'vertical' | 'horizontal';
    };

export function OcrPageView() {
  const { t, i18n } = useTranslation();
  const services = useAppServices();
  const ctx = useCommandContext();
  const ocrState = useAppState((s) => s.ocrState, services.store);
  const runLocked = useAppState(isRunLocked, services.store);
  const aiEnabled = useAppState(
    (s) => s.settings?.ai?.mode !== undefined && s.settings.ai.mode !== 'disabled',
    services.store,
  );
  const enabledLanguages = useAppState((s) => s.settings?.ocr?.enabledLanguages, services.store);
  const {
    packs: installedPacks,
    knownPacks,
    loaded: catalogLoaded,
  } = useOcrCatalog(services.rpc, services.store);

  const panelRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const [viewportSize, setViewportSize] = useState({ width: 0, height: 0 });
  const [naturalSize, setNaturalSize] = useState({
    width: DEFAULT_PAGE_WIDTH,
    height: DEFAULT_PAGE_HEIGHT,
  });
  const [drag, setDrag] = useState<DragInteraction | null>(null);
  const [cutRatioByTool, setCutRatioByTool] = useState<{
    cutVertical: number;
    cutHorizontal: number;
  }>({ cutVertical: 0.5, cutHorizontal: 0.5 });
  const [contextMenu, setContextMenu] = useState<{
    areaId: string;
    x: number;
    y: number;
  } | null>(null);
  const [canvasContextMenu, setCanvasContextMenu] = useState<{
    x: number;
    y: number;
  } | null>(null);

  const page = activeOcrPage(ocrState);
  const selectedArea = selectedOcrArea(ocrState);
  const pages = ocrState?.project.pages ?? [];
  const activePageIndex = page
    ? Math.max(
        0,
        pages.findIndex((p) => p.id === page.id),
      )
    : 0;
  const cover = ocrState?.project.cover ?? null;
  const activeTool = ocrState?.activeTool ?? 'drawText';
  const zoomMode = ocrState?.zoomMode ?? 'fitPage';
  const zoomPercent = ocrState?.zoomPercent ?? 100;
  const selectedAreaId = ocrState?.selectedAreaId ?? null;
  const verificationDock = ocrState?.verificationDock ?? 'side';
  const isCutTool = activeTool === 'cutVertical' || activeTool === 'cutHorizontal';
  const cutRatio =
    activeTool === 'cutHorizontal' ? cutRatioByTool.cutHorizontal : cutRatioByTool.cutVertical;

  const setCutRatioForOrientation = useCallback(
    (orientation: 'vertical' | 'horizontal', ratio: number) => {
      const clamped = Math.max(0.05, Math.min(0.95, ratio));
      setCutRatioByTool((prev) =>
        orientation === 'vertical'
          ? { ...prev, cutVertical: clamped }
          : { ...prev, cutHorizontal: clamped },
      );
    },
    [],
  );

  const installedCodeSet = useMemo(
    () => new Set(installedPacks.map((pack) => pack.code)),
    [installedPacks],
  );
  const enabledCodeSet = useMemo(
    () => (enabledLanguages ? new Set(enabledLanguages) : null),
    [enabledLanguages],
  );
  const enabledInstalledPacks = useMemo(
    () =>
      enabledCodeSet
        ? installedPacks.filter((pack) => enabledCodeSet.has(pack.code))
        : installedPacks,
    [enabledCodeSet, installedPacks],
  );
  const disabledInstalledPacks = useMemo(
    () => (enabledCodeSet ? installedPacks.filter((pack) => !enabledCodeSet.has(pack.code)) : []),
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
  const selectableProjectFonts = useMemo(
    () => (ocrState?.project.trainedFonts ?? []).filter((font) => font.hasModel),
    [ocrState?.project.trainedFonts],
  );
  const knownLangOptionValues = useMemo(
    () =>
      new Set<string>([
        'auto',
        ...selectableProjectFonts.map((font) => projectFontLanguageCode(font.id)),
        ...installedPacks.map((pack) => pack.code),
        ...uninstalledKnownPacks.map((kp) => kp.code),
      ]),
    [installedPacks, selectableProjectFonts, uninstalledKnownPacks],
  );
  const projectDefaultSpec = useMemo(
    () => resolveProjectDefaultLanguageSpec(ocrState?.project),
    [ocrState?.project],
  );
  const autoLanguageLabel = useMemo(() => {
    if (!projectDefaultSpec) return t('ocrEditor.area.languageAuto');
    const formatted = formatLanguageSpecDisplay(ocrState?.project, projectDefaultSpec);
    return t('ocrTraining.area.languageAutoDefaultFont', { name: formatted.label });
  }, [ocrState?.project, projectDefaultSpec, t]);
  const resolveSpecLangIssue = useCallback(
    (areaLanguage: string): { kind: 'missing' | 'disabled'; code: string } | null => {
      const effectiveSpec =
        areaLanguage && areaLanguage !== 'auto' ? areaLanguage : projectDefaultSpec;
      const tokens = parseLanguageTokens(effectiveSpec);
      let disabledCode: string | null = null;
      for (const tok of tokens) {
        if (tok.startsWith('project:')) continue;
        if (catalogLoaded && !installedCodeSet.has(tok)) {
          return { kind: 'missing', code: tok };
        }
        if (
          installedCodeSet.has(tok) &&
          enabledCodeSet !== null &&
          !enabledCodeSet.has(tok) &&
          !disabledCode
        ) {
          disabledCode = tok;
        }
      }
      return disabledCode ? { kind: 'disabled', code: disabledCode } : null;
    },
    [catalogLoaded, enabledCodeSet, installedCodeSet, projectDefaultSpec],
  );

  const hasPage = page !== null;
  useEffect(() => {
    const vp = viewportRef.current;
    if (!vp) return;
    const measure = () => setViewportSize({ width: vp.clientWidth, height: vp.clientHeight });
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(vp);
    return () => observer.disconnect();
    // Re-attach when transitioning between the 0-page empty state and an active page canvas.
  }, [hasPage]);

  const effectiveScale = useMemo(() => {
    const natW = Math.max(1, naturalSize.width);
    const natH = Math.max(1, naturalSize.height);
    if (zoomMode === 'fitWidth' && viewportSize.width > 48) {
      return Math.max(0.05, Math.min(4, (viewportSize.width - 36) / natW));
    }
    if (zoomMode === 'fitPage' && viewportSize.width > 48 && viewportSize.height > 48) {
      return Math.max(
        0.05,
        Math.min(4, Math.min((viewportSize.width - 36) / natW, (viewportSize.height - 36) / natH)),
      );
    }
    return Math.max(0.1, Math.min(4, zoomPercent / 100));
  }, [
    naturalSize.height,
    naturalSize.width,
    viewportSize.height,
    viewportSize.width,
    zoomMode,
    zoomPercent,
  ]);

  const canvasWidth = Math.max(120, Math.round(naturalSize.width * effectiveScale));
  const canvasHeight = Math.max(120, Math.round(naturalSize.height * effectiveScale));

  const toNormalized = useCallback((clientX: number, clientY: number): { x: number; y: number } => {
    const box = canvasRef.current?.getBoundingClientRect();
    if (!box || box.width <= 0 || box.height <= 0) return { x: 0, y: 0 };
    return {
      x: Math.max(0, Math.min(1, (clientX - box.left) / box.width)),
      y: Math.max(0, Math.min(1, (clientY - box.top) / box.height)),
    };
  }, []);

  const handleWheel = useCallback(
    (event: ReactWheelEvent<HTMLDivElement>) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      const basePercent = Math.round(effectiveScale * 100);
      const delta = event.deltaY < 0 ? 10 : -10;
      setZoom(services.store, 'custom', basePercent + delta);
    },
    [effectiveScale, services.store],
  );

  const handleCanvasPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (!page || runLocked) return;
      // Middle mouse button pans the viewport regardless of active tool.
      if (event.button === 1) {
        const vp = viewportRef.current;
        if (!vp) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        setDrag({
          kind: 'pan',
          startClientX: event.clientX,
          startClientY: event.clientY,
          startScrollLeft: vp.scrollLeft,
          startScrollTop: vp.scrollTop,
        });
        return;
      }
      if (event.button !== 0) return;

      // Move keyboard focus onto the Page panel because `preventDefault()` below suppresses
      // default focus transfer, ensuring Delete / Escape reach the canvas immediately.
      panelRef.current?.focus({ preventScroll: true });

      const drawType = drawToolAreaType(activeTool);
      const pt = toNormalized(event.clientX, event.clientY);

      if (activeTool === 'cutVertical' || activeTool === 'cutHorizontal') {
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        const orientation = activeTool === 'cutVertical' ? 'vertical' : 'horizontal';
        const nextPos = orientation === 'vertical' ? pt.x : pt.y;
        setCutRatioForOrientation(orientation, nextPos);
        setDrag({ kind: 'cut', orientation });
        return;
      }

      if (drawType) {
        // Content areas (Text/Notes/Image) cannot overlap each other; Ignored areas may overlap
        // content areas so masking stamps or artifacts inside a text block continues to work.
        const obstacles =
          drawType === 'ignored'
            ? []
            : page.areas.filter((a) => a.type !== 'ignored').map((a) => a.rect);
        if (obstacles.some((obs) => pointInsideRect(pt.x, pt.y, obs))) {
          return;
        }
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        setDrag({
          kind: 'draw',
          areaType: drawType,
          startX: pt.x,
          startY: pt.y,
          current: null,
          obstacles,
        });
        return;
      }

      if (activeTool === 'select') {
        const hits = areasAtPoint(page.areas, pt.x, pt.y);
        if (hits.length > 0) {
          event.preventDefault();
          const alreadyHit =
            selectedAreaId !== null ? hits.find((a) => a.id === selectedAreaId) : undefined;
          const target = alreadyHit ?? hits[0]!;
          // Always pass `reveal: true` from canvas clicks so Recognized Text scrolls the card into
          // view even when re-clicking an already-selected area after scrolling the text pane away.
          selectArea(services.store, target.id, { reveal: true });
          // Exclude obstacles already overlapping `target.rect` so legacy overlapping projects
          // or un-ignored masks can always be dragged out without getting trapped.
          const obstacles =
            target.type === 'ignored'
              ? []
              : page.areas
                  .filter(
                    (a) =>
                      a.id !== target.id &&
                      a.type !== 'ignored' &&
                      !rectsOverlap(target.rect, a.rect),
                  )
                  .map((a) => a.rect);
          event.currentTarget.setPointerCapture(event.pointerId);
          setDrag({
            kind: 'move',
            areaId: target.id,
            origRect: target.rect,
            startX: pt.x,
            startY: pt.y,
            startClientX: event.clientX,
            startClientY: event.clientY,
            moved: false,
            wasAlreadySelected: Boolean(alreadyHit),
            clickPoint: pt,
            preview: target.rect,
            obstacles,
          });
          return;
        }
        // Empty background click clears selection and enables drag-panning.
        selectArea(services.store, null);
        const vp = viewportRef.current;
        if (vp) {
          event.currentTarget.setPointerCapture(event.pointerId);
          setDrag({
            kind: 'pan',
            startClientX: event.clientX,
            startClientY: event.clientY,
            startScrollLeft: vp.scrollLeft,
            startScrollTop: vp.scrollTop,
          });
        }
      }
    },
    [
      activeTool,
      page,
      runLocked,
      selectedAreaId,
      services.store,
      setCutRatioForOrientation,
      toNormalized,
    ],
  );

  const handleResizePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>, area: OcrPageArea, handle: ResizeHandle) => {
      if (!page || runLocked || event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();
      const pt = toNormalized(event.clientX, event.clientY);
      const obstacles =
        area.type === 'ignored'
          ? []
          : page.areas
              .filter(
                (a) => a.id !== area.id && a.type !== 'ignored' && !rectsOverlap(area.rect, a.rect),
              )
              .map((a) => a.rect);
      canvasRef.current?.setPointerCapture(event.pointerId);
      setDrag({
        kind: 'resize',
        areaId: area.id,
        handle,
        origRect: area.rect,
        startX: pt.x,
        startY: pt.y,
        preview: area.rect,
        obstacles,
      });
    },
    [page, runLocked, toNormalized],
  );

  const handleCanvasPointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (!drag) return;
      if (drag.kind === 'pan') {
        const vp = viewportRef.current;
        if (vp) {
          vp.scrollLeft = drag.startScrollLeft - (event.clientX - drag.startClientX);
          vp.scrollTop = drag.startScrollTop - (event.clientY - drag.startClientY);
        }
        return;
      }
      const pt = toNormalized(event.clientX, event.clientY);
      if (drag.kind === 'cut') {
        const nextPos = drag.orientation === 'vertical' ? pt.x : pt.y;
        setCutRatioForOrientation(drag.orientation, nextPos);
        return;
      }
      if (drag.kind === 'draw') {
        const nextRect = clampDrawRectAgainstObstacles(
          drag.startX,
          drag.startY,
          pt.x,
          pt.y,
          drag.obstacles,
        );
        setDrag({ ...drag, current: nextRect });
      } else if (drag.kind === 'move') {
        const dist = Math.hypot(
          event.clientX - drag.startClientX,
          event.clientY - drag.startClientY,
        );
        const moved = drag.moved || dist >= DRAG_THRESHOLD_PX;
        if (!moved) return;
        const dx = pt.x - drag.startX;
        const dy = pt.y - drag.startY;
        const nextPreview = clampMoveRectAgainstObstacles(
          drag.preview,
          moveRect(drag.origRect, dx, dy),
          drag.obstacles,
        );
        setDrag({ ...drag, moved: true, preview: nextPreview });
      } else if (drag.kind === 'resize') {
        const dx = pt.x - drag.startX;
        const dy = pt.y - drag.startY;
        const nextPreview = clampResizeRectAgainstObstacles(
          drag.origRect,
          drag.handle,
          dx,
          dy,
          drag.obstacles,
        );
        setDrag({ ...drag, preview: nextPreview });
      }
    },
    [drag, setCutRatioForOrientation, toNormalized],
  );

  const handleCanvasPointerUp = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (!drag || !page) {
        setDrag(null);
        return;
      }
      if (canvasRef.current?.hasPointerCapture(event.pointerId)) {
        canvasRef.current.releasePointerCapture(event.pointerId);
      }
      const current = drag;
      setDrag(null);

      if (current.kind === 'draw' && current.current) {
        void addAreaWithCoverGuard(ctx, page.id, current.areaType, current.current);
      } else if (current.kind === 'move') {
        if (current.moved) {
          updateAreaRect(ctx, page.id, current.areaId, current.preview);
        } else if (current.wasAlreadySelected) {
          // Plain click on already-selected overlapping box cycles to the next area under pointer.
          const next = hitTestAreas(
            page.areas,
            current.clickPoint.x,
            current.clickPoint.y,
            current.areaId,
          );
          if (next && next.id !== current.areaId) {
            selectArea(services.store, next.id, { reveal: true });
          }
        }
      } else if (current.kind === 'resize') {
        updateAreaRect(ctx, page.id, current.areaId, current.preview);
      }
    },
    [ctx, drag, page, services.store],
  );

  // Window-level Delete / Escape handler while Page view is active so pressing Del deletes the
  // selected area even if focus remained on a toolbar button or inspector control after selection.
  useEffect(() => {
    const onWindowKeyDown = (event: KeyboardEvent) => {
      if (runLocked || !page) return;
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      const target = event.target;
      if (target instanceof HTMLElement) {
        if (
          target instanceof HTMLInputElement ||
          target instanceof HTMLTextAreaElement ||
          target instanceof HTMLSelectElement ||
          target.isContentEditable ||
          target.closest('[role="dialog"], [role="menu"], [data-testid="ocr-pages-sidebar"]')
        ) {
          return;
        }
      }
      if (event.key === 'Escape') {
        if (drag) {
          setDrag(null);
          event.preventDefault();
        } else if (isCutTool) {
          setActiveTool(services.store, page.areas.length > 0 ? 'select' : 'drawText');
          event.preventDefault();
        } else if (activeTool !== 'select' && page.areas.length > 0) {
          setActiveTool(services.store, 'select');
          event.preventDefault();
        } else if (selectedAreaId) {
          selectArea(services.store, null);
          event.preventDefault();
        }
        return;
      }
      if ((event.key === 'Delete' || event.key === 'Backspace') && selectedAreaId) {
        event.preventDefault();
        removeArea(ctx, page.id, selectedAreaId);
        return;
      }
      if (event.code === 'KeyH' || event.key.toLowerCase() === 'h') {
        event.preventDefault();
        toggleHideAreaOverlays(services.store);
      }
    };
    window.addEventListener('keydown', onWindowKeyDown);
    return () => window.removeEventListener('keydown', onWindowKeyDown);
  }, [activeTool, ctx, drag, isCutTool, page, runLocked, selectedAreaId, services.store]);

  const handleAreaContextMenu = useCallback(
    (event: ReactMouseEvent, area: OcrPageArea) => {
      event.preventDefault();
      event.stopPropagation();
      if (runLocked) return;
      setCanvasContextMenu(null);
      selectArea(services.store, area.id, { reveal: true });
      setContextMenu({
        areaId: area.id,
        x: Math.round(event.clientX),
        y: Math.round(event.clientY),
      });
    },
    [runLocked, services.store],
  );

  const handleCanvasContextMenu = useCallback(
    (event: ReactMouseEvent) => {
      event.preventDefault();
      if (runLocked || !page) return;
      setContextMenu(null);
      setCanvasContextMenu({
        x: Math.round(event.clientX),
        y: Math.round(event.clientY),
      });
    },
    [page, runLocked],
  );

  const menuArea =
    contextMenu && page ? (page.areas.find((a) => a.id === contextMenu.areaId) ?? null) : null;
  const nonIgnoredCount = useMemo(
    () => (page ? page.areas.filter((a) => a.type !== 'ignored').length : 0),
    [page],
  );

  const contextMenuItems = useMemo<PopupMenuItem[]>(() => {
    if (!menuArea || !page) return [];
    const items: PopupMenuItem[] = [];
    const isTextual = menuArea.type === 'text';

    if (isTextual) {
      items.push(
        {
          id: 'recognize',
          label: t(
            menuArea.recognition
              ? 'ocrEditor.area.context.reRecognize'
              : 'ocrEditor.area.context.recognize',
          ),
          enabled: !runLocked,
          run: () =>
            void recognizeArea(ctx, page.id, menuArea.id, {
              reRecognize: menuArea.recognition !== null,
            }),
        },
        {
          id: 'extractEmbedded',
          label: t('ocrEditor.area.context.extractEmbedded'),
          enabled: !runLocked && page.hasEmbeddedText,
          run: () => void extractEmbeddedText(ctx, page.id, menuArea.id),
        },
        {
          id: 'trainFont',
          label: t('ocrTraining.verification.trainFont'),
          enabled: !runLocked,
          run: () =>
            void openFontTrainingCommand(ctx, {
              initialPageId: page.id,
              initialAreaId: menuArea.id,
              mode: 'area',
            }),
        },
      );
      if (aiEnabled) {
        const hasRecognition = menuArea.recognition !== null;
        const hasUncertain = (menuArea.recognition?.uncertainWords.length ?? 0) > 0;
        const ref = { pageId: page.id, areaId: menuArea.id };
        items.push({
          id: 'ai',
          label: t('ocrEditor.ai.contextMenu.submenu'),
          enabled: !runLocked,
          run: () => undefined,
          items: [
            {
              id: 'askArea',
              label: t('ocrEditor.ai.contextMenu.askArea'),
              enabled: !runLocked && hasRecognition,
              run: () => requestOcrAiPrompt(ctx, services.commands, { target: ref }),
            },
            {
              id: 'referenceArea',
              label: t('ocrEditor.ai.contextMenu.referenceArea'),
              enabled: !runLocked,
              run: () => {
                addOcrAiAreaRef(services.store, ref);
                if (!services.store.getState().ai.visible) {
                  void services.commands.execute('ai.toggle', ctx);
                }
              },
            },
            'separator',
            {
              id: 'proofreadArea',
              label: t('ocrEditor.ai.contextMenu.proofreadArea'),
              enabled: !runLocked && hasRecognition,
              run: () =>
                requestOcrAiPrompt(ctx, services.commands, {
                  target: ref,
                  instruction: t('ocrEditor.ai.prompts.proofreadArea', { areaId: menuArea.id }),
                  autoSend: true,
                }),
            },
            {
              id: 'fixUncertain',
              label: t('ocrEditor.ai.contextMenu.fixUncertain'),
              enabled: !runLocked && hasUncertain,
              run: () =>
                requestOcrAiPrompt(ctx, services.commands, {
                  target: ref,
                  instruction: t('ocrEditor.ai.prompts.fixUncertain', { areaId: menuArea.id }),
                  autoSend: true,
                }),
            },
            {
              id: 'fixLineBreaks',
              label: t('ocrEditor.ai.contextMenu.fixLineBreaks'),
              enabled: !runLocked && hasRecognition,
              run: () =>
                requestOcrAiPrompt(ctx, services.commands, {
                  target: ref,
                  instruction: t('ocrEditor.ai.prompts.fixLineBreaks', { areaId: menuArea.id }),
                  autoSend: true,
                }),
            },
          ],
        });
      }
      items.push('separator');
    }

    items.push({
      id: 'type',
      label: t('ocrEditor.area.context.typeSubmenu'),
      enabled: !runLocked,
      run: () => undefined,
      items: AREA_TYPES.map((areaType) => ({
        id: areaType,
        label: t(`ocrEditor.area.types.${areaType}`),
        checked: menuArea.type === areaType,
        enabled: !runLocked,
        run: () => setAreaType(ctx, page.id, menuArea.id, areaType),
      })),
    });

    if (menuArea.type === 'text') {
      const currentRole = effectiveAreaSemanticRole(menuArea);
      items.push({
        id: 'semanticRole',
        label: t('ocrEditor.area.context.roleSubmenu'),
        enabled: !runLocked,
        run: () => undefined,
        items: OCR_SEMANTIC_ROLES.map((role) => ({
          id: `role-${role}`,
          label: t(`ocrEditor.area.roles.${role}`),
          checked: currentRole === role,
          enabled: !runLocked,
          run: () => setAreaSemanticRole(ctx, page.id, menuArea.id, role),
        })),
      });
    }

    if (isTextual) {
      const langItems: PopupMenuItem[] = [
        {
          id: 'auto',
          label: autoLanguageLabel,
          checked: !menuArea.language || menuArea.language === 'auto',
          enabled: !runLocked,
          run: () => setAreaLanguage(ctx, page.id, menuArea.id, 'auto'),
        },
        {
          id: 'multi',
          label: t('ocrTraining.multiLang.pickerOption'),
          checked: isMultiLanguageSpec(menuArea.language),
          enabled: !runLocked,
          run: () =>
            void selectAreaLanguageWithPrompt(
              ctx,
              page.id,
              menuArea.id,
              MULTI_LANGUAGE_PICKER_VALUE,
            ),
        },
      ];
      if (selectableProjectFonts.length > 0) {
        langItems.push(
          'separator',
          {
            id: 'group-project-fonts',
            label: t('ocrTraining.picker.projectFontsGroup'),
            enabled: false,
            run: () => undefined,
          },
          ...selectableProjectFonts.map((font) => {
            const ref = projectFontLanguageCode(font.id);
            return {
              id: ref,
              label: t('ocrTraining.picker.projectFontOption', {
                name: font.name,
                base: font.baseLanguage,
              }),
              checked: menuArea.language === ref,
              enabled: !runLocked,
              run: () => setAreaLanguage(ctx, page.id, menuArea.id, ref),
            };
          }),
        );
      }
      if (enabledInstalledPacks.length > 0) {
        if (selectableProjectFonts.length > 0) {
          langItems.push('separator');
        }
        langItems.push(
          ...enabledInstalledPacks.map((pack) => {
            const name = ocrLanguageDisplayName(t, i18n, pack.code, pack.fb2Lang);
            return {
              id: pack.code,
              label: `${name} (${pack.code})`,
              checked: menuArea.language === pack.code,
              enabled: !runLocked,
              run: () => void selectAreaLanguageWithPrompt(ctx, page.id, menuArea.id, pack.code),
            };
          }),
        );
      }
      if (disabledInstalledPacks.length > 0) {
        langItems.push(
          'separator',
          {
            id: 'group-disabled',
            label: t('ocrTraining.picker.disabledGroup'),
            enabled: false,
            run: () => undefined,
          },
          ...disabledInstalledPacks.map((pack) => {
            const name = ocrLanguageDisplayName(t, i18n, pack.code, pack.fb2Lang);
            return {
              id: pack.code,
              label: t('ocrTraining.picker.disabledOption', { name, code: pack.code }),
              checked: menuArea.language === pack.code,
              enabled: !runLocked,
              run: () => void selectAreaLanguageWithPrompt(ctx, page.id, menuArea.id, pack.code),
            };
          }),
        );
      }
      if (uninstalledKnownPacks.length > 0) {
        langItems.push(
          'separator',
          {
            id: 'group-not-installed',
            label: t('ocrTraining.picker.notInstalledGroup'),
            enabled: false,
            run: () => undefined,
          },
          ...uninstalledKnownPacks.map((kp) => ({
            id: kp.code,
            label: `${kp.displayName} (${kp.code})`,
            checked: menuArea.language === kp.code,
            enabled: !runLocked,
            run: () => void selectAreaLanguageWithPrompt(ctx, page.id, menuArea.id, kp.code),
          })),
        );
      }
      items.push({
        id: 'language',
        label: t('ocrEditor.area.context.languageSubmenu'),
        enabled: !runLocked,
        run: () => undefined,
        items: langItems,
      });
    }

    if (menuArea.type !== 'ignored') {
      items.push(
        {
          id: 'moveUp',
          label: t('ocrEditor.area.context.moveUp'),
          enabled: !runLocked && menuArea.order > 1,
          run: () => reorderArea(ctx, page.id, menuArea.id, 'up'),
        },
        {
          id: 'moveDown',
          label: t('ocrEditor.area.context.moveDown'),
          enabled: !runLocked && menuArea.order < nonIgnoredCount,
          run: () => reorderArea(ctx, page.id, menuArea.id, 'down'),
        },
      );
    }

    if (menuArea.type === 'image') {
      const isAreaCover =
        cover?.kind === 'area' && cover.pageId === page.id && cover.areaId === menuArea.id;
      items.push('separator');
      if (!isAreaCover) {
        items.push({
          id: 'applyCleanup',
          label: t('ocrEditor.area.context.toggleApplyCleanup'),
          checked: menuArea.applyPageCleanup,
          enabled: !runLocked,
          run: () => void toggleAreaApplyCleanup(ctx, page.id, menuArea.id),
        });
      }
      items.push({
        id: 'cover',
        label: t(
          isAreaCover ? 'ocrEditor.area.context.unsetCover' : 'ocrEditor.area.context.setCover',
        ),
        enabled: !runLocked,
        run: () => {
          if (isAreaCover) void unsetCover(ctx);
          else void setAreaAsCover(ctx, page.id, menuArea.id);
        },
      });
    }

    items.push(
      'separator',
      {
        id: 'copyAreaImage',
        label: t('ocrEditor.area.context.copyAreaImage'),
        enabled: !runLocked,
        run: () => void copyAreaImageToClipboard(ctx, page.id, menuArea.id),
      },
      'separator',
      {
        id: 'delete',
        label: t('ocrEditor.area.context.delete'),
        enabled: !runLocked,
        run: () => removeArea(ctx, page.id, menuArea.id),
      },
    );

    return items;
  }, [
    aiEnabled,
    autoLanguageLabel,
    cover,
    ctx,
    disabledInstalledPacks,
    enabledInstalledPacks,
    i18n,
    menuArea,
    nonIgnoredCount,
    page,
    runLocked,
    selectableProjectFonts,
    services.commands,
    services.store,
    t,
    uninstalledKnownPacks,
  ]);

  const canvasContextMenuItems = useMemo<PopupMenuItem[]>(() => {
    if (!page) return [];
    const pageIsCover = isPageFullCover(page, cover);
    const items: PopupMenuItem[] = [];
    if (!pageIsCover) {
      items.push({
        id: 'markAsImage',
        label: t('ocrEditor.pages.context.markAsImage'),
        enabled: !runLocked,
        run: () => void markPageAsImage(ctx, page.id),
      });
    }
    items.push({
      id: 'cover',
      label: t(
        pageIsCover ? 'ocrEditor.pages.context.unsetCover' : 'ocrEditor.pages.context.setCover',
      ),
      enabled: !runLocked,
      run: () => {
        if (pageIsCover) void unsetCover(ctx);
        else void setPageAsCover(ctx, page.id);
      },
    });
    items.push(
      'separator',
      {
        id: 'copyPage',
        label: t('ocrEditor.pages.context.copyPage'),
        enabled: !runLocked,
        run: () => void copyPageToClipboard(ctx, page.id),
      },
      {
        id: 'extractPage',
        label: t('ocrEditor.pages.context.extractPage'),
        enabled: !runLocked,
        run: () => void extractPageToPng(ctx, page.id),
      },
      'separator',
      {
        id: 'ignore',
        label: t(
          page.ignored ? 'ocrEditor.pages.context.unignore' : 'ocrEditor.pages.context.ignore',
        ),
        enabled: !runLocked,
        run: () => toggleIgnorePages(ctx, [page.id], !page.ignored),
      },
      {
        id: 'clearPageAreas',
        label: t('ocrEditor.pages.context.clearPageAreas'),
        enabled: !runLocked && page.areas.length > 0,
        run: () => void clearAreasForPageIds(ctx, [page.id]),
      },
    );
    return items;
  }, [cover, ctx, page, runLocked, t]);

  if (!ocrState || !page) {
    return (
      <div
        className="mfbe-view mfbe-ocr-page-view"
        id="panel-page"
        role="tabpanel"
        data-testid="panel-page"
      >
        {ocrState ? (
          <OcrEmptyProjectState
            disabled={runLocked}
            onAddPages={() => void services.commands.execute('ocr.addPages', ctx)}
            onPasteClipboard={() => void services.commands.execute('ocr.insertPageClipboard', ctx)}
          />
        ) : null}
      </div>
    );
  }

  const rev = ocrState.renderRevisionByPage[page.id] ?? 0;
  const pageDpi = Math.round(effectiveScale * 100) > 150 ? 200 : 150;
  const pageImageUrl = ocrRenderUrl(ocrState.sessionId, page.id, 'page', rev, {
    dpi: pageDpi,
    cleanup: true,
  });
  const isFullPageCover = isPageFullCover(page, cover);
  const isLegacyPageCover = cover?.kind === 'page' && cover.pageId === page.id;
  const isDrawing = drawToolAreaType(activeTool) !== null;
  const hasPageAreas = page.areas.length > 0;
  const hideAreaOverlays = Boolean(ocrState.hideAreaOverlays);

  const selectedIsTextual = selectedArea?.type === 'text';
  const selectedVisualKind =
    selectedArea?.type === 'text' && effectiveAreaSemanticRole(selectedArea) === 'note'
      ? 'notes'
      : selectedArea?.type;
  const selectedIsImage = selectedArea?.type === 'image';
  const selectedIsAreaCover = Boolean(
    selectedIsImage &&
    selectedArea &&
    cover?.kind === 'area' &&
    cover.pageId === page.id &&
    cover.areaId === selectedArea.id,
  );
  const selectedLangIsFallback = Boolean(
    selectedIsTextual &&
    selectedArea &&
    selectedArea.language !== '' &&
    selectedArea.language !== 'auto' &&
    !knownLangOptionValues.has(selectedArea.language),
  );

  const hintKey = !hasPageAreas
    ? 'ocrEditor.hint.emptyPage'
    : activeTool === 'select'
      ? 'ocrEditor.hint.selectArea'
      : 'ocrEditor.hint.drawMore';

  return (
    <div
      ref={panelRef}
      className="mfbe-view mfbe-ocr-page-view"
      id="panel-page"
      role="tabpanel"
      tabIndex={-1}
      data-testid="panel-page"
    >
      <div className={`mfbe-ocr-workspace-split mfbe-ocr-workspace-split-${verificationDock}`}>
        <div className="mfbe-ocr-page-pane">
          {/* Row 1: Page Viewport Bar — Navigation, Zoom/Fit & Panel Visibility ONLY */}
          <div
            className="mfbe-ocr-viewport-bar"
            role="toolbar"
            aria-label={t('ocrEditor.toolbar.viewportBarAria')}
            data-testid="ocr-viewport-bar"
          >
            <div className="mfbe-ocr-vp-cluster">
              <button
                type="button"
                className="mfbe-ocr-tb-btn mfbe-ocr-tb-btn-compact"
                data-testid="ocr-tb-prev-page"
                disabled={runLocked || activePageIndex <= 0}
                {...tip(t('tip.ocrEditor.prevPage'))}
                onClick={() => stepPage(services.store, -1)}
              >
                <OcrIconChevronLeft />
                <span>{t('ocrEditor.toolbar.prevPage')}</span>
              </button>
              <span className="mfbe-ocr-tb-readout" data-testid="ocr-tb-page-of">
                {t('ocrEditor.toolbar.pageOf', {
                  current: pages.length > 0 ? activePageIndex + 1 : 0,
                  total: pages.length,
                })}
              </span>
              <button
                type="button"
                className="mfbe-ocr-tb-btn mfbe-ocr-tb-btn-compact"
                data-testid="ocr-tb-next-page"
                disabled={runLocked || activePageIndex >= pages.length - 1}
                {...tip(t('tip.ocrEditor.nextPage'))}
                onClick={() => stepPage(services.store, 1)}
              >
                <span>{t('ocrEditor.toolbar.nextPage')}</span>
                <OcrIconChevronRight />
              </button>
            </div>

            <div className="mfbe-ocr-vp-cluster">
              <button
                type="button"
                className="mfbe-ocr-tb-btn mfbe-ocr-tb-btn-compact"
                data-testid="ocr-tb-zoom-out"
                disabled={runLocked}
                {...tip(t('tip.ocrEditor.zoomOut'))}
                onClick={() => zoomBy(services.store, -15)}
              >
                {t('ocrEditor.toolbar.zoomOut')}
              </button>
              <span className="mfbe-ocr-tb-readout" data-testid="ocr-tb-zoom-percent">
                {`${Math.round(effectiveScale * 100)}%`}
              </span>
              <button
                type="button"
                className="mfbe-ocr-tb-btn mfbe-ocr-tb-btn-compact"
                data-testid="ocr-tb-zoom-in"
                disabled={runLocked}
                {...tip(t('tip.ocrEditor.zoomIn'))}
                onClick={() => zoomBy(services.store, 15)}
              >
                {t('ocrEditor.toolbar.zoomIn')}
              </button>

              <div
                className="mfbe-ocr-segmented"
                role="group"
                aria-label={t('ocrEditor.toolbar.zoomFitGroupAria')}
              >
                <button
                  type="button"
                  className={`mfbe-ocr-seg-btn${zoomMode === 'fitWidth' ? ' mfbe-ocr-seg-btn-active' : ''}`}
                  aria-pressed={zoomMode === 'fitWidth'}
                  data-testid="ocr-tb-fit-width"
                  disabled={runLocked}
                  {...tip(t('tip.ocrEditor.fitWidth'))}
                  onClick={() => setZoom(services.store, 'fitWidth')}
                >
                  {t('ocrEditor.toolbar.fitWidth')}
                </button>
                <button
                  type="button"
                  className={`mfbe-ocr-seg-btn${zoomMode === 'fitPage' ? ' mfbe-ocr-seg-btn-active' : ''}`}
                  aria-pressed={zoomMode === 'fitPage'}
                  data-testid="ocr-tb-fit-page"
                  disabled={runLocked}
                  {...tip(t('tip.ocrEditor.fitPage'))}
                  onClick={() => setZoom(services.store, 'fitPage')}
                >
                  {t('ocrEditor.toolbar.fitPage')}
                </button>
                <button
                  type="button"
                  className={`mfbe-ocr-seg-btn${zoomMode === 'custom' && zoomPercent === 100 ? ' mfbe-ocr-seg-btn-active' : ''}`}
                  aria-pressed={zoomMode === 'custom' && zoomPercent === 100}
                  data-testid="ocr-tb-actual-size"
                  disabled={runLocked}
                  {...tip(t('tip.ocrEditor.actualSize'))}
                  onClick={() => setZoom(services.store, 'custom', 100)}
                >
                  {t('ocrEditor.toolbar.actualSize')}
                </button>
              </div>

              <button
                type="button"
                className={`mfbe-ocr-tb-btn mfbe-ocr-tb-btn-compact${hideAreaOverlays ? ' mfbe-ocr-tb-btn-active' : ''}`}
                aria-pressed={hideAreaOverlays}
                data-testid="ocr-tb-toggle-overlays"
                disabled={runLocked}
                {...tip(t('tip.ocrEditor.toggleAreaOverlays'))}
                onClick={() => toggleHideAreaOverlays(services.store)}
              >
                {t(
                  hideAreaOverlays
                    ? 'ocrEditor.toolbar.showOverlays'
                    : 'ocrEditor.toolbar.hideOverlays',
                )}
              </button>
            </div>
          </div>

          {/* Row 2: Canvas Pointer Mode Strip — Mutually Exclusive Tools ONLY */}
          <div className="mfbe-ocr-mode-strip" data-testid="ocr-mode-strip">
            <span className="mfbe-ocr-mode-label">{t('ocrEditor.toolbar.toolLabel')}</span>
            <div
              className="mfbe-ocr-mode-radiogroup"
              role="radiogroup"
              aria-label={t('ocrEditor.toolbar.toolGroupAria')}
            >
              <div className="mfbe-ocr-segmented">
                {AREA_MODE_TOOLS.map((btn) => {
                  const active = activeTool === btn.tool;
                  const selectUnavailable = btn.tool === 'select' && !hasPageAreas;
                  const disabled = runLocked || selectUnavailable;
                  const toolTip = selectUnavailable
                    ? `${t(btn.tipKey)} ${t('ocrEditor.unavailable.noAreasToSelect')}`
                    : t(btn.tipKey);
                  return (
                    <button
                      key={btn.tool}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      className={`mfbe-ocr-seg-btn mfbe-ocr-mode-btn${active ? ' mfbe-ocr-seg-btn-active' : ''}`}
                      data-testid={btn.testId}
                      disabled={disabled}
                      {...tip(toolTip)}
                      onClick={() => setActiveTool(services.store, btn.tool)}
                    >
                      {btn.tool === 'select' ? (
                        <OcrIconPointer />
                      ) : btn.swatch ? (
                        <span
                          className={`mfbe-ocr-swatch mfbe-ocr-swatch-${btn.swatch}`}
                          aria-hidden="true"
                        />
                      ) : null}
                      <span>{t(btn.labelKey)}</span>
                    </button>
                  );
                })}
              </div>

              <div className="mfbe-ocr-segmented">
                {CUT_MODE_TOOLS.map((btn) => {
                  const active = activeTool === btn.tool;
                  return (
                    <button
                      key={btn.tool}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      className={`mfbe-ocr-seg-btn mfbe-ocr-mode-btn${active ? ' mfbe-ocr-seg-btn-active' : ''}`}
                      data-testid={btn.testId}
                      disabled={runLocked}
                      {...tip(t(btn.tipKey))}
                      onClick={() => setActiveTool(services.store, btn.tool)}
                    >
                      {btn.tool === 'cutVertical' ? (
                        <OcrIconCutVertical />
                      ) : (
                        <OcrIconCutHorizontal />
                      )}
                      <span>{t(btn.labelKey)}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          {/* Row 3: Contextual Bar — Exactly ONE state: Cut actions | Selected Area Inspector | Workflow Hint + Page Cover */}
          {isCutTool ? (
            <div
              className="mfbe-ocr-cut-action-bar"
              role="toolbar"
              aria-label={t('ocrEditor.cutBar.applyScope')}
              data-testid="ocr-cut-action-bar"
            >
              <span className="mfbe-ocr-cut-prompt" data-testid="ocr-cut-prompt">
                {t(
                  activeTool === 'cutVertical'
                    ? 'ocrEditor.cutBar.verticalPrompt'
                    : 'ocrEditor.cutBar.horizontalPrompt',
                  { percent: Math.round(cutRatio * 100) },
                )}
              </span>

              {activeTool === 'cutVertical' ? (
                <>
                  <button
                    type="button"
                    className="mfbe-ocr-tb-btn mfbe-ocr-tb-btn-cut-apply"
                    disabled={runLocked || hasPageAreas}
                    data-testid="ocr-cut-split-lr"
                    {...tip(
                      hasPageAreas
                        ? t('ocrEditor.unavailable.clearAreasBeforeSplit')
                        : t('tip.ocrEditor.cutSplitLr'),
                    )}
                    onClick={() => {
                      void splitPage(ctx, page.id, 'verticalLr', cutRatio).then((ok) => {
                        if (ok) setActiveTool(services.store, 'drawText');
                      });
                    }}
                  >
                    {t('ocrEditor.cutBar.splitLr')}
                  </button>
                  <button
                    type="button"
                    className="mfbe-ocr-tb-btn mfbe-ocr-tb-btn-cut-apply"
                    disabled={runLocked || hasPageAreas}
                    data-testid="ocr-cut-split-rl"
                    {...tip(
                      hasPageAreas
                        ? t('ocrEditor.unavailable.clearAreasBeforeSplit')
                        : t('tip.ocrEditor.cutSplitRl'),
                    )}
                    onClick={() => {
                      void splitPage(ctx, page.id, 'verticalRl', cutRatio).then((ok) => {
                        if (ok) setActiveTool(services.store, 'drawText');
                      });
                    }}
                  >
                    {t('ocrEditor.cutBar.splitRl')}
                  </button>
                  <button
                    type="button"
                    className="mfbe-ocr-tb-btn"
                    disabled={runLocked}
                    data-testid="ocr-cut-crop-left"
                    {...tip(t('tip.ocrEditor.cutCropLeft'))}
                    onClick={() => void cropPagesAtCut(ctx, [page.id], 'left', cutRatio)}
                  >
                    {t('ocrEditor.cutBar.cropLeft')}
                  </button>
                  <button
                    type="button"
                    className="mfbe-ocr-tb-btn"
                    disabled={runLocked}
                    data-testid="ocr-cut-crop-right"
                    {...tip(t('tip.ocrEditor.cutCropRight'))}
                    onClick={() => void cropPagesAtCut(ctx, [page.id], 'right', cutRatio)}
                  >
                    {t('ocrEditor.cutBar.cropRight')}
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    className="mfbe-ocr-tb-btn mfbe-ocr-tb-btn-cut-apply"
                    disabled={runLocked || hasPageAreas}
                    data-testid="ocr-cut-split-tb"
                    {...tip(
                      hasPageAreas
                        ? t('ocrEditor.unavailable.clearAreasBeforeSplit')
                        : t('tip.ocrEditor.cutSplitTb'),
                    )}
                    onClick={() => {
                      void splitPage(ctx, page.id, 'horizontal', cutRatio).then((ok) => {
                        if (ok) setActiveTool(services.store, 'drawText');
                      });
                    }}
                  >
                    {t('ocrEditor.cutBar.splitTb')}
                  </button>
                  <button
                    type="button"
                    className="mfbe-ocr-tb-btn"
                    disabled={runLocked}
                    data-testid="ocr-cut-crop-top"
                    {...tip(t('tip.ocrEditor.cutCropTop'))}
                    onClick={() => void cropPagesAtCut(ctx, [page.id], 'top', cutRatio)}
                  >
                    {t('ocrEditor.cutBar.cropTop')}
                  </button>
                  <button
                    type="button"
                    className="mfbe-ocr-tb-btn"
                    disabled={runLocked}
                    data-testid="ocr-cut-crop-bottom"
                    {...tip(t('tip.ocrEditor.cutCropBottom'))}
                    onClick={() => void cropPagesAtCut(ctx, [page.id], 'bottom', cutRatio)}
                  >
                    {t('ocrEditor.cutBar.cropBottom')}
                  </button>
                </>
              )}

              <button
                type="button"
                className="mfbe-ocr-tb-btn"
                disabled={runLocked}
                data-testid="ocr-cut-apply-scope"
                {...tip(t('tip.ocrEditor.scopeOption'))}
                onClick={() =>
                  void runCutScopeAction(
                    ctx,
                    activeTool === 'cutVertical' ? 'vertical' : 'horizontal',
                    cutRatio,
                  )
                }
              >
                {t('ocrEditor.cutBar.applyScope')}
              </button>
              <span className="mfbe-ocr-cut-sep" aria-hidden="true" />
              <button
                type="button"
                className="mfbe-ocr-tb-btn mfbe-ocr-tb-btn-ghost"
                data-testid="ocr-cut-cancel"
                {...tip(t('tip.ocrEditor.cutCancel'))}
                onClick={() => setActiveTool(services.store, hasPageAreas ? 'select' : 'drawText')}
              >
                {t('ocrEditor.cutBar.cancel')}
              </button>
            </div>
          ) : selectedArea ? (
            <div
              className={`mfbe-ocr-inspector-bar mfbe-ocr-inspector-${selectedVisualKind}`}
              role="toolbar"
              aria-label={t('ocrEditor.toolbar.inspectorAria')}
              data-testid="ocr-tb-area-inspector"
            >
              <span
                className={`mfbe-ocr-inspector-chip mfbe-ocr-inspector-chip-${selectedVisualKind}`}
              >
                {selectedArea.type === 'ignored'
                  ? t('ocrEditor.area.types.ignored')
                  : t('ocrEditor.toolbar.areaBadgeOrder', {
                      order: selectedArea.order,
                      type:
                        selectedVisualKind === 'notes'
                          ? t('ocrEditor.area.roles.note')
                          : t(`ocrEditor.area.types.${selectedArea.type}`),
                    })}
              </span>

              <label className="mfbe-ocr-tb-field">
                <span className="mfbe-ocr-tb-label">{t('ocrEditor.toolbar.areaTypeLabel')}</span>
                <select
                  className="mfbe-ocr-tb-select"
                  data-testid="ocr-tb-area-type"
                  disabled={runLocked}
                  value={selectedArea.type}
                  {...tip(t('tip.ocrEditor.areaType'))}
                  onChange={(event) =>
                    setAreaType(
                      ctx,
                      page.id,
                      selectedArea.id,
                      event.target.value as OcrPageAreaType,
                    )
                  }
                >
                  <option value="text">{t('ocrEditor.area.types.text')}</option>
                  <option value="image">{t('ocrEditor.area.types.image')}</option>
                  <option value="ignored">{t('ocrEditor.area.types.ignored')}</option>
                </select>
              </label>

              {selectedIsTextual ? (
                <label className="mfbe-ocr-tb-field">
                  <span className="mfbe-ocr-tb-label">{t('ocrEditor.toolbar.languageLabel')}</span>
                  <select
                    className="mfbe-ocr-tb-select"
                    data-testid="ocr-tb-area-lang"
                    disabled={runLocked}
                    value={selectedArea.language || 'auto'}
                    {...tip(t('tip.ocrEditor.areaLanguage'))}
                    onChange={(event) =>
                      void selectAreaLanguageWithPrompt(
                        ctx,
                        page.id,
                        selectedArea.id,
                        event.target.value,
                      )
                    }
                  >
                    <option value="auto">{autoLanguageLabel}</option>
                    <option value={MULTI_LANGUAGE_PICKER_VALUE}>
                      {t('ocrTraining.multiLang.pickerOption')}
                    </option>
                    {selectableProjectFonts.length > 0 ? (
                      <optgroup
                        label={t('ocrTraining.picker.projectFontsGroup')}
                        data-testid="ocr-lang-group-project-fonts"
                      >
                        {selectableProjectFonts.map((font) => (
                          <option key={font.id} value={projectFontLanguageCode(font.id)}>
                            {t('ocrTraining.picker.projectFontOption', {
                              name: font.name,
                              base: font.baseLanguage,
                            })}
                          </option>
                        ))}
                      </optgroup>
                    ) : null}
                    {enabledInstalledPacks.length > 0 ? (
                      <optgroup
                        label={t('ocrTraining.picker.installedGroup')}
                        data-testid="ocr-lang-group-installed"
                      >
                        {enabledInstalledPacks.map((pack) => {
                          const name = ocrLanguageDisplayName(t, i18n, pack.code, pack.fb2Lang);
                          return (
                            <option key={pack.code} value={pack.code}>
                              {`${name} (${pack.code})`}
                            </option>
                          );
                        })}
                      </optgroup>
                    ) : null}
                    {disabledInstalledPacks.length > 0 ? (
                      <optgroup
                        label={t('ocrTraining.picker.disabledGroup')}
                        data-testid="ocr-lang-group-disabled"
                      >
                        {disabledInstalledPacks.map((pack) => {
                          const name = ocrLanguageDisplayName(t, i18n, pack.code, pack.fb2Lang);
                          return (
                            <option key={pack.code} value={pack.code}>
                              {t('ocrTraining.picker.disabledOption', { name, code: pack.code })}
                            </option>
                          );
                        })}
                      </optgroup>
                    ) : null}
                    {uninstalledKnownPacks.length > 0 ? (
                      <optgroup
                        label={t('ocrTraining.picker.notInstalledGroup')}
                        data-testid="ocr-lang-group-not-installed"
                      >
                        {uninstalledKnownPacks.map((kp) => (
                          <option key={kp.code} value={kp.code}>
                            {`${kp.displayName} (${kp.code})`}
                          </option>
                        ))}
                      </optgroup>
                    ) : null}
                    {selectedLangIsFallback ? (
                      <option value={selectedArea.language}>
                        {
                          resolveAreaLanguageBadge(
                            t,
                            ocrState.project,
                            selectedArea.language,
                            resolveSpecLangIssue(selectedArea.language)?.kind ?? null,
                            true,
                          ).label
                        }
                      </option>
                    ) : null}
                  </select>
                </label>
              ) : null}

              {selectedArea.type === 'text' ? (
                <label className="mfbe-ocr-tb-field" {...tip(t('tip.ocrEditor.semanticRole'))}>
                  <span>{t('ocrEditor.toolbar.roleLabel')}</span>
                  <select
                    className="mfbe-ocr-tb-select"
                    data-testid="ocr-tb-semantic-role"
                    disabled={runLocked}
                    value={effectiveAreaSemanticRole(selectedArea)}
                    aria-label={t('ocrEditor.toolbar.roleLabel')}
                    {...tip(t('tip.ocrEditor.semanticRole'))}
                    onChange={(event) =>
                      setAreaSemanticRole(
                        ctx,
                        page.id,
                        selectedArea.id,
                        event.target.value as OcrAreaSemanticRole,
                      )
                    }
                  >
                    {OCR_SEMANTIC_ROLES.map((role) => (
                      <option key={role} value={role}>
                        {t(`ocrEditor.area.roles.${role}`)}
                      </option>
                    ))}
                  </select>
                </label>
              ) : null}

              {selectedArea.type !== 'ignored' ? (
                <div className="mfbe-ocr-tb-group">
                  <button
                    type="button"
                    className="mfbe-ocr-tb-btn mfbe-ocr-tb-btn-compact"
                    data-testid="ocr-tb-order-up"
                    disabled={runLocked || selectedArea.order <= 1}
                    {...tip(t('tip.ocrEditor.orderUp'))}
                    onClick={() => reorderArea(ctx, page.id, selectedArea.id, 'up')}
                  >
                    {t('ocrEditor.toolbar.orderUp')}
                  </button>
                  <button
                    type="button"
                    className="mfbe-ocr-tb-btn mfbe-ocr-tb-btn-compact"
                    data-testid="ocr-tb-order-down"
                    disabled={runLocked || selectedArea.order >= nonIgnoredCount}
                    {...tip(t('tip.ocrEditor.orderDown'))}
                    onClick={() => reorderArea(ctx, page.id, selectedArea.id, 'down')}
                  >
                    {t('ocrEditor.toolbar.orderDown')}
                  </button>
                </div>
              ) : null}

              {selectedIsImage ? (
                <>
                  <button
                    type="button"
                    className={`mfbe-ocr-tb-btn${selectedIsAreaCover ? ' mfbe-ocr-tb-btn-active' : ''}`}
                    aria-pressed={selectedIsAreaCover}
                    data-testid="ocr-tb-cover"
                    disabled={runLocked}
                    {...tip(
                      t(
                        selectedIsAreaCover
                          ? 'tip.ocrEditor.unsetCover'
                          : 'tip.ocrEditor.setAreaCover',
                      ),
                    )}
                    onClick={() => {
                      if (selectedIsAreaCover) void unsetCover(ctx);
                      else void setAreaAsCover(ctx, page.id, selectedArea.id);
                    }}
                  >
                    <OcrIconStar />
                    <span>
                      {t(
                        selectedIsAreaCover
                          ? 'ocrEditor.toolbar.unsetCover'
                          : 'ocrEditor.toolbar.setAreaCover',
                      )}
                    </span>
                  </button>
                  {!selectedIsAreaCover ? (
                    <button
                      type="button"
                      className={`mfbe-ocr-tb-btn${selectedArea.applyPageCleanup ? ' mfbe-ocr-tb-btn-active' : ''}`}
                      aria-pressed={selectedArea.applyPageCleanup}
                      data-testid="ocr-tb-area-cleanup"
                      disabled={runLocked}
                      {...tip(t('tip.ocrEditor.applyCleanupImage'))}
                      onClick={() => void toggleAreaApplyCleanup(ctx, page.id, selectedArea.id)}
                    >
                      {t('ocrEditor.toolbar.applyCleanupShort')}
                    </button>
                  ) : null}
                </>
              ) : null}

              {selectedIsTextual ? (
                <>
                  <button
                    type="button"
                    className="mfbe-ocr-tb-btn"
                    data-testid="ocr-tb-area-recognize"
                    disabled={runLocked}
                    {...tip(t('tip.ocrEditor.recognizeSelectedArea'))}
                    onClick={() =>
                      void recognizeArea(ctx, page.id, selectedArea.id, {
                        reRecognize: selectedArea.recognition !== null,
                      })
                    }
                  >
                    <OcrIconRecognize />
                    <span>{t('ocrEditor.verification.recognizeNow')}</span>
                  </button>
                  <button
                    type="button"
                    className="mfbe-ocr-tb-btn"
                    data-testid="ocr-tb-area-train-font"
                    disabled={runLocked}
                    {...tip(t('tip.ocrTraining.trainAreaFont'))}
                    onClick={() =>
                      void openFontTrainingCommand(ctx, {
                        initialPageId: page.id,
                        initialAreaId: selectedArea.id,
                        mode: 'area',
                      })
                    }
                  >
                    <OcrIconTrainFont />
                    <span>{t('ocrTraining.verification.trainFont')}</span>
                  </button>
                </>
              ) : null}

              <div className="mfbe-ocr-inspector-spacer" />

              <button
                type="button"
                className="mfbe-ocr-tb-btn mfbe-ocr-tb-btn-danger"
                data-testid="ocr-tb-area-delete"
                disabled={runLocked}
                {...tip(t('tip.ocrEditor.deleteArea'))}
                onClick={() => removeArea(ctx, page.id, selectedArea.id)}
              >
                <OcrIconClear />
                <span>{t('ocrEditor.toolbar.deleteArea')}</span>
              </button>
            </div>
          ) : (
            <div className="mfbe-ocr-hint-bar" data-testid="ocr-canvas-hint">
              <div className="mfbe-ocr-hint-text">
                <OcrIconInfo className="mfbe-ocr-hint-icon" />
                <span>{t(hintKey)}</span>
              </div>
              <div className="mfbe-ocr-tb-group">
                {!isFullPageCover ? (
                  <button
                    type="button"
                    className="mfbe-ocr-tb-btn"
                    data-testid="ocr-tb-mark-page-image"
                    disabled={runLocked}
                    {...tip(t('tip.ocrEditor.markPageAsImage'))}
                    onClick={() => void markPageAsImage(ctx, page.id)}
                  >
                    <span className="mfbe-ocr-swatch mfbe-ocr-swatch-image" aria-hidden="true" />
                    <span>{t('ocrEditor.toolbar.markPageAsImage')}</span>
                  </button>
                ) : null}
                <button
                  type="button"
                  className={`mfbe-ocr-tb-btn${isFullPageCover ? ' mfbe-ocr-tb-btn-active' : ''}`}
                  aria-pressed={isFullPageCover}
                  data-testid="ocr-tb-cover"
                  disabled={runLocked}
                  {...tip(
                    t(isFullPageCover ? 'tip.ocrEditor.unsetCover' : 'tip.ocrEditor.setPageCover'),
                  )}
                  onClick={() => {
                    if (isFullPageCover) void unsetCover(ctx);
                    else void setPageAsCover(ctx, page.id);
                  }}
                >
                  <OcrIconStar />
                  <span>
                    {t(
                      isFullPageCover
                        ? 'ocrEditor.toolbar.unsetCover'
                        : 'ocrEditor.toolbar.setPageCover',
                    )}
                  </span>
                </button>
              </div>
            </div>
          )}

          {page.ignored ? (
            <div
              className="mfbe-ocr-ignored-banner"
              role="status"
              data-testid="ocr-page-ignored-banner"
            >
              {t('ocrEditor.status.ignoredNotice')}
            </div>
          ) : null}

          <div
            ref={viewportRef}
            className="mfbe-ocr-viewport"
            data-testid="ocr-page-viewport"
            onWheel={handleWheel}
          >
            <div
              ref={canvasRef}
              className={`mfbe-ocr-canvas${isDrawing ? ' mfbe-ocr-canvas-drawing' : ''}${isCutTool ? ' mfbe-ocr-canvas-cutting' : ''}`}
              style={{ width: `${canvasWidth}px`, height: `${canvasHeight}px` }}
              data-testid="ocr-page-canvas"
              data-page-id={page.id}
              data-tool={activeTool}
              onPointerDown={handleCanvasPointerDown}
              onPointerMove={handleCanvasPointerMove}
              onPointerUp={handleCanvasPointerUp}
              onPointerCancel={() => setDrag(null)}
              onContextMenu={handleCanvasContextMenu}
            >
              <img
                className="mfbe-ocr-page-image"
                src={pageImageUrl}
                alt={t('ocrEditor.pages.pageLabel', { num: activePageIndex + 1 })}
                fetchPriority="high"
                draggable={false}
                data-testid="ocr-page-image"
                onLoad={(event) => {
                  const img = event.currentTarget;
                  if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                    setNaturalSize({ width: img.naturalWidth, height: img.naturalHeight });
                  }
                }}
              />

              {isLegacyPageCover ? (
                <div className="mfbe-ocr-full-cover-badge" data-testid="ocr-page-full-cover-badge">
                  {`\u2605 ${t('ocrEditor.area.coverBadge')}`}
                </div>
              ) : null}

              <div
                className={`mfbe-ocr-area-layer${hideAreaOverlays ? ' mfbe-ocr-canvas-hide-overlays' : ''}`}
                data-testid="ocr-area-layer"
                data-overlays-hidden={hideAreaOverlays ? 'true' : 'false'}
              >
                {page.areas.map((area) => {
                  const isSelected = area.id === selectedAreaId;
                  const isAreaCover =
                    cover?.kind === 'area' && cover.pageId === page.id && cover.areaId === area.id;
                  const activeRect =
                    (drag?.kind === 'move' || drag?.kind === 'resize') && drag.areaId === area.id
                      ? drag.preview
                      : area.rect;
                  const isTextual = area.type === 'text';
                  const langIssue = isTextual ? resolveSpecLangIssue(area.language) : null;
                  const langIssueKind: 'missing' | 'disabled' | null = langIssue?.kind ?? null;
                  const langBadgeInfo = isTextual
                    ? resolveAreaLanguageBadge(
                        t,
                        ocrState.project,
                        area.language,
                        langIssueKind,
                        false,
                      )
                    : null;
                  const effectiveRole = effectiveAreaSemanticRole(area);
                  const nearTopEdge = activeRect.y < 0.035;
                  const spansPageHeight = nearTopEdge && activeRect.y + activeRect.h > 0.965;
                  const badgesPosClass = spansPageHeight
                    ? ' mfbe-ocr-area-badges-corner'
                    : nearTopEdge
                      ? ' mfbe-ocr-area-badges-below'
                      : '';

                  return (
                    <div
                      key={area.id}
                      className={[
                        'mfbe-ocr-area',
                        `mfbe-ocr-area-${area.type}`,
                        isSelected ? 'mfbe-ocr-area-selected' : '',
                      ]
                        .filter(Boolean)
                        .join(' ')}
                      style={{
                        left: `${activeRect.x * 100}%`,
                        top: `${activeRect.y * 100}%`,
                        width: `${activeRect.w * 100}%`,
                        height: `${activeRect.h * 100}%`,
                      }}
                      data-testid={`ocr-area-${area.id}`}
                      data-area-id={area.id}
                      data-area-type={area.type}
                      data-area-order={area.order}
                      data-semantic-role={effectiveRole}
                      data-selected={isSelected ? 'true' : 'false'}
                      data-cover={isAreaCover ? 'true' : 'false'}
                      data-stale={area.recognition?.stale ? 'true' : 'false'}
                      onContextMenu={(event) => handleAreaContextMenu(event, area)}
                    >
                      <div
                        className={`mfbe-ocr-area-badges${badgesPosClass}`}
                        data-testid={`ocr-area-badges-${area.id}`}
                      >
                        {area.type !== 'ignored' ? (
                          <span
                            className="mfbe-ocr-badge mfbe-ocr-badge-order"
                            data-testid={`ocr-area-order-${area.id}`}
                          >
                            {area.order}
                          </span>
                        ) : !isSelected ? (
                          <span
                            className="mfbe-ocr-badge mfbe-ocr-badge-ignored"
                            data-testid={`ocr-area-order-${area.id}`}
                          >
                            ×
                          </span>
                        ) : null}
                        {!isSelected && langIssueKind ? (
                          <span
                            className="mfbe-ocr-badge mfbe-ocr-badge-warn"
                            data-testid="ocr-area-lang-warning"
                            data-area-id={area.id}
                            data-issue={langIssueKind}
                            title={t(
                              langIssueKind === 'missing'
                                ? 'tip.ocrTraining.areaLangMissingWarning'
                                : 'tip.ocrTraining.areaLangDisabledWarning',
                              { code: langIssue?.code ?? area.language },
                            )}
                          >
                            {t(
                              langIssueKind === 'missing'
                                ? 'ocrTraining.area.warningMissing'
                                : 'ocrTraining.area.warningDisabled',
                            )}
                          </span>
                        ) : null}
                        {isSelected ? (
                          <>
                            <span className="mfbe-ocr-badge mfbe-ocr-badge-type">
                              {t(`ocrEditor.area.types.${area.type}`)}
                            </span>
                            {langBadgeInfo ? (
                              <span
                                className={`mfbe-ocr-badge${langIssueKind ? ' mfbe-ocr-badge-warn' : langBadgeInfo.isProjectFont ? ' mfbe-ocr-badge-project-font' : ''}`}
                                data-testid={`ocr-area-lang-${area.id}`}
                                data-project-font={langBadgeInfo.isProjectFont ? 'true' : undefined}
                              >
                                {langBadgeInfo.label}
                              </span>
                            ) : null}
                            {langIssueKind ? (
                              <span
                                className="mfbe-ocr-badge mfbe-ocr-badge-warn"
                                data-testid="ocr-area-lang-warning"
                                data-area-id={area.id}
                                data-issue={langIssueKind}
                                title={t(
                                  langIssueKind === 'missing'
                                    ? 'tip.ocrTraining.areaLangMissingWarning'
                                    : 'tip.ocrTraining.areaLangDisabledWarning',
                                  { code: langIssue?.code ?? area.language },
                                )}
                              >
                                {t(
                                  langIssueKind === 'missing'
                                    ? 'ocrTraining.area.warningMissing'
                                    : 'ocrTraining.area.warningDisabled',
                                )}
                              </span>
                            ) : null}
                            {area.type === 'text' && effectiveRole !== 'body' ? (
                              <span
                                className="mfbe-ocr-badge mfbe-ocr-badge-section-title"
                                data-testid={`ocr-area-role-${area.id}`}
                                data-role={effectiveRole}
                              >
                                {t(`ocrEditor.area.roles.${effectiveRole}`)}
                              </span>
                            ) : null}
                            {isAreaCover ? (
                              <span
                                className="mfbe-ocr-badge mfbe-ocr-badge-cover"
                                data-testid={`ocr-area-cover-badge-${area.id}`}
                              >
                                {`\u2605 ${t('ocrEditor.area.coverBadge')}`}
                              </span>
                            ) : null}
                            {area.recognition?.stale ? (
                              <span
                                className="mfbe-ocr-badge mfbe-ocr-badge-stale"
                                data-testid={`ocr-area-stale-${area.id}`}
                              >
                                {t('ocrEditor.area.staleBadge')}
                              </span>
                            ) : area.recognition?.userEdited ? (
                              <span className="mfbe-ocr-badge mfbe-ocr-badge-edited">
                                {t('ocrEditor.area.editedBadge')}
                              </span>
                            ) : area.recognition ? (
                              <span className="mfbe-ocr-badge mfbe-ocr-badge-ocr">
                                {t('ocrEditor.pages.recognizedBadge')}
                              </span>
                            ) : null}
                          </>
                        ) : null}
                      </div>

                      {isSelected && activeTool === 'select' && !runLocked
                        ? RESIZE_HANDLES.map((handle) => (
                            <div
                              key={handle}
                              role="button"
                              tabIndex={-1}
                              {...tip(t('tip.ocrEditor.toolSelect'))}
                              className={`mfbe-ocr-handle mfbe-ocr-handle-${handle}`}
                              data-testid={`ocr-area-handle-${area.id}-${handle}`}
                              onPointerDown={(event) =>
                                handleResizePointerDown(event, area, handle)
                              }
                            />
                          ))
                        : null}
                    </div>
                  );
                })}

                {drag?.kind === 'draw' && drag.current ? (
                  <div
                    className={`mfbe-ocr-area mfbe-ocr-area-${drag.areaType} mfbe-ocr-area-draft`}
                    style={{
                      left: `${drag.current.x * 100}%`,
                      top: `${drag.current.y * 100}%`,
                      width: `${drag.current.w * 100}%`,
                      height: `${drag.current.h * 100}%`,
                    }}
                    data-testid="ocr-area-draft"
                  />
                ) : null}

                {isCutTool ? (
                  <div
                    className={`mfbe-ocr-cut-guideline ${
                      activeTool === 'cutVertical'
                        ? 'mfbe-ocr-cut-guideline-vertical'
                        : 'mfbe-ocr-cut-guideline-horizontal'
                    }`}
                    style={
                      activeTool === 'cutVertical'
                        ? { left: `${cutRatio * 100}%` }
                        : { top: `${cutRatio * 100}%` }
                    }
                    data-testid="ocr-cut-guideline"
                    data-orientation={activeTool === 'cutVertical' ? 'vertical' : 'horizontal'}
                    data-ratio={cutRatio.toFixed(3)}
                    onPointerDown={(event) => {
                      if (runLocked || event.button !== 0) return;
                      event.preventDefault();
                      event.stopPropagation();
                      canvasRef.current?.setPointerCapture(event.pointerId);
                      setDrag({
                        kind: 'cut',
                        orientation: activeTool === 'cutVertical' ? 'vertical' : 'horizontal',
                      });
                    }}
                  />
                ) : null}
              </div>
            </div>
          </div>
        </div>

        <OcrVerificationPane />
      </div>

      {contextMenu && menuArea ? (
        <PopupMenu
          testId="ocr-area-context-menu"
          ariaLabel={t(`ocrEditor.area.types.${menuArea.type}`)}
          position={{ x: contextMenu.x, y: contextMenu.y }}
          onClose={() => setContextMenu(null)}
          items={contextMenuItems}
        />
      ) : null}

      {canvasContextMenu && page ? (
        <PopupMenu
          testId="ocr-canvas-context-menu"
          ariaLabel={t('ocrEditor.pages.pageLabel', { num: activePageIndex + 1 })}
          position={canvasContextMenu}
          onClose={() => setCanvasContextMenu(null)}
          items={canvasContextMenuItems}
        />
      ) : null}
    </div>
  );
}

export default OcrPageView;
