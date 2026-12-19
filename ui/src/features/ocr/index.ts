/**
 * Static Manual OCR Editor feature registration and lazy workspace bridge
 * (feature 025, T026; FR-002a, FR-008, FR-009, D4).
 *
 * Lives in the main bundle (`index-*.js`) and MUST NEVER statically import anything under
 * `features/ocr/workspace/` or `views/ocr/`. Every workspace action loads the lazy `ocr-editor`
 * chunk on demand via `import('./workspace/ocrWorkspaceCommands')`.
 */

import {
  setOcrConfirmDiscardHandler,
  switchView,
  type Command,
  type CommandContext,
  type CommandRegistry,
} from '@/app/commands';
import { ocrProjectFileTypes } from '@/dialogs/fileTypes';
import { showArchiveBookChooser } from '@/dialogs/show';
import type { FileFeature } from '@/features/file/fileCommands';
import { pdfImportReason } from '@/features/pdf/importCommand';
import type { AppStore } from '@/model/store';
import type { ArchiveChoice, PdfImportEntry } from '@/rpc/types';

import {
  activeOcrPage,
  countOcrUncertainWords,
  hasAnyOcrAreas,
  hasRecognizableOcrAreas,
  selectedOcrArea,
  type OcrTool,
} from './ocrSessionModel';

export {
  OCR_MODE_ALLOWED_COMMANDS,
  OCR_MODE_HIDDEN_COMMANDS,
  OCR_MODE_VIEWS,
  isCommandAllowedInOcrMode,
  isCommandVisibleInOcrMode,
  isCommandVisibleOutsideOcrMode,
  isOcrMenuVisible,
} from './ocrModePolicy';
export { ocrRenderUrl, type OcrRenderKind, type OcrRenderUrlOptions } from './ocrPreviewUrls';
export {
  addOcrAiAreaRef,
  clearOcrAiAreaRefs,
  consumePendingOcrAiPrompt,
  isOcrAiEnabled,
  removeOcrAiAreaRef,
  requestOcrAiPrompt,
  subscribeOcrAiPrompts,
  type OcrAiPromptRequest,
} from './ocrAiChannel';
export {
  activeOcrPage,
  countOcrUncertainWords,
  createOcrUiState,
  defaultOcrToolForPage,
  hasActiveOcrCleanup,
  hasAnyOcrAreas,
  hasRecognizableOcrAreas,
  proposedOcrProjectSavePath,
  pruneOcrAiAreaRefs,
  reconcileOcrActiveTool,
  selectedOcrArea,
  syncOcrDescriptionDocument,
  type CreateOcrUiStateParams,
  type OcrAiAreaRef,
  type OcrEditorUiState,
  type OcrTool,
  type OcrVerificationDock,
  type OcrZoomMode,
} from './ocrSessionModel';

export interface StartOcrFromPdfParams {
  path?: string;
  entry?: string;
  fromPdfImportToken?: string;
  fbdPath?: string;
}

/** Static bridge contract mirroring `PackageFileBridge` so `FileFeature` and `pdf-import` stay decoupled from the lazy `ocr-editor` chunk. */
export interface OcrFileBridgeApi {
  startFromPdf(ctx: CommandContext, params: StartOcrFromPdfParams): Promise<boolean>;
  openProject(ctx: CommandContext, path: string): Promise<boolean>;
  saveProject(ctx: CommandContext, saveAs?: boolean): Promise<boolean>;
  saveProjectAs(ctx: CommandContext): Promise<boolean>;
  closeToFb2(ctx: CommandContext): Promise<void>;
  confirmDiscard(ctx: CommandContext): Promise<boolean>;
}

const loadWorkspace = () => import('./workspace/ocrWorkspaceCommands');

const ocrFilesByStore = new WeakMap<AppStore, FileFeature>();

/** Returns the `FileFeature` bound to `store` when `registerOcrFeature` ran (used by the lazy workspace). */
export function getOcrFilesFeature(store: AppStore): FileFeature | undefined {
  return ocrFilesByStore.get(store);
}

/** Static singleton bridge forwarding lifecycle operations lazily to `ocr-editor`. */
export const OcrFileBridge: OcrFileBridgeApi = {
  async startFromPdf(ctx, params) {
    const mod = await loadWorkspace();
    return mod.startFromPdf(ctx, params);
  },
  async openProject(ctx, path) {
    const mod = await loadWorkspace();
    return mod.openProject(ctx, path);
  },
  async saveProject(ctx, saveAs = false) {
    const mod = await loadWorkspace();
    return mod.saveProject(ctx, saveAs);
  },
  async saveProjectAs(ctx) {
    const mod = await loadWorkspace();
    return mod.saveProject(ctx, true);
  },
  async closeToFb2(ctx) {
    const mod = await loadWorkspace();
    await mod.closeOcrToFb2(ctx);
  },
  async confirmDiscard(ctx) {
    const state = ctx.store.getState();
    if (state.editorMode !== 'ocr' || (!state.ocrState?.modified && !state.modified)) return true;
    const mod = await loadWorkspace();
    return mod.confirmDiscardOcrProject(ctx);
  },
};

const isConnected = (ctx: CommandContext): boolean =>
  ctx.rpc !== null && ctx.store.getState().connection === 'connected';

const inOcrMode = (ctx: CommandContext): boolean =>
  ctx.store.getState().editorMode === 'ocr' && ctx.store.getState().ocrState !== null;

const hasActiveOcrPage = (ctx: CommandContext): boolean =>
  inOcrMode(ctx) && activeOcrPage(ctx.store.getState().ocrState) !== null;

const hasOcrPages = (ctx: CommandContext): boolean =>
  inOcrMode(ctx) && (ctx.store.getState().ocrState?.project.pages.length ?? 0) > 0;

const baseName = (filePath: string): string =>
  filePath.slice(Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\')) + 1);

async function chooseArchivePdf(
  ctx: CommandContext,
  path: string,
  pdfs: PdfImportEntry[],
): Promise<string | null> {
  if (pdfs.length === 1) return pdfs[0]!.entry;
  const choice: ArchiveChoice = {
    archive: path,
    books: pdfs.map(({ entry, size }) => {
      const at = entry.lastIndexOf('/');
      return {
        entry,
        name: entry.slice(at + 1),
        folder: at >= 0 ? entry.slice(0, at) : '',
        size,
        kind: 'pdf',
      };
    }),
    otherFiles: 0,
    booksTotal: pdfs.length,
  };
  return showArchiveBookChooser(ctx.dialogs, choice, baseName(path));
}

function toolCommand(
  id: string,
  tool: OcrTool,
  labelKey: string,
  descriptionKey: string,
  overrides: Pick<Command, 'enabled' | 'unavailableReason'> = {},
): Command {
  return {
    id,
    group: 'tools',
    labelKey,
    descriptionKey,
    visible: inOcrMode,
    enabled: overrides.enabled ?? hasActiveOcrPage,
    ...(overrides.unavailableReason ? { unavailableReason: overrides.unavailableReason } : {}),
    checked: (ctx) => ctx.store.getState().ocrState?.activeTool === tool,
    checkStyle: 'radio',
    run: async (ctx) => {
      const mod = await loadWorkspace();
      mod.setActiveTool(ctx.store, tool);
    },
  };
}

/**
 * Registers all static Manual OCR commands (`file.openOcrProject`, `file.importPdfManualOcr`,
 * `view.page`, and `ocr.*`) and binds `OcrFileBridge` onto `FileFeature` and `confirmDiscardChanges`.
 */
export function registerOcrFeature(
  commands: CommandRegistry,
  files: FileFeature,
  store: AppStore,
): void {
  ocrFilesByStore.set(store, files);
  files.setOcrBridge(OcrFileBridge);
  setOcrConfirmDiscardHandler(store, (ctx) => OcrFileBridge.confirmDiscard(ctx));

  const list: Command[] = [
    {
      id: 'file.openOcrProject',
      group: 'file',
      labelKey: 'menu.file.openOcrProject',
      enabled: isConnected,
      run: async (ctx) => {
        const rpc = ctx.rpc;
        if (!rpc || !(await files.confirmDiscardChanges(ctx))) return;
        const { paths } = await rpc.call('dialog.openFile', {
          title: ctx.t('ocrEditor.dialogs.openTitle'),
          filters: ocrProjectFileTypes(ctx.t, true),
          selectedFilter: 0,
          role: 'document',
        });
        const chosen = paths[0];
        if (!chosen) return;
        const current = ctx.store.getState();
        if (current.editorMode === 'ocr' && current.ocrState?.projectPath === chosen) {
          window.focus();
          return;
        }
        await OcrFileBridge.openProject(ctx, chosen);
      },
    },
    {
      id: 'file.importPdfManualOcr',
      group: 'file',
      labelKey: 'menu.file.importPdfManualOcr',
      tooltipKey: 'cmd.file.importPdfManualOcr.tooltip',
      descriptionKey: 'cmd.file.importPdfManualOcr.description',
      icon: 'id_file_new_ocr',
      enabled: isConnected,
      run: async (ctx) => {
        const rpc = ctx.rpc;
        if (!rpc || !(await files.confirmDiscardChanges(ctx))) return;
        const { paths } = await rpc.call('dialog.openFile', {
          title: ctx.t('pdfImport.openTitle'),
          filters: [
            { name: ctx.t('pdfImport.filterAll'), extensions: ['pdf', 'zip'] },
            { name: ctx.t('pdfImport.filterPdf'), extensions: ['pdf'] },
            { name: ctx.t('pdfImport.filterZip'), extensions: ['zip'] },
          ],
          selectedFilter: 0,
        });
        const path = paths[0];
        if (!path) return;
        let entry: string | undefined;
        try {
          const begun = await rpc.call('pdfImport.begin', { path });
          if (begun.archive) {
            const chosen = await chooseArchivePdf(ctx, path, begun.archive.pdfs);
            if (!chosen) return;
            entry = chosen;
          } else if (begun.token) {
            await rpc.call('pdfImport.end', { token: begun.token }).catch(() => undefined);
          }
        } catch (error) {
          await ctx.dialogs.showMessage({
            text: ctx.t('pdfImport.importFailed', { path, reason: pdfImportReason(ctx, error) }),
            caption: ctx.t('pdfImport.importCaption'),
            icon: 'error',
            testId: 'dialog-pdf-import-failed',
          });
          return;
        }
        await OcrFileBridge.startFromPdf(ctx, { path, entry });
      },
    },
    {
      id: 'view.page',
      group: 'view',
      labelKey: 'menu.view.page',
      descriptionKey: 'tip.views.page',
      visible: inOcrMode,
      enabled: inOcrMode,
      checked: (ctx) => ctx.store.getState().activeView === 'page',
      checkStyle: 'radio',
      run: (ctx) => {
        switchView(ctx, 'page');
      },
    },

    // Area & cut tools
    toolCommand('ocr.toolSelect', 'select', 'menu.ocr.toolSelect', 'tip.ocrEditor.toolSelect', {
      enabled: (ctx) =>
        inOcrMode(ctx) && (activeOcrPage(ctx.store.getState().ocrState)?.areas.length ?? 0) > 0,
      unavailableReason: (ctx) => ctx.t('ocrEditor.unavailable.noAreasToSelect'),
    }),
    toolCommand(
      'ocr.toolDrawText',
      'drawText',
      'menu.ocr.toolDrawText',
      'tip.ocrEditor.toolDrawText',
    ),
    toolCommand(
      'ocr.toolDrawNotes',
      'drawNotes',
      'menu.ocr.toolDrawNotes',
      'tip.ocrEditor.toolDrawNotes',
    ),
    toolCommand(
      'ocr.toolDrawImage',
      'drawImage',
      'menu.ocr.toolDrawImage',
      'tip.ocrEditor.toolDrawImage',
    ),
    toolCommand(
      'ocr.toolDrawIgnored',
      'drawIgnored',
      'menu.ocr.toolDrawIgnored',
      'tip.ocrEditor.toolDrawIgnored',
    ),
    toolCommand(
      'ocr.toolCutVertical',
      'cutVertical',
      'menu.ocr.toolCutVertical',
      'tip.ocrEditor.toolCutVertical',
    ),
    toolCommand(
      'ocr.toolCutHorizontal',
      'cutHorizontal',
      'menu.ocr.toolCutHorizontal',
      'tip.ocrEditor.toolCutHorizontal',
    ),

    // Layout & recognition
    {
      id: 'ocr.analyzeLayout',
      group: 'tools',
      labelKey: 'menu.ocr.analyzeLayout',
      descriptionKey: 'tip.ocrEditor.analyze',
      visible: inOcrMode,
      enabled: hasOcrPages,
      run: async (ctx) => {
        const mod = await loadWorkspace();
        await mod.runAnalyzeLayoutCommand(ctx);
      },
    },
    {
      id: 'ocr.recognizeArea',
      group: 'tools',
      labelKey: 'menu.ocr.recognizeArea',
      descriptionKey: 'tip.ocrEditor.recognize',
      visible: inOcrMode,
      enabled: (ctx) => {
        const area = selectedOcrArea(ctx.store.getState().ocrState);
        return inOcrMode(ctx) && (area?.type === 'text' || area?.type === 'notes');
      },
      run: async (ctx) => {
        const ocr = ctx.store.getState().ocrState;
        if (!ocr?.activePageId || !ocr.selectedAreaId) return;
        const mod = await loadWorkspace();
        await mod.recognizeArea(ctx, ocr.activePageId, ocr.selectedAreaId, { reRecognize: false });
      },
    },
    {
      id: 'ocr.reRecognizeArea',
      group: 'tools',
      labelKey: 'menu.ocr.reRecognizeArea',
      descriptionKey: 'tip.ocrEditor.recognize',
      visible: inOcrMode,
      enabled: (ctx) => {
        const area = selectedOcrArea(ctx.store.getState().ocrState);
        return (
          inOcrMode(ctx) &&
          (area?.type === 'text' || area?.type === 'notes') &&
          area.recognition !== null
        );
      },
      run: async (ctx) => {
        const ocr = ctx.store.getState().ocrState;
        if (!ocr?.activePageId || !ocr.selectedAreaId) return;
        const mod = await loadWorkspace();
        await mod.recognizeArea(ctx, ocr.activePageId, ocr.selectedAreaId, { reRecognize: true });
      },
    },
    {
      id: 'ocr.extractEmbeddedText',
      group: 'tools',
      labelKey: 'menu.ocr.extractEmbeddedText',
      descriptionKey: 'tip.ocrEditor.recognize',
      visible: inOcrMode,
      enabled: (ctx) => {
        const ocr = ctx.store.getState().ocrState;
        const page = activeOcrPage(ocr);
        const area = selectedOcrArea(ocr);
        return (
          inOcrMode(ctx) &&
          Boolean(page?.hasEmbeddedText) &&
          (area?.type === 'text' || area?.type === 'notes')
        );
      },
      run: async (ctx) => {
        const ocr = ctx.store.getState().ocrState;
        if (!ocr?.activePageId || !ocr.selectedAreaId) return;
        const mod = await loadWorkspace();
        await mod.extractEmbeddedText(ctx, ocr.activePageId, ocr.selectedAreaId);
      },
    },
    {
      id: 'ocr.recognizeScope',
      group: 'tools',
      labelKey: 'menu.ocr.recognizeScope',
      descriptionKey: 'tip.ocrEditor.recognize',
      visible: inOcrMode,
      enabled: (ctx) => inOcrMode(ctx) && hasRecognizableOcrAreas(ctx.store.getState().ocrState),
      unavailableReason: (ctx) => ctx.t('ocrEditor.unavailable.noRecognizableAreas'),
      run: async (ctx) => {
        const mod = await loadWorkspace();
        await mod.runRecognizeScopeCommand(ctx);
      },
    },

    // Templates & clear
    {
      id: 'ocr.saveTemplate',
      group: 'tools',
      labelKey: 'menu.ocr.saveTemplate',
      descriptionKey: 'tip.ocrEditor.templates',
      visible: inOcrMode,
      enabled: (ctx) => {
        const page = activeOcrPage(ctx.store.getState().ocrState);
        return inOcrMode(ctx) && (page?.areas.length ?? 0) > 0;
      },
      unavailableReason: (ctx) => ctx.t('ocrEditor.unavailable.noPageAreasForTemplate'),
      run: async (ctx) => {
        const mod = await loadWorkspace();
        await mod.runSaveTemplateCommand(ctx);
      },
    },
    {
      id: 'ocr.manageTemplates',
      group: 'tools',
      labelKey: 'menu.ocr.manageTemplates',
      descriptionKey: 'tip.ocrEditor.templates',
      visible: inOcrMode,
      enabled: inOcrMode,
      run: async (ctx) => {
        const mod = await loadWorkspace();
        await mod.runManageTemplatesCommand(ctx);
      },
    },
    {
      id: 'ocr.clearAreas',
      group: 'tools',
      labelKey: 'menu.ocr.clearAreas',
      descriptionKey: 'tip.ocrEditor.clear',
      visible: inOcrMode,
      enabled: (ctx) => inOcrMode(ctx) && hasAnyOcrAreas(ctx.store.getState().ocrState),
      unavailableReason: (ctx) => ctx.t('ocrEditor.unavailable.noAreasToClear'),
      run: async (ctx) => {
        const mod = await loadWorkspace();
        await mod.runClearAreasCommand(ctx);
      },
    },

    // Preprocessing
    {
      id: 'ocr.rotateCw',
      group: 'tools',
      labelKey: 'menu.ocr.rotateCw',
      descriptionKey: 'tip.ocrEditor.rotateCw',
      visible: inOcrMode,
      enabled: hasActiveOcrPage,
      run: async (ctx) => {
        const ocr = ctx.store.getState().ocrState;
        if (!ocr?.activePageId) return;
        const targets = ocr.selectedPageIds.length > 0 ? ocr.selectedPageIds : [ocr.activePageId];
        const mod = await loadWorkspace();
        await mod.rotatePages(ctx, targets, 90);
      },
    },
    {
      id: 'ocr.rotateCcw',
      group: 'tools',
      labelKey: 'menu.ocr.rotateCcw',
      descriptionKey: 'tip.ocrEditor.rotateCcw',
      visible: inOcrMode,
      enabled: hasActiveOcrPage,
      run: async (ctx) => {
        const ocr = ctx.store.getState().ocrState;
        if (!ocr?.activePageId) return;
        const targets = ocr.selectedPageIds.length > 0 ? ocr.selectedPageIds : [ocr.activePageId];
        const mod = await loadWorkspace();
        await mod.rotatePages(ctx, targets, 270);
      },
    },
    {
      id: 'ocr.rotate180',
      group: 'tools',
      labelKey: 'menu.ocr.rotate180',
      descriptionKey: 'tip.ocrEditor.rotateCw',
      visible: inOcrMode,
      enabled: hasActiveOcrPage,
      run: async (ctx) => {
        const ocr = ctx.store.getState().ocrState;
        if (!ocr?.activePageId) return;
        const targets = ocr.selectedPageIds.length > 0 ? ocr.selectedPageIds : [ocr.activePageId];
        const mod = await loadWorkspace();
        await mod.rotatePages(ctx, targets, 180);
      },
    },
    {
      id: 'ocr.autoRotate',
      group: 'tools',
      labelKey: 'menu.ocr.autoRotate',
      descriptionKey: 'tip.ocrEditor.rotateCw',
      visible: inOcrMode,
      enabled: hasOcrPages,
      run: async (ctx) => {
        const mod = await loadWorkspace();
        await mod.runAutoRotateCommand(ctx);
      },
    },
    {
      id: 'ocr.autoDeskew',
      group: 'tools',
      labelKey: 'menu.ocr.autoDeskew',
      descriptionKey: 'tip.ocrEditor.deskew',
      visible: inOcrMode,
      enabled: hasOcrPages,
      run: async (ctx) => {
        const mod = await loadWorkspace();
        await mod.runAutoDeskewCommand(ctx);
      },
    },
    {
      id: 'ocr.splitPage',
      group: 'tools',
      labelKey: 'menu.ocr.splitPage',
      descriptionKey: 'tip.ocrEditor.split',
      visible: inOcrMode,
      enabled: hasOcrPages,
      run: async (ctx) => {
        const mod = await loadWorkspace();
        await mod.runSplitPagesCommand(ctx);
      },
    },
    {
      id: 'ocr.insertPagesBefore',
      group: 'tools',
      labelKey: 'menu.ocr.insertPagesBefore',
      descriptionKey: 'tip.ocrEditor.insertPagesBefore',
      visible: inOcrMode,
      enabled: hasActiveOcrPage,
      run: async (ctx) => {
        const pageId = ctx.store.getState().ocrState?.activePageId;
        if (!pageId) return;
        const mod = await loadWorkspace();
        await mod.insertPagesFromFiles(ctx, pageId, 'before');
      },
    },
    {
      id: 'ocr.insertPagesAfter',
      group: 'tools',
      labelKey: 'menu.ocr.insertPagesAfter',
      descriptionKey: 'tip.ocrEditor.insertPagesAfter',
      visible: inOcrMode,
      enabled: hasActiveOcrPage,
      run: async (ctx) => {
        const pageId = ctx.store.getState().ocrState?.activePageId;
        if (!pageId) return;
        const mod = await loadWorkspace();
        await mod.insertPagesFromFiles(ctx, pageId, 'after');
      },
    },
    {
      id: 'ocr.insertPageClipboard',
      group: 'tools',
      labelKey: 'menu.ocr.insertPageClipboard',
      descriptionKey: 'tip.ocrEditor.insertPageClipboard',
      visible: inOcrMode,
      enabled: hasActiveOcrPage,
      run: async (ctx) => {
        const pageId = ctx.store.getState().ocrState?.activePageId;
        if (!pageId) return;
        const mod = await loadWorkspace();
        await mod.insertPageFromClipboard(ctx, pageId, 'after');
      },
    },
    {
      id: 'ocr.replacePageImage',
      group: 'tools',
      labelKey: 'menu.ocr.replacePageImage',
      descriptionKey: 'tip.ocrEditor.replacePageImage',
      visible: inOcrMode,
      enabled: hasActiveOcrPage,
      run: async (ctx) => {
        const pageId = ctx.store.getState().ocrState?.activePageId;
        if (!pageId) return;
        const mod = await loadWorkspace();
        await mod.replacePageImage(ctx, pageId);
      },
    },
    {
      id: 'ocr.extractPagePng',
      group: 'tools',
      labelKey: 'menu.ocr.extractPagePng',
      descriptionKey: 'tip.ocrEditor.extractPagePng',
      visible: inOcrMode,
      enabled: hasActiveOcrPage,
      run: async (ctx) => {
        const pageId = ctx.store.getState().ocrState?.activePageId;
        if (!pageId) return;
        const mod = await loadWorkspace();
        await mod.extractPageToPng(ctx, pageId);
      },
    },
    {
      id: 'ocr.copyPageImage',
      group: 'tools',
      labelKey: 'menu.ocr.copyPageImage',
      descriptionKey: 'tip.ocrEditor.copyPageImage',
      visible: inOcrMode,
      enabled: hasActiveOcrPage,
      run: async (ctx) => {
        const pageId = ctx.store.getState().ocrState?.activePageId;
        if (!pageId) return;
        const mod = await loadWorkspace();
        await mod.copyPageToClipboard(ctx, pageId);
      },
    },
    {
      id: 'ocr.deletePages',
      group: 'tools',
      labelKey: 'menu.ocr.deletePages',
      descriptionKey: 'tip.ocrEditor.deletePages',
      visible: inOcrMode,
      enabled: (ctx) => {
        const ocr = ctx.store.getState().ocrState;
        if (!inOcrMode(ctx) || !ocr || ocr.project.pages.length <= 1) return false;
        const targetCount = ocr.selectedPageIds.length > 0 ? ocr.selectedPageIds.length : 1;
        return ocr.project.pages.length - targetCount >= 1;
      },
      run: async (ctx) => {
        const ocr = ctx.store.getState().ocrState;
        if (!ocr?.activePageId) return;
        const targets = ocr.selectedPageIds.length > 0 ? ocr.selectedPageIds : [ocr.activePageId];
        const mod = await loadWorkspace();
        await mod.deletePages(ctx, targets);
      },
    },
    {
      id: 'ocr.scanCleanup',
      group: 'tools',
      labelKey: 'menu.ocr.scanCleanup',
      descriptionKey: 'tip.ocrEditor.cleanup',
      visible: inOcrMode,
      enabled: hasActiveOcrPage,
      run: async (ctx) => {
        const mod = await loadWorkspace();
        await mod.runScanCleanupCommand(ctx);
      },
    },
    {
      id: 'ocr.resetPageTransforms',
      group: 'tools',
      labelKey: 'menu.ocr.resetPageTransforms',
      descriptionKey: 'tip.ocrEditor.resetPageTransforms',
      visible: inOcrMode,
      enabled: hasActiveOcrPage,
      run: async (ctx) => {
        const ocr = ctx.store.getState().ocrState;
        if (!ocr?.activePageId) return;
        const targets = ocr.selectedPageIds.length > 0 ? ocr.selectedPageIds : [ocr.activePageId];
        const mod = await loadWorkspace();
        await mod.resetPagesTransforms(ctx, targets);
      },
    },

    // Page state, cover, verification, generate
    {
      id: 'ocr.toggleIgnorePage',
      group: 'tools',
      labelKey: 'menu.ocr.toggleIgnorePage',
      descriptionKey: 'tip.ocrEditor.toggleIgnorePage',
      visible: inOcrMode,
      enabled: hasActiveOcrPage,
      checked: (ctx) => Boolean(activeOcrPage(ctx.store.getState().ocrState)?.ignored),
      run: async (ctx) => {
        const ocr = ctx.store.getState().ocrState;
        if (!ocr?.activePageId) return;
        const targets = ocr.selectedPageIds.length > 0 ? ocr.selectedPageIds : [ocr.activePageId];
        const mod = await loadWorkspace();
        mod.toggleIgnorePages(ctx, targets);
      },
    },
    {
      id: 'ocr.markPageAsImage',
      group: 'tools',
      labelKey: 'menu.ocr.markPageAsImage',
      descriptionKey: 'tip.ocrEditor.markPageAsImage',
      visible: inOcrMode,
      enabled: hasActiveOcrPage,
      run: async (ctx) => {
        const ocr = ctx.store.getState().ocrState;
        if (!ocr?.activePageId) return;
        const mod = await loadWorkspace();
        await mod.markPageAsImage(ctx, ocr.activePageId);
      },
    },
    {
      id: 'ocr.toggleCover',
      group: 'tools',
      labelKey: 'menu.ocr.toggleCover',
      descriptionKey: 'tip.ocrEditor.unsetCover',
      visible: inOcrMode,
      enabled: hasActiveOcrPage,
      checked: (ctx) => {
        const ocr = ctx.store.getState().ocrState;
        if (!ocr?.project.cover) return false;
        const area = selectedOcrArea(ocr);
        if (area?.type === 'image') {
          return (
            ocr.project.cover.kind === 'area' &&
            ocr.project.cover.pageId === ocr.activePageId &&
            ocr.project.cover.areaId === area.id
          );
        }
        return ocr.project.cover.kind === 'page' && ocr.project.cover.pageId === ocr.activePageId;
      },
      run: async (ctx) => {
        const mod = await loadWorkspace();
        await mod.toggleCoverForSelection(ctx);
      },
    },
    {
      id: 'ocr.nextUncertainWord',
      group: 'tools',
      labelKey: 'menu.ocr.nextUncertainWord',
      descriptionKey: 'tip.ocrEditor.nextUncertain',
      visible: inOcrMode,
      enabled: (ctx) => inOcrMode(ctx) && countOcrUncertainWords(ctx.store.getState().ocrState) > 0,
      unavailableReason: (ctx) => ctx.t('ocrEditor.unavailable.noUncertainWords'),
      run: async (ctx) => {
        const mod = await loadWorkspace();
        mod.jumpToNextUncertainWord(ctx);
      },
    },
    {
      id: 'ocr.toggleVerificationPane',
      group: 'view',
      labelKey: 'menu.ocr.toggleVerificationPane',
      descriptionKey: 'tip.ocrEditor.showPane',
      visible: inOcrMode,
      enabled: inOcrMode,
      checked: (ctx) => {
        const dock = ctx.store.getState().ocrState?.verificationDock;
        return dock !== undefined && dock !== 'hidden';
      },
      run: async (ctx) => {
        const mod = await loadWorkspace();
        mod.toggleVerificationDock(ctx.store);
      },
    },
    {
      id: 'ocr.generateFb2',
      group: 'tools',
      labelKey: 'menu.ocr.generateFb2',
      descriptionKey: 'tip.ocrEditor.generate',
      visible: inOcrMode,
      enabled: hasOcrPages,
      run: async (ctx) => {
        const mod = await loadWorkspace();
        await mod.runGenerateFb2Command(ctx);
      },
    },
  ];

  for (const command of list) commands.replace(command);
}
