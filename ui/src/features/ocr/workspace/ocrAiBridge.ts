/**
 * Feature 028 (US3 T039 + US4 T045; FR-015..FR-025): typed AI workspace bridge for Manual OCR
 * workflow tools (9 tools) and deferred OCR Font Training tools (5 tools).
 *
 * Lives exclusively inside the lazy `ocr-editor` chunk and is imported dynamically by
 * `ui/src/ai/assistant.ts` only during Manual OCR requests.
 *
 * Privacy & safety invariants:
 * - Never transmits scan images, line-crop PNGs, PDF bytes, `.traineddata` binary bytes, or raw
 *   OS filesystem paths to AI services.
 * - Strictly excludes blind numeric bounding-box creation/moving/resizing (Clarify Q4).
 * - Preserves existing recognized text when changing area language/font or applying templates.
 * - Gates heavy, global, destructive, and assembly operations behind in-chat `ActionProposalCard`.
 */

import type { AiBridgeRuntime } from '@/ai/assistant';
import type { OcrFontTrainingCatalogueDeps } from '@/ai/tools/ocrFontTraining';
import type { OcrScanCleanupPatch, OcrWorkflowCatalogueDeps } from '@/ai/tools/ocrWorkflow';
import { fullCoverPageIdOf, hasActiveOcrCleanup } from '@/features/ocr/ocrSessionModel';
import type {
  OcrLogicalPage,
  OcrProjectDocument,
  OcrScanCleanup,
  OcrSubstitutionRule,
  OcrTrainingSampleLine,
} from '@/rpc/types';
import type { OcrFontTrainingRunOutcome } from '@/views/ocr/OcrFontTrainingDialog';

import { normalizeProjectAccuracy } from './ocrAccuracyHelpers';
import { ensureOcrCatalogLoaded, getInstalledOcrPacks, getKnownOcrPacks } from './ocrCatalogStore';
import {
  generateDefaultProjectFontName,
  MAX_MULTI_LANGUAGE_TOKENS,
  MIN_AREA_TRAINING_CONFIRMED_LINES,
  MIN_TRAINING_CONFIRMED_LINES,
  mergeAdditiveTrainingLines,
  parseLanguageTokens,
  projectFontLanguageCode,
} from './ocrFontTrainingHelpers';
import { summarizeOcrProjectForGenerate } from './ocrTemplatesHelper';
import {
  analyzePagesDirect,
  applyAreaTextSubstitutions,
  applyCleanupToPages,
  applySubstitutionRulesToProject,
  applyTemplateToPageIds,
  autoDeskewPages,
  autoRotatePages,
  clearAreasForPageIds,
  createProjectTrainedFont,
  deleteProjectTrainedFont,
  effectiveAreaSemanticRole,
  extractEmbeddedText,
  flushSyncState,
  generateFb2FromOcrProject,
  markPageAsImage,
  openFontTrainingCommand,
  recognizeArea,
  recognizePages,
  removeArea,
  renameProjectTrainedFont,
  reorderArea,
  resetPageCleanup,
  resetPagesTransforms,
  rotatePages,
  saveProjectAccuracyConfig,
  setAreaLanguage,
  setAreaSemanticRole,
  setAreaType,
  setPageAsCover,
  setProjectDefaultTrainedFont,
  setProjectTrainedFontBaseLanguage,
  isHeadingSemanticRole,
  isValidSemanticRole,
  toggleIgnorePages,
  unsetCover,
  updateProjectFontSamples,
} from './ocrWorkspaceCommands';

const DEFAULT_CLEANUP_SETTINGS: OcrScanCleanup = {
  backgroundNorm: false,
  despeckle: false,
  brightness: 0,
  contrast: 0,
  invert: false,
  adaptiveBinarize: false,
  binarizeThreshold: 0,
  strokeWeight: 0,
};

function sanitizeSourceFileName(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const slash = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  return slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
}

function makeToolError(
  runtime: AiBridgeRuntime,
  code: string,
  message: string,
  extra?: { hint?: string; expected?: string },
): Error {
  if (runtime.toolError) return runtime.toolError(code, message, extra);
  return Object.assign(new Error(message), {
    name: 'ToolError',
    body: { code, message, ...(extra ?? {}) },
  });
}

function requireOcrState(runtime: AiBridgeRuntime) {
  const ocr = runtime.ctx.store.getState().ocrState;
  if (!ocr) {
    throw makeToolError(runtime, 'unavailable', 'No Manual OCR project is currently open.');
  }
  return ocr;
}

function pageByNumber(
  runtime: AiBridgeRuntime,
  project: OcrProjectDocument,
  pageNumber: number,
): OcrLogicalPage {
  const idx = Math.floor(pageNumber) - 1;
  const page = project.pages[idx];
  if (!page) {
    throw makeToolError(
      runtime,
      'invalidArguments',
      `Page ${pageNumber} is out of range (1..${project.pages.length}).`,
    );
  }
  return page;
}

function resolvePageIdsByNumbers(
  runtime: AiBridgeRuntime,
  project: OcrProjectDocument,
  pageNumbers: readonly number[],
): string[] {
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const num of pageNumbers) {
    const page = pageByNumber(runtime, project, num);
    if (!seen.has(page.id)) {
      seen.add(page.id);
      ids.push(page.id);
    }
  }
  return ids;
}

function pageRoleOf(
  page: OcrLogicalPage,
  fullCoverId: string | null,
): 'normal' | 'cover' | 'image' | 'ignored' {
  if (page.ignored) return 'ignored';
  if (fullCoverId && page.id === fullCoverId) return 'cover';
  if (page.areas.length === 1 && page.areas[0]?.type === 'image') return 'image';
  return 'normal';
}

function toCleanupView(cleanup: OcrScanCleanup | undefined) {
  const c = cleanup ?? DEFAULT_CLEANUP_SETTINGS;
  return {
    invert: Boolean(c.invert),
    normalizeBackground: Boolean(c.backgroundNorm),
    despeckle: Boolean(c.despeckle),
    brightness: c.brightness ?? 0,
    contrast: c.contrast ?? 0,
    adaptiveBinarize: Boolean(c.adaptiveBinarize),
    binarizeThreshold: c.binarizeThreshold ?? 0,
    strokeWeight: c.strokeWeight ?? 0,
  };
}

function mergeCleanupPatch(
  base: OcrScanCleanup | undefined,
  patch: OcrScanCleanupPatch | undefined,
): OcrScanCleanup {
  const cur = base ?? DEFAULT_CLEANUP_SETTINGS;
  return {
    backgroundNorm: patch?.normalizeBackground ?? cur.backgroundNorm,
    despeckle: patch?.despeckle ?? cur.despeckle,
    brightness: patch?.brightness ?? cur.brightness,
    contrast: patch?.contrast ?? cur.contrast,
    invert: patch?.invert ?? cur.invert,
    adaptiveBinarize: patch?.adaptiveBinarize ?? Boolean(cur.adaptiveBinarize),
    binarizeThreshold: patch?.binarizeThreshold ?? cur.binarizeThreshold ?? 0,
    strokeWeight: patch?.strokeWeight ?? cur.strokeWeight ?? 0,
  };
}

function countFontReferences(project: OcrProjectDocument, fontId: string): number {
  const ref = projectFontLanguageCode(fontId);
  let count = 0;
  for (const page of project.pages) {
    for (const area of page.areas) {
      if (parseLanguageTokens(area.language).includes(ref)) count += 1;
    }
  }
  return count;
}

/** In-memory text-only sample comparisons from runs completed during this session (keyed by sessionId:fontId:iteration). */
const recentTrainingComparisons = new Map<
  string,
  { lineId: string; rawBefore: string; after: string; groundTruth: string }[]
>();

const VALID_PACK_CODE_RE = /^[a-z]{2,3}(?:_[a-z]+)?$/i;

function buildContextSnippet(text: string, start: number, end: number, maxChars = 80): string {
  const rawWord = text.slice(start, end).replace(/\s+/g, ' ').trim();
  if (rawWord.length >= maxChars) return rawWord.slice(0, maxChars);
  const pad = Math.floor((maxChars - rawWord.length) / 2);
  const from = Math.max(0, start - pad);
  const to = Math.min(text.length, end + pad);
  const collapsed = text.slice(from, to).replace(/\s+/g, ' ').trim();
  return collapsed.length <= maxChars ? collapsed : collapsed.slice(0, maxChars);
}

function collectMetadataWarnings(runtime: AiBridgeRuntime): string[] {
  const titleInfo = runtime.ctx.store.getState().document?.description.titleInfo;
  const warnings: string[] = [];
  if (!titleInfo?.bookTitle?.trim()) {
    warnings.push('Book title is missing in Description metadata.');
  }
  const hasAuthor = (titleInfo?.authors ?? []).some(
    (a) =>
      Boolean(a.firstName?.trim()) || Boolean(a.lastName?.trim()) || Boolean(a.nickname?.trim()),
  );
  if (!hasAuthor) {
    warnings.push('Book author is missing in Description metadata.');
  }
  return warnings;
}

function checkLanguageTokens(
  runtime: AiBridgeRuntime,
  project: OcrProjectDocument,
  tokens: readonly string[],
): {
  languageIssues: { code: string; kind: 'missing' | 'disabled' }[];
  missingPacks: string[];
  disabledPacks: string[];
} {
  const installed = new Set(getInstalledOcrPacks(runtime.ctx.store).map((p) => p.code));
  const enabledList = runtime.ctx.store.getState().settings?.ocr?.enabledLanguages ?? [];
  const enabled = new Set(enabledList);
  const fontById = new Map((project.trainedFonts ?? []).map((f) => [f.id, f]));
  const needed = new Set<string>();

  const collectToken = (tok: string) => {
    if (!tok || tok === 'auto') return;
    if (tok.startsWith('project:')) {
      const font = fontById.get(tok.slice('project:'.length));
      if (font && !font.hasModel && font.baseLanguage) {
        needed.add(font.baseLanguage);
      }
      return;
    }
    needed.add(tok);
  };

  for (const tok of tokens) collectToken(tok);

  const missingPacks: string[] = [];
  const disabledPacks: string[] = [];
  const languageIssues: { code: string; kind: 'missing' | 'disabled' }[] = [];
  for (const code of needed) {
    if (!installed.has(code)) {
      missingPacks.push(code);
      languageIssues.push({ code, kind: 'missing' });
    } else if (enabled.size > 0 && !enabled.has(code)) {
      disabledPacks.push(code);
      languageIssues.push({ code, kind: 'disabled' });
    }
  }
  return { languageIssues, missingPacks, disabledPacks };
}

function checkLanguagePacksForScope(
  runtime: AiBridgeRuntime,
  project: OcrProjectDocument,
  pageIds: readonly string[],
  areaId?: string,
): {
  languageIssues: { code: string; kind: 'missing' | 'disabled' }[];
  missingPacks: string[];
  disabledPacks: string[];
} {
  const enabledList = runtime.ctx.store.getState().settings?.ocr?.enabledLanguages ?? [];
  const tokens: string[] = [];

  const collectSpec = (spec: string | undefined) => {
    const parsed = parseLanguageTokens(spec || 'auto');
    if (parsed.length === 0 || (parsed.length === 1 && parsed[0] === 'auto')) {
      const defTokens = parseLanguageTokens(project.defaultLanguage);
      if (defTokens.length > 0 && defTokens[0] !== 'auto') {
        tokens.push(...defTokens);
      } else {
        tokens.push(...enabledList);
      }
      return;
    }
    tokens.push(...parsed);
  };

  for (const page of project.pages) {
    if (!pageIds.includes(page.id)) continue;
    for (const area of page.areas) {
      if (areaId && area.id !== areaId) continue;
      if (area.type !== 'text') continue;
      collectSpec(area.language);
    }
  }

  return checkLanguageTokens(runtime, project, tokens);
}

export function createOcrAiBridges(runtime: AiBridgeRuntime): {
  ocrWorkflow: OcrWorkflowCatalogueDeps;
  ocrFontTraining: OcrFontTrainingCatalogueDeps;
} {
  const { ctx } = runtime;

  const ocrWorkflow: OcrWorkflowCatalogueDeps = {
    async getProjectStatus() {
      const ocr = requireOcrState(runtime);
      const { project } = ocr;
      await ensureOcrCatalogLoaded(ctx.rpc, ctx.store);
      const packs = getInstalledOcrPacks(ctx.store);
      const fullCoverId = fullCoverPageIdOf(project);
      const enabledLanguagePacks = ctx.store.getState().settings?.ocr?.enabledLanguages ?? [];

      const pageRoles = { normal: 0, cover: 0, image: 0, ignored: 0 };
      const areaCounts = {
        total: 0,
        text: 0,
        notes: 0,
        image: 0,
        ignored: 0,
        unrecognized: 0,
        stale: 0,
        userEdited: 0,
      };
      let totalUncertainWords = 0;

      for (const page of project.pages) {
        pageRoles[pageRoleOf(page, fullCoverId)] += 1;
        if (page.ignored) continue;
        for (const area of page.areas) {
          areaCounts.total += 1;
          if (area.type === 'text') {
            if (effectiveAreaSemanticRole(area) === 'note') areaCounts.notes += 1;
            else areaCounts.text += 1;
          } else if (area.type === 'image') areaCounts.image += 1;
          else areaCounts.ignored += 1;

          if (area.type === 'text') {
            if (!area.recognition) areaCounts.unrecognized += 1;
            else {
              if (area.recognition.stale) areaCounts.stale += 1;
              if (area.recognition.userEdited) areaCounts.userEdited += 1;
              totalUncertainWords += area.recognition.uncertainWords?.length ?? 0;
            }
          }
        }
      }

      const activePageIndex = project.pages.findIndex((p) => p.id === ocr.activePageId);
      const templatesRes = ctx.rpc
        ? await ctx.rpc.call('ocrTemplates.list', {}).catch(() => ({ templates: [] }))
        : { templates: [] };
      const genSummary = summarizeOcrProjectForGenerate(project);
      const blockers: string[] = [];
      const warnings: string[] = [];
      if (!genSummary.hasAnyContent) {
        blockers.push('No recognized text areas or image pages are ready for FB2 assembly.');
      }
      if (areaCounts.unrecognized > 0) {
        warnings.push(`${areaCounts.unrecognized} text/notes area(s) are not yet recognized.`);
      }
      if (areaCounts.stale > 0) {
        warnings.push(`${areaCounts.stale} recognized area(s) are stale after edits/transforms.`);
      }
      if (totalUncertainWords > 0) {
        warnings.push(`${totalUncertainWords} uncertain word(s) remain unreviewed.`);
      }
      warnings.push(...collectMetadataWarnings(runtime));

      const enabledSet = new Set(enabledLanguagePacks);
      return {
        sourceFileName: sanitizeSourceFileName(project.sourceFileName),
        totalPages: project.pages.length,
        activePageNumber: activePageIndex >= 0 ? activePageIndex + 1 : 0,
        activeAreaId: ocr.selectedAreaId,
        pageRoles,
        areaCounts,
        totalUncertainWords,
        defaultLanguage: project.defaultLanguage || 'auto',
        enabledLanguagePacks: [...enabledLanguagePacks],
        installedPacksSummary: packs.map((p) => ({
          code: p.code,
          enabled: enabledSet.size === 0 || enabledSet.has(p.code),
          fb2Lang: p.fb2Lang,
          script: p.script,
          bundled: p.bundled,
          modelPrecision: p.modelPrecision ?? 'unknown',
          trainable: Boolean(p.trainable),
        })),
        trainedFontCount: project.trainedFonts?.length ?? 0,
        savedTemplateNames: templatesRes.templates.map((t) => t.name),
        fb2Readiness: {
          ready: blockers.length === 0,
          blockers,
          warnings,
        },
      };
    },

    async listPages({ filter = 'all', includeCleanup, offset, limit }) {
      const ocr = requireOcrState(runtime);
      const { project } = ocr;
      const fullCoverId = fullCoverPageIdOf(project);

      const all = project.pages.map((page, index) => {
        const role = pageRoleOf(page, fullCoverId);
        let unrecognizedCount = 0;
        let staleCount = 0;
        let uncertainWordCount = 0;
        for (const area of page.areas) {
          if (area.type === 'text') {
            if (!area.recognition) unrecognizedCount += 1;
            else {
              if (area.recognition.stale) staleCount += 1;
              uncertainWordCount += area.recognition.uncertainWords?.length ?? 0;
            }
          }
        }
        const cleanupActive = hasActiveOcrCleanup(page.cleanup);
        return {
          pageNumber: index + 1,
          pageId: page.id,
          role,
          rotationDeg: page.transform.rotationCw,
          skewDeg: page.transform.skewDeg,
          areaCount: page.areas.length,
          unrecognizedCount,
          staleCount,
          uncertainWordCount,
          hasEmbeddedText: Boolean(page.hasEmbeddedText),
          cleanupActive,
          ...(includeCleanup || cleanupActive ? { cleanup: toCleanupView(page.cleanup) } : {}),
        };
      });

      const filtered = all.filter((item) => {
        switch (filter) {
          case 'unrecognized':
            return item.role === 'normal' && item.unrecognizedCount > 0;
          case 'stale':
            return item.staleCount > 0;
          case 'uncertain':
            return item.uncertainWordCount > 0;
          case 'cover':
            return item.role === 'cover';
          case 'image':
            return item.role === 'image';
          case 'ignored':
            return item.role === 'ignored';
          default:
            return true;
        }
      });

      const slice = filtered.slice(offset, offset + limit);
      return {
        filter,
        pages: slice,
        total: filtered.length,
        offset,
        limit,
        hasMore: offset + slice.length < filtered.length,
      };
    },

    async findUncertainWords({ pageNumbers, maxConfidence = 100, offset, limit }) {
      const ocr = requireOcrState(runtime);
      const { project } = ocr;
      const allowedPages = pageNumbers ? new Set(pageNumbers) : null;
      const items: {
        pageNumber: number;
        areaId: string;
        areaOrder: number;
        word: string;
        conf: number;
        contextSnippet: string;
      }[] = [];

      project.pages.forEach((page, idx) => {
        const pageNumber = idx + 1;
        if (allowedPages && !allowedPages.has(pageNumber)) return;
        if (page.ignored) return;
        for (const area of page.areas) {
          if (area.type !== 'text' || !area.recognition) continue;
          const text = area.recognition.text ?? '';
          for (const uw of area.recognition.uncertainWords ?? []) {
            if (uw.conf > maxConfidence) continue;
            const word = text.slice(uw.start, uw.end);
            items.push({
              pageNumber,
              areaId: area.id,
              areaOrder: area.order,
              word,
              conf: Math.round(uw.conf * 10) / 10,
              contextSnippet: buildContextSnippet(text, uw.start, uw.end, 80),
            });
          }
        }
      });

      const slice = items.slice(offset, offset + limit);
      return {
        items: slice,
        total: items.length,
        offset,
        limit,
        hasMore: offset + slice.length < items.length,
      };
    },

    async preparePages({ pageNumbers, action, cleanup, role }) {
      const ocr = requireOcrState(runtime);
      const pageIds = resolvePageIdsByNumbers(runtime, ocr.project, pageNumbers);
      if (pageIds.length === 0) {
        throw makeToolError(
          runtime,
          'invalidArguments',
          'Provide at least one valid 1-based page number.',
        );
      }

      switch (action) {
        case 'rotate_cw':
          await rotatePages(ctx, pageIds, 90);
          return {
            ok: true,
            action,
            updatedPages: pageIds.length,
            pagesAffected: pageIds.length,
            summary: `Rotated ${pageIds.length} page(s) 90° clockwise.`,
          };
        case 'rotate_ccw':
          await rotatePages(ctx, pageIds, 270);
          return {
            ok: true,
            action,
            updatedPages: pageIds.length,
            pagesAffected: pageIds.length,
            summary: `Rotated ${pageIds.length} page(s) 90° counter-clockwise.`,
          };
        case 'rotate_180':
          await rotatePages(ctx, pageIds, 180);
          return {
            ok: true,
            action,
            updatedPages: pageIds.length,
            pagesAffected: pageIds.length,
            summary: `Rotated ${pageIds.length} page(s) 180°.`,
          };
        case 'auto_rotate': {
          const rotated = await autoRotatePages(ctx, pageIds);
          return {
            ok: true,
            action,
            updatedPages: rotated,
            pagesRotated: rotated,
            pagesChecked: pageIds.length,
            summary: `Auto-rotated ${rotated} of ${pageIds.length} checked page(s).`,
          };
        }
        case 'auto_deskew': {
          const ok = await autoDeskewPages(ctx, pageIds);
          if (!ok) {
            return {
              ok: false,
              declined: true,
              action,
              updatedPages: 0,
              pagesAffected: 0,
              summary: 'Auto-deskew was cancelled or did not modify any pages.',
            };
          }
          return {
            ok: true,
            action,
            updatedPages: pageIds.length,
            pagesAffected: pageIds.length,
            summary: `Auto-deskewed ${pageIds.length} page(s).`,
          };
        }
        case 'reset_transforms':
          await resetPagesTransforms(ctx, pageIds);
          return {
            ok: true,
            action,
            updatedPages: pageIds.length,
            pagesAffected: pageIds.length,
            summary: `Reset transforms on ${pageIds.length} page(s).`,
          };
        case 'set_cleanup': {
          const firstPage = ocr.project.pages.find((p) => p.id === pageIds[0]);
          const merged = mergeCleanupPatch(firstPage?.cleanup, cleanup);
          await applyCleanupToPages(ctx, pageIds, merged);
          return {
            ok: true,
            action,
            updatedPages: pageIds.length,
            pagesAffected: pageIds.length,
            cleanup: toCleanupView(merged),
            summary: `Updated Scan Cleanup settings on ${pageIds.length} page(s).`,
          };
        }
        case 'reset_cleanup': {
          for (const pageId of pageIds) {
            await resetPageCleanup(ctx, pageId);
          }
          return {
            ok: true,
            action,
            updatedPages: pageIds.length,
            pagesAffected: pageIds.length,
            summary: `Reset Scan Cleanup on ${pageIds.length} page(s).`,
          };
        }
        case 'set_role': {
          if (!role) {
            throw makeToolError(
              runtime,
              'invalidArguments',
              'role is required when action is "set_role".',
            );
          }
          let affected = 0;
          if (role === 'cover') {
            if (pageIds.length !== 1) {
              throw makeToolError(
                runtime,
                'invalidArguments',
                'Only a single page can be set as Cover.',
              );
            }
            const ok = await setPageAsCover(ctx, pageIds[0]!);
            if (!ok) {
              return {
                ok: false,
                declined: true,
                action,
                role,
                updatedPages: 0,
                pagesAffected: 0,
                summary: 'Setting page as Cover was declined or unchanged.',
              };
            }
            affected = 1;
          } else if (role === 'image') {
            for (const pageId of pageIds) {
              const areaId = await markPageAsImage(ctx, pageId);
              if (areaId !== null) affected += 1;
            }
            if (affected === 0) {
              return {
                ok: false,
                declined: true,
                action,
                role,
                updatedPages: 0,
                pagesAffected: 0,
                summary: 'Marking page(s) as Image was declined.',
              };
            }
          } else if (role === 'ignored') {
            const toToggle = pageIds.filter(
              (id) => !ocr.project.pages.find((p) => p.id === id)?.ignored,
            );
            if (toToggle.length > 0) toggleIgnorePages(ctx, toToggle);
            affected = toToggle.length;
          } else {
            // 'normal': un-ignore ignored pages and unset cover if matching.
            const fullCoverId = fullCoverPageIdOf(ocr.project);
            if (fullCoverId && pageIds.includes(fullCoverId)) {
              await unsetCover(ctx);
              affected += 1;
            }
            const ignoredIds = pageIds.filter(
              (id) => ocr.project.pages.find((p) => p.id === id)?.ignored,
            );
            if (ignoredIds.length > 0) {
              toggleIgnorePages(ctx, ignoredIds);
              affected += ignoredIds.length;
            }
          }
          return {
            ok: true,
            action,
            role,
            updatedPages: affected,
            pagesAffected: affected,
            summary: `Updated role to "${role}" on ${affected} page(s).`,
          };
        }
      }
    },

    async manageAreas({
      action,
      pageNumber,
      pageNumbers,
      areaId,
      areaType,
      newOrder,
      language,
      sectionTitle,
      semanticRole,
      templateName,
    }) {
      const ocr = requireOcrState(runtime);
      const { project } = ocr;

      if (action === 'clear_areas') {
        const nums =
          pageNumbers && pageNumbers.length > 0 ? pageNumbers : pageNumber ? [pageNumber] : [];
        if (nums.length === 0) {
          throw makeToolError(
            runtime,
            'invalidArguments',
            'Specify pageNumber or pageNumbers for clear_areas.',
          );
        }
        const ids = resolvePageIdsByNumbers(runtime, project, nums);
        const cleared = await clearAreasForPageIds(ctx, ids);
        if (!cleared) {
          return { ok: false, declined: true, action, pagesCleared: 0 };
        }
        return { ok: true, action, pagesCleared: ids.length };
      }

      if (action === 'apply_template') {
        if (!templateName) {
          throw makeToolError(
            runtime,
            'invalidArguments',
            'templateName is required for apply_template.',
          );
        }
        const listRes = ctx.rpc
          ? await ctx.rpc.call('ocrTemplates.list', {}).catch(() => ({ templates: [] }))
          : { templates: [] };
        const tpl = listRes.templates.find(
          (t) => t.name.toLocaleLowerCase() === templateName.trim().toLocaleLowerCase(),
        );
        if (!tpl) {
          throw makeToolError(
            runtime,
            'invalidArguments',
            `No saved Area Template named "${templateName}".`,
            {
              hint: `Available templates: ${listRes.templates.map((t) => t.name).join(', ') || 'none'}.`,
            },
          );
        }
        const nums =
          pageNumbers && pageNumbers.length > 0 ? pageNumbers : pageNumber ? [pageNumber] : [];
        const targetPageIds =
          nums.length > 0
            ? resolvePageIdsByNumbers(runtime, project, nums)
            : ocr.activePageId
              ? [ocr.activePageId]
              : [];
        // Apply strictly to the requested page IDs in 'add' mode so existing recognized areas stay intact.
        const applied = applyTemplateToPageIds(ctx, tpl, targetPageIds, 'add');
        return {
          ok: true,
          action,
          templateName: tpl.name,
          pagesRequested: targetPageIds.length,
          pagesAffected: applied.affectedPages,
          addedAreas: applied.addedAreas,
        };
      }

      if (!pageNumber || !areaId) {
        throw makeToolError(
          runtime,
          'invalidArguments',
          `Both pageNumber and areaId are required for "${action}".`,
        );
      }
      const page = pageByNumber(runtime, project, pageNumber);
      const area = page.areas.find((a) => a.id === areaId);
      if (!area) {
        throw makeToolError(
          runtime,
          'invalidArguments',
          `Area "${areaId}" does not exist on page ${pageNumber}.`,
        );
      }

      switch (action) {
        case 'set_type':
          if (!areaType)
            throw makeToolError(runtime, 'invalidArguments', 'areaType is required for set_type.');
          if (areaType === 'notes') {
            // Compatibility shorthand: legacy "notes" maps to a Text area with semantic role "note".
            setAreaType(ctx, page.id, area.id, 'text');
            setAreaSemanticRole(ctx, page.id, area.id, 'note');
            return { ok: true, action, pageNumber, areaId, areaType: 'text', semanticRole: 'note' };
          }
          setAreaType(ctx, page.id, area.id, areaType);
          return { ok: true, action, pageNumber, areaId, areaType };
        case 'reorder': {
          if (newOrder === undefined) {
            throw makeToolError(
              runtime,
              'invalidArguments',
              'newOrder (1-based) is required for reorder.',
            );
          }
          const delta = newOrder - area.order;
          if (delta !== 0) {
            const dir = delta > 0 ? 'down' : 'up';
            for (let step = 0; step < Math.abs(delta); step += 1) {
              reorderArea(ctx, page.id, area.id, dir);
            }
          }
          return { ok: true, action, pageNumber, areaId, newOrder };
        }
        case 'set_language': {
          if (!language || !language.trim()) {
            throw makeToolError(
              runtime,
              'invalidArguments',
              'language is required for set_language.',
            );
          }
          const tokens = parseLanguageTokens(language);
          if (tokens.length === 0 || tokens.length > MAX_MULTI_LANGUAGE_TOKENS) {
            throw makeToolError(
              runtime,
              'invalidArguments',
              `language must specify 1 to ${MAX_MULTI_LANGUAGE_TOKENS} language token(s) ("auto", language pack codes joined by "+", or "project:<fontId>").`,
            );
          }
          if (tokens.includes('auto') && tokens.length > 1) {
            throw makeToolError(
              runtime,
              'invalidArguments',
              '"auto" cannot be combined with explicit language packs or project fonts.',
            );
          }
          const fontById = new Map((project.trainedFonts ?? []).map((f) => [f.id, f]));
          for (const tok of tokens) {
            if (tok === 'auto') continue;
            if (tok.startsWith('project:')) {
              const id = tok.slice('project:'.length);
              if (!id || !fontById.has(id)) {
                throw makeToolError(
                  runtime,
                  'invalidArguments',
                  `Unknown project trained font "${tok}".`,
                );
              }
              continue;
            }
            if (!VALID_PACK_CODE_RE.test(tok)) {
              throw makeToolError(
                runtime,
                'invalidArguments',
                `Invalid OCR language token "${tok}". Use ISO/Tesseract pack codes (e.g. "rus", "eng", "rus+eng") or "project:<fontId>".`,
              );
            }
          }
          await ensureOcrCatalogLoaded(ctx.rpc, ctx.store);
          const packCheck = checkLanguageTokens(runtime, project, tokens);
          const warnings: string[] = [];
          if (packCheck.missingPacks.length > 0) {
            warnings.push(
              `Missing OCR language pack(s): ${packCheck.missingPacks.join(', ')}. Install them in Settings -> OCR before recognizing.`,
            );
          }
          if (packCheck.disabledPacks.length > 0) {
            warnings.push(
              `Disabled OCR language pack(s): ${packCheck.disabledPacks.join(', ')}. Enable them in Settings -> OCR before recognizing.`,
            );
          }
          // `setAreaLanguage` updates area language/font without wiping existing recognized text.
          setAreaLanguage(ctx, page.id, area.id, language.trim());
          return {
            ok: true,
            action,
            pageNumber,
            areaId,
            language: language.trim(),
            recognizedTextPreserved: true,
            ...(packCheck.languageIssues.length > 0
              ? { languageIssues: packCheck.languageIssues, warnings }
              : {}),
          };
        }
        case 'set_section_title': {
          const desired = sectionTitle ?? !area.sectionTitle;
          const targetRole = desired ? 'heading1' : 'body';
          setAreaSemanticRole(ctx, page.id, area.id, targetRole);
          return {
            ok: true,
            action,
            pageNumber,
            areaId,
            sectionTitle: desired,
            semanticRole: targetRole,
          };
        }
        case 'set_semantic_role': {
          if (!isValidSemanticRole(semanticRole)) {
            throw makeToolError(
              runtime,
              'invalidArguments',
              'semanticRole is required when action is "set_semantic_role".',
              {
                expected:
                  'body | heading1 | heading2 | heading3 | subtitle | cite | epigraph | poem | note',
              },
            );
          }
          if (area.type !== 'text') {
            throw makeToolError(
              runtime,
              'invalidArguments',
              `Semantic roles can only be assigned to Text areas (area "${areaId}" is "${area.type}").`,
            );
          }
          setAreaSemanticRole(ctx, page.id, area.id, semanticRole);
          return {
            ok: true,
            action,
            pageNumber,
            areaId,
            semanticRole,
            sectionTitle: isHeadingSemanticRole(semanticRole),
          };
        }
        case 'delete_area':
          removeArea(ctx, page.id, area.id);
          return { ok: true, action, pageNumber, areaId };
      }
    },

    async runOcrAction({
      action,
      pageNumber,
      pageNumbers,
      areaId,
      reRecognize = false,
      conflictPolicy = 'skip',
    }) {
      const ocr = requireOcrState(runtime);
      const { project } = ocr;
      await ensureOcrCatalogLoaded(ctx.rpc, ctx.store);

      if (action === 'recognize_area' || action === 're_recognize_area') {
        if (!pageNumber || !areaId) {
          throw makeToolError(
            runtime,
            'invalidArguments',
            `pageNumber and areaId are required for ${action}.`,
          );
        }
        const page = pageByNumber(runtime, project, pageNumber);
        const packCheck = checkLanguagePacksForScope(runtime, project, [page.id], areaId);
        if (packCheck.languageIssues.length > 0) {
          return {
            ok: false,
            ...packCheck,
            hint: 'Install or enable the missing/disabled OCR language packs in Settings -> OCR.',
          };
        }
        const ran = await recognizeArea(ctx, page.id, areaId, {
          reRecognize: action === 're_recognize_area' || reRecognize,
        });
        if (!ran) {
          return {
            ok: false,
            declined: true,
            action,
            pageNumber,
            areaId,
            reason: 'Recognition was cancelled, declined, or could not run on this area.',
          };
        }
        const updatedArea = ctx.store
          .getState()
          .ocrState?.project.pages.find((p) => p.id === page.id)
          ?.areas.find((a) => a.id === areaId);
        return {
          ok: true,
          action,
          pageNumber,
          areaId,
          recognizedChars: updatedArea?.recognition?.text.length ?? 0,
          uncertainWordCount: updatedArea?.recognition?.uncertainWords?.length ?? 0,
        };
      }

      if (action === 'extract_embedded_text') {
        if (!pageNumber || !areaId) {
          throw makeToolError(
            runtime,
            'invalidArguments',
            'pageNumber and areaId are required for extract_embedded_text.',
          );
        }
        const page = pageByNumber(runtime, project, pageNumber);
        const extracted = await extractEmbeddedText(ctx, page.id, areaId);
        if (!extracted) {
          return {
            ok: false,
            action,
            pageNumber,
            areaId,
            reason: !page.hasEmbeddedText
              ? 'This page has no embedded PDF text layer.'
              : 'Embedded text extraction was declined or cancelled.',
          };
        }
        return { ok: true, action, pageNumber, areaId };
      }

      const nums =
        pageNumbers && pageNumbers.length > 0
          ? pageNumbers
          : pageNumber
            ? [pageNumber]
            : [Math.max(1, project.pages.findIndex((p) => p.id === ocr.activePageId) + 1)];
      const pageIds = resolvePageIdsByNumbers(runtime, project, nums);

      if (action === 'recognize_pages') {
        const packCheck = checkLanguagePacksForScope(runtime, project, pageIds);
        if (packCheck.languageIssues.length > 0) {
          return {
            ok: false,
            ...packCheck,
            hint: 'Install or enable the missing/disabled OCR language packs in Settings -> OCR.',
          };
        }
      }

      // Heavy multi-page actions (>1 page) require explicit in-chat confirmation first (FR-005, FR-019).
      if (pageIds.length > 1) {
        const decision = await runtime.requestProposal({
          kind: 'ocr_recognize_scope',
          titleKey: 'aiContext.proposal.titles.ocr_recognize_scope',
          summary: `${action === 'analyze_layout' ? 'Analyze layout' : 'Recognize OCR'} on ${pageIds.length} pages`,
          details: [
            { labelKey: 'aiContext.proposal.labels.action', value: action },
            { labelKey: 'aiContext.proposal.labels.pages', value: `${pageIds.length} page(s)` },
          ],
          warnings: [],
          approveLabelKey: 'aiContext.proposal.approve',
          declineLabelKey: 'aiContext.proposal.decline',
        });
        if (decision !== 'approve' || runtime.isCancelled()) {
          return { approved: false, declined: true };
        }
      }

      if (action === 'analyze_layout') {
        const targetIds =
          conflictPolicy === 'skip'
            ? pageIds.filter(
                (id) => (project.pages.find((p) => p.id === id)?.areas.length ?? 0) === 0,
              )
            : pageIds;
        if (targetIds.length > 0) {
          const ok = await analyzePagesDirect(ctx, targetIds, true);
          if (!ok) {
            return {
              ok: false,
              declined: true,
              approved: true,
              action,
              pagesProcessed: 0,
              pagesSkipped: pageIds.length,
            };
          }
        }
        return {
          ok: true,
          approved: true,
          action,
          pagesProcessed: targetIds.length,
          pagesSkipped: pageIds.length - targetIds.length,
        };
      }

      const recognizedAreas = await recognizePages(ctx, pageIds, reRecognize);
      const afterProject = ctx.store.getState().ocrState?.project ?? project;
      const scopeSet = new Set(pageIds);
      let uncertainWordCount = 0;
      let remainingUnrecognized = 0;
      for (const page of afterProject.pages) {
        if (!scopeSet.has(page.id) || page.ignored) continue;
        for (const area of page.areas) {
          if (area.type !== 'text') continue;
          if (!area.recognition) remainingUnrecognized += 1;
          else uncertainWordCount += area.recognition.uncertainWords?.length ?? 0;
        }
      }
      const warnings: string[] = [];
      if (remainingUnrecognized > 0) {
        warnings.push(`${remainingUnrecognized} text/notes area(s) in scope remain unrecognized.`);
      }
      if (uncertainWordCount > 0) {
        warnings.push(`${uncertainWordCount} uncertain word(s) detected across recognized pages.`);
      }
      return {
        ok: true,
        approved: true,
        action,
        pagesProcessed: pageIds.length,
        recognizedAreas,
        uncertainWordCount,
        ...(warnings.length > 0 ? { warnings } : {}),
      };
    },

    async getAccuracyRules({ scope, offset, limit }) {
      const ocr = requireOcrState(runtime);
      const proj = normalizeProjectAccuracy(ocr.project.accuracy);
      const globalCfg = ctx.rpc
        ? await ctx.rpc
            .call('ocrAccuracy.getGlobal', {})
            .catch(() => ({ version: 1, words: [], rules: [] }))
        : { version: 1, words: [], rules: [] };

      const toRuleView = (
        r: OcrSubstitutionRule,
        origin: 'project' | 'global',
        suppressed = false,
      ) => ({
        id: r.id,
        origin,
        find: r.find,
        replace: r.replace,
        caseSensitive: r.matchCase,
        regex: r.regex,
        enabled: r.enabled,
        ...(r.language ? { language: r.language } : {}),
        ...(suppressed ? { suppressedByProject: true } : {}),
      });

      const suppressedSet = new Set(proj.suppressedGlobalRuleIds);
      const projectRules = proj.rules.map((r) => toRuleView(r, 'project'));
      const globalRules = globalCfg.rules.map((r) =>
        toRuleView(r, 'global', suppressedSet.has(r.id)),
      );

      let rules = projectRules;
      let words: string[] = [...proj.words];
      if (scope === 'global') {
        rules = globalRules;
        words = globalCfg.words.map((w) => w.word);
      } else if (scope === 'effective') {
        rules = [
          ...projectRules,
          ...(proj.applyGlobalRules ? globalRules.filter((r) => !suppressedSet.has(r.id)) : []),
        ];
        words = [
          ...new Set([
            ...proj.words,
            ...(proj.includeGlobalWords ? globalCfg.words.map((w) => w.word) : []),
          ]),
        ];
      }

      const slice = rules.slice(offset, offset + limit);
      return {
        scope,
        includeGlobalWords: proj.includeGlobalWords,
        applyGlobalRules: proj.applyGlobalRules,
        suppressedGlobalRuleIds: [...proj.suppressedGlobalRuleIds],
        words: words.slice(0, 100),
        totalWords: words.length,
        rules: slice,
        totalRules: rules.length,
        offset,
        limit,
        hasMore: offset + slice.length < rules.length,
      };
    },

    async updateAccuracyRules({
      action,
      scope = 'project',
      words,
      rule,
      ruleId,
      includeUserEdited = false,
    }) {
      const ocr = requireOcrState(runtime);

      if (action === 'apply_substitutions') {
        const res = await applySubstitutionRulesToProject(ctx);
        let updatedAreas = res?.updatedAreas ?? 0;
        let updatedPages = res?.updatedPages ?? 0;

        // Core `ocrProject.applySubstitutionRules` always skips `userEdited` areas; when the
        // caller explicitly passes `includeUserEdited: true`, evaluate effective rules via
        // `ocrAccuracy.testRules` on manually edited areas too and commit inside the same Undo group.
        if (includeUserEdited && ctx.rpc) {
          const latestOcr = ctx.store.getState().ocrState ?? ocr;
          const proj = normalizeProjectAccuracy(latestOcr.project.accuracy);
          const globalCfg = proj.applyGlobalRules
            ? await ctx.rpc
                .call('ocrAccuracy.getGlobal', {})
                .catch(() => ({ version: 1, words: [], rules: [] }))
            : { version: 1, words: [], rules: [] };
          const suppressed = new Set(proj.suppressedGlobalRuleIds);
          const effectiveRules = [
            ...proj.rules,
            ...(proj.applyGlobalRules ? globalCfg.rules.filter((r) => !suppressed.has(r.id)) : []),
          ].filter((r) => r.enabled);

          if (effectiveRules.length > 0) {
            const updates = new Map<string, string>();
            for (const page of latestOcr.project.pages) {
              if (page.ignored) continue;
              for (const area of page.areas) {
                if (
                  area.type !== 'text' ||
                  !area.recognition?.userEdited ||
                  !area.recognition.text
                ) {
                  continue;
                }
                const langTokens = parseLanguageTokens(
                  area.language || latestOcr.project.defaultLanguage || '',
                ).filter((tok) => tok !== 'auto' && !tok.startsWith('project:'));
                const checked = await ctx.rpc.call('ocrAccuracy.testRules', {
                  sampleText: area.recognition.text,
                  rules: effectiveRules,
                  ...(langTokens.length === 1 ? { language: langTokens[0] } : {}),
                });
                if (checked.appliedCount > 0 && checked.outputText !== area.recognition.text) {
                  updates.set(`${page.id}:${area.id}`, checked.outputText);
                }
              }
            }
            if (updates.size > 0) {
              const extra = applyAreaTextSubstitutions(ctx, updates);
              updatedAreas += extra.updatedAreas;
              updatedPages += extra.updatedPages;
            }
          }
        }

        return {
          ok: true,
          action,
          includeUserEdited,
          updatedAreas,
          updatedPages,
        };
      }

      // Validate regex rules via Core before accepting (`FR-020`).
      if (action === 'upsert_rule') {
        if (!rule)
          throw makeToolError(runtime, 'invalidArguments', 'rule is required for upsert_rule.');
        const candidate: OcrSubstitutionRule = {
          id: rule.id || `rule-${Date.now()}`,
          find: rule.find,
          replace: rule.replace,
          matchCase: Boolean(rule.caseSensitive),
          regex: Boolean(rule.regex),
          enabled: rule.enabled !== false,
          ...(rule.language ? { language: rule.language } : {}),
        };
        if (candidate.regex && ctx.rpc) {
          const check = await ctx.rpc.call('ocrAccuracy.testRules', {
            sampleText: 'sample text 123',
            rules: [candidate],
            ...(candidate.language ? { language: candidate.language } : {}),
          });
          if (check.ruleErrors.length > 0) {
            throw makeToolError(
              runtime,
              'invalidArguments',
              `Invalid regex in substitution rule: ${check.ruleErrors[0]!.message}`,
            );
          }
        }
      }

      if (scope === 'global') {
        const decision = await runtime.requestProposal({
          kind: 'ocr_update_global_accuracy',
          titleKey: 'aiContext.proposal.titles.ocr_update_global_accuracy',
          summary: `Update Global OCR accuracy rules (${action})`,
          details: [{ labelKey: 'aiContext.proposal.labels.action', value: action }],
          warnings: [ctx.t('aiContext.proposal.warnings.globalRules')],
          approveLabelKey: 'aiContext.proposal.approveApply',
          declineLabelKey: 'aiContext.proposal.decline',
        });
        if (decision !== 'approve' || runtime.isCancelled()) {
          return { approved: false, declined: true };
        }
        if (!ctx.rpc) throw makeToolError(runtime, 'unavailable', 'RPC connection is unavailable.');
        const cur = await ctx.rpc.call('ocrAccuracy.getGlobal', {});
        let nextWords = [...cur.words];
        let nextRules = [...cur.rules];
        if (action === 'add_words' && words) {
          const existing = new Set(nextWords.map((w) => w.word));
          for (const w of words) {
            const trimmed = w.trim();
            if (trimmed && !existing.has(trimmed)) {
              nextWords.push({ word: trimmed, language: '' });
              existing.add(trimmed);
            }
          }
        } else if (action === 'remove_words' && words) {
          const removeSet = new Set(words.map((w) => w.trim()));
          nextWords = nextWords.filter((w) => !removeSet.has(w.word));
        } else if (action === 'upsert_rule' && rule) {
          const id = rule.id || `global-${Date.now()}`;
          const nextRule: OcrSubstitutionRule = {
            id,
            find: rule.find,
            replace: rule.replace,
            matchCase: Boolean(rule.caseSensitive),
            regex: Boolean(rule.regex),
            enabled: rule.enabled !== false,
            ...(rule.language ? { language: rule.language } : {}),
          };
          const idx = nextRules.findIndex((r) => r.id === id);
          if (idx >= 0) nextRules[idx] = nextRule;
          else nextRules.push(nextRule);
        } else if (action === 'remove_rule' && ruleId) {
          nextRules = nextRules.filter((r) => r.id !== ruleId);
        } else if (action === 'toggle_rule' && ruleId) {
          nextRules = nextRules.map((r) => (r.id === ruleId ? { ...r, enabled: !r.enabled } : r));
        }
        await ctx.rpc.call('ocrAccuracy.saveGlobal', { words: nextWords, rules: nextRules });
        return { ok: true, approved: true, scope: 'global', action };
      }

      // Per-project scope executes directly with Undo.
      const proj = normalizeProjectAccuracy(ocr.project.accuracy);
      let nextWords = [...proj.words];
      let nextRules = [...proj.rules];
      const nextSuppressed = [...proj.suppressedGlobalRuleIds];

      if (action === 'add_words' && words) {
        for (const w of words) {
          const trimmed = w.trim();
          if (trimmed && !nextWords.includes(trimmed)) nextWords.push(trimmed);
        }
      } else if (action === 'remove_words' && words) {
        const removeSet = new Set(words.map((w) => w.trim()));
        nextWords = nextWords.filter((w) => !removeSet.has(w));
      } else if (action === 'upsert_rule' && rule) {
        const id = rule.id || `proj-${Date.now()}`;
        const nextRule: OcrSubstitutionRule = {
          id,
          find: rule.find,
          replace: rule.replace,
          matchCase: Boolean(rule.caseSensitive),
          regex: Boolean(rule.regex),
          enabled: rule.enabled !== false,
          ...(rule.language ? { language: rule.language } : {}),
        };
        const idx = nextRules.findIndex((r) => r.id === id);
        if (idx >= 0) nextRules[idx] = nextRule;
        else nextRules.push(nextRule);
      } else if (action === 'remove_rule' && ruleId) {
        nextRules = nextRules.filter((r) => r.id !== ruleId);
      } else if (action === 'toggle_rule' && ruleId) {
        nextRules = nextRules.map((r) => (r.id === ruleId ? { ...r, enabled: !r.enabled } : r));
      } else if (action === 'suppress_global_rule' && ruleId) {
        if (!nextSuppressed.includes(ruleId)) nextSuppressed.push(ruleId);
      }

      saveProjectAccuracyConfig(ctx, {
        ...proj,
        words: nextWords,
        rules: nextRules,
        suppressedGlobalRuleIds: nextSuppressed,
      });
      return {
        ok: true,
        scope: 'project',
        action,
        wordCount: nextWords.length,
        ruleCount: nextRules.length,
      };
    },

    async proposeGenerateFb2({ rejoinHyphens, mergeParagraphs, linkSuperscriptNotes }) {
      const ocr = requireOcrState(runtime);
      const summary = summarizeOcrProjectForGenerate(ocr.project);
      const rejoin =
        rejoinHyphens ?? ctx.store.getState().settings?.ocrEditor?.rejoinHyphens ?? true;
      const merge =
        mergeParagraphs ?? ctx.store.getState().settings?.ocrEditor?.mergeParagraphs ?? true;
      const linkSup =
        linkSuperscriptNotes ??
        ctx.store.getState().settings?.ocrEditor?.linkSuperscriptNotes ??
        true;

      const warnings: string[] = [];
      if (!summary.hasAnyContent) {
        return {
          approved: false,
          ready: false,
          reason: 'No recognized text areas or image pages exist to assemble an FB2 book.',
        };
      }
      if (summary.unrecognizedAreas > 0) {
        warnings.push(
          `${summary.unrecognizedAreas} area(s) will be recognized automatically during assembly.`,
        );
      }
      let staleAreas = 0;
      let totalUncertainWords = 0;
      for (const page of ocr.project.pages) {
        if (page.ignored) continue;
        for (const area of page.areas) {
          if (area.type === 'text' && area.recognition) {
            if (area.recognition.stale) staleAreas += 1;
            totalUncertainWords += area.recognition.uncertainWords?.length ?? 0;
          }
        }
      }
      if (staleAreas > 0) {
        warnings.push(`${staleAreas} recognized area(s) are stale after recent transforms/edits.`);
      }
      if (totalUncertainWords > 0) {
        warnings.push(`${totalUncertainWords} uncertain word(s) remain unreviewed.`);
      }
      warnings.push(...collectMetadataWarnings(runtime));

      const recognizedAreas = Math.max(
        0,
        summary.textAreas + summary.notesAreas - summary.unrecognizedAreas,
      );
      const decision = await runtime.requestProposal({
        kind: 'ocr_generate_fb2',
        titleKey: 'aiContext.proposal.titles.ocr_generate_fb2',
        summary: `Assemble FB2 from ${summary.includedPages} included pages (${recognizedAreas} recognized areas)`,
        details: [
          { labelKey: 'aiContext.proposal.labels.pages', value: String(summary.includedPages) },
          {
            labelKey: 'aiContext.proposal.labels.options',
            value: `rejoinHyphens=${rejoin}, mergeParagraphs=${merge}, linkSuperscriptNotes=${linkSup}`,
          },
        ],
        warnings,
        approveLabelKey: 'aiContext.proposal.approve',
        declineLabelKey: 'aiContext.proposal.decline',
      });
      if (decision !== 'approve' || runtime.isCancelled()) {
        return { approved: false, declined: true };
      }

      const result = await (runtime.runWithDocumentTransition
        ? runtime.runWithDocumentTransition(() =>
            generateFb2FromOcrProject(ctx, {
              rejoinHyphens: rejoin,
              mergeParagraphs: merge,
              linkSuperscriptNotes: linkSup,
            }),
          )
        : generateFb2FromOcrProject(ctx, {
            rejoinHyphens: rejoin,
            mergeParagraphs: merge,
            linkSuperscriptNotes: linkSup,
          }));
      return {
        approved: true,
        generated: result !== null,
        ...(result ? { summary: result } : {}),
        ...(result?.warnings?.length ? { warnings: result.warnings } : {}),
      };
    },
  };

  /* ---------------------------------------------------------------------- */
  /* Feature 028 US4 (T045): Deferred OCR Font Training bridge              */
  /* ---------------------------------------------------------------------- */

  const ocrFontTraining: OcrFontTrainingCatalogueDeps = {
    async getState() {
      const ocr = requireOcrState(runtime);
      const { project } = ocr;
      await ensureOcrCatalogLoaded(ctx.rpc, ctx.store);
      const packs = getInstalledOcrPacks(ctx.store);
      const knownByCode = new Map(getKnownOcrPacks(ctx.store).map((k) => [k.code, k]));
      const enabledSet = new Set(ctx.store.getState().settings?.ocr?.enabledLanguages ?? []);
      const defaultIds = new Set(project.defaultTrainedFontIds ?? []);
      if (project.defaultTrainedFontId) defaultIds.add(project.defaultTrainedFontId);

      const fonts = (project.trainedFonts ?? []).map((font) => {
        let confirmed = 0;
        let pending = 0;
        let excluded = 0;
        for (const s of font.samples) {
          if (s.status === 'confirmed') confirmed += 1;
          else if (s.status === 'excluded') excluded += 1;
          else pending += 1;
        }
        return {
          id: font.id,
          name: font.name,
          baseLanguage: font.baseLanguage,
          hasModel: font.hasModel,
          isDefault: defaultIds.has(font.id),
          iterationCount: font.iteration,
          confirmedLineCount: confirmed,
          pendingLineCount: pending,
          excludedLineCount: excluded,
          latestBeforeCer: font.hasModel ? font.baselineCer : null,
          latestAfterCer: font.hasModel ? font.trainedCer : null,
          iterations: font.history.slice(-10).map((it) => ({
            iteration: it.iteration,
            preset: it.preset,
            startFrom: it.startedFrom,
            stepsRun: it.stepsRun,
            beforeCer: it.baselineCer,
            afterCer: it.trainedCer,
            sampleComparisons:
              recentTrainingComparisons.get(`${ocr.sessionId}:${font.id}:${it.iteration}`) ?? [],
          })),
          referencedAreaCount: countFontReferences(project, font.id),
        };
      });

      const basePacks = packs.map((p) => {
        const known = knownByCode.get(p.code);
        return {
          code: p.code,
          name: known?.fb2Lang ?? p.fb2Lang ?? p.code,
          enabled: enabledSet.size === 0 || enabledSet.has(p.code),
          trainable: Boolean(p.trainable),
          modelPrecision: p.modelPrecision ?? 'unknown',
        };
      });

      return {
        fonts,
        basePacks,
        projectDefaultLanguage: project.defaultLanguage || 'auto',
      };
    },

    async listLines({ fontId, status = 'all', offset, limit }) {
      const ocr = requireOcrState(runtime);
      const { project } = ocr;
      const font = (project.trainedFonts ?? []).find((f) => f.id === fontId);
      if (!font) {
        throw makeToolError(runtime, 'invalidArguments', `No trained font with id "${fontId}".`);
      }

      const pageNumById = new Map(project.pages.map((p, idx) => [p.id, idx + 1]));
      let unsupportedByLine = new Map<string, string[]>();
      if (ctx.rpc && font.samples.length > 0) {
        await flushSyncState(ctx);
        const val = await ctx.rpc
          .runJob('ocrProject.validateTraining', {
            sessionId: ocr.sessionId,
            fontId: font.id,
            startFrom: 'base',
            baseLanguage: font.baseLanguage,
            samples: font.samples,
          })
          .catch(() => null);
        if (val?.unsupportedLines) {
          unsupportedByLine = new Map(val.unsupportedLines.map((u) => [u.id, u.chars]));
        }
      }

      const allViews = font.samples.map((line) => ({
        lineId: line.id,
        pageNumber: pageNumById.get(line.pageId) ?? 0,
        areaId: line.areaId,
        status: line.status,
        rawText: line.rawOcrText,
        groundTruth: line.text,
        unsupportedChars: unsupportedByLine.get(line.id) ?? [],
      }));

      const counts = {
        total: allViews.length,
        pending: allViews.filter((item) => item.status === 'pending').length,
        confirmed: allViews.filter((item) => item.status === 'confirmed').length,
        excluded: allViews.filter((item) => item.status === 'excluded').length,
        unsupported: allViews.filter((item) => item.unsupportedChars.length > 0).length,
      };

      const views = allViews.filter((item) => {
        if (status === 'all') return true;
        if (status === 'unsupported') return item.unsupportedChars.length > 0;
        return item.status === status;
      });

      const slice = views.slice(offset, offset + limit);
      return {
        fontId,
        baseLanguage: font.baseLanguage,
        status,
        lines: slice,
        counts,
        total: views.length,
        offset,
        limit,
        hasMore: offset + slice.length < views.length,
      };
    },

    async editDataset({
      fontId,
      fontName,
      baseLanguage,
      action,
      targets,
      updates,
      lineIds,
      mode = 'project',
    }) {
      const ocr = requireOcrState(runtime);
      const { project } = ocr;
      await ensureOcrCatalogLoaded(ctx.rpc, ctx.store);

      let font = fontId
        ? ((project.trainedFonts ?? []).find((f) => f.id === fontId) ?? null)
        : fontName
          ? ((project.trainedFonts ?? []).find(
              (f) => f.name.toLocaleLowerCase() === fontName.trim().toLocaleLowerCase(),
            ) ?? null)
          : null;

      if (action === 'collect_lines') {
        if (!ctx.rpc) throw makeToolError(runtime, 'unavailable', 'RPC connection is unavailable.');
        if (!font) {
          const lang = baseLanguage || 'eng';
          const resolvedName =
            fontName?.trim() ||
            generateDefaultProjectFontName(lang, project.trainedFonts ?? [], (language, index) =>
              ctx.t('ocrTraining.trainer.defaultFontNamePattern', { language, index }),
            );
          font = await createProjectTrainedFont(ctx, {
            name: resolvedName,
            baseLanguage: lang,
          });
          if (!font)
            throw makeToolError(runtime, 'internal', 'Could not create project trained font.');
        }
        const resolvedTargets: { pageId: string; areaId: string }[] = [];
        for (const t of targets ?? []) {
          const page = pageByNumber(runtime, project, t.pageNumber);
          if (t.areaId) {
            resolvedTargets.push({ pageId: page.id, areaId: t.areaId });
          } else {
            for (const a of page.areas) {
              if (a.type === 'text') {
                resolvedTargets.push({ pageId: page.id, areaId: a.id });
              }
            }
          }
        }
        if (resolvedTargets.length === 0) {
          throw makeToolError(
            runtime,
            'invalidArguments',
            'Provide at least one target page/area for collect_lines.',
          );
        }
        await flushSyncState(ctx);
        const extracted = await ctx.rpc.runJob('ocrProject.extractTrainingLines', {
          sessionId: ocr.sessionId,
          fontId: font.id,
          targets: resolvedTargets,
          prefillRawOcr: true,
          prefillLanguage: font.baseLanguage,
        });
        const newLines: OcrTrainingSampleLine[] = extracted.lines ?? [];
        let addedCount = 0;
        updateProjectFontSamples(ctx, font.id, (prev) => {
          const merged = mergeAdditiveTrainingLines(prev, newLines);
          addedCount = merged.addedCount;
          return merged.merged;
        });
        return {
          ok: true,
          action,
          fontId: font.id,
          fontName: font.name,
          extractedCount: newLines.length,
          addedCount,
        };
      }

      if (!font) {
        throw makeToolError(runtime, 'invalidArguments', 'Specify an existing fontId or fontName.');
      }

      if (action === 'update_lines') {
        if (!updates || updates.length === 0) {
          throw makeToolError(
            runtime,
            'invalidArguments',
            'updates array is required for update_lines.',
          );
        }
        const map = new Map(updates.map((u) => [u.lineId, u]));
        let updatedCount = 0;
        updateProjectFontSamples(ctx, font.id, (prev) =>
          prev.map((line) => {
            const patch = map.get(line.id);
            if (!patch) return line;
            updatedCount += 1;
            return {
              ...line,
              ...(patch.groundTruth !== undefined ? { text: patch.groundTruth } : {}),
              ...(patch.status !== undefined ? { status: patch.status } : {}),
            };
          }),
        );
        return { ok: true, action, fontId: font.id, updatedCount };
      }

      if (action === 'remove_lines') {
        if (!lineIds || lineIds.length === 0) {
          throw makeToolError(
            runtime,
            'invalidArguments',
            'lineIds array is required for remove_lines.',
          );
        }
        const removeSet = new Set(lineIds);
        let removedCount = 0;
        updateProjectFontSamples(ctx, font.id, (prev) => {
          const kept = prev.filter((line) => !removeSet.has(line.id));
          removedCount = prev.length - kept.length;
          return kept;
        });
        return { ok: true, action, fontId: font.id, removedCount };
      }

      // action === 'validate_dataset'
      if (!ctx.rpc) throw makeToolError(runtime, 'unavailable', 'RPC connection is unavailable.');
      await flushSyncState(ctx);
      const targetBase = baseLanguage || font.baseLanguage;
      const packs = getInstalledOcrPacks(ctx.store);
      const basePack = packs.find((p) => p.code === targetBase);
      const val = await ctx.rpc.runJob('ocrProject.validateTraining', {
        sessionId: ocr.sessionId,
        fontId: font.id,
        startFrom: 'base',
        baseLanguage: targetBase,
        samples: font.samples,
      });
      const minRequired =
        mode === 'area' ? MIN_AREA_TRAINING_CONFIRMED_LINES : MIN_TRAINING_CONFIRMED_LINES;
      const usableConfirmedCount = val.usableConfirmedCount ?? val.confirmedCount;
      const skippedConfirmedCount = val.skippedConfirmedCount ?? 0;
      const modelPrecision =
        basePack?.modelPrecision ?? (val.baseStatus === 'trainable' ? 'best' : 'fast');
      const advice: string[] = [];
      if (val.baseStatus === 'missing') {
        advice.push(
          `Install a high-accuracy (best) "${targetBase}" OCR language pack in Settings -> OCR.`,
        );
      } else if (val.baseStatus === 'disabled') {
        advice.push(`Enable the "${targetBase}" OCR language pack in Settings -> OCR.`);
      } else if (val.baseStatus !== 'trainable') {
        advice.push(
          `Pack "${targetBase}" is "${modelPrecision}" (not trainable); install the high-accuracy (best) pack in Settings -> OCR.`,
        );
      }
      if (val.unsupportedChars.length > 0) {
        advice.push(
          `Unsupported character(s) for "${val.baseLanguage}": ${val.unsupportedChars.join(' ')}. Edit or exclude those lines, or split foreign-script text into a separate area/language font.`,
        );
      }
      if (usableConfirmedCount < minRequired) {
        advice.push(
          `Confirm at least ${minRequired} trainable line(s) for ${mode} mode (currently ${usableConfirmedCount} usable of ${val.confirmedCount} confirmed).`,
        );
      }
      return {
        ok: val.ok && val.baseStatus === 'trainable' && usableConfirmedCount >= minRequired,
        fontId: font.id,
        baseLanguage: val.baseLanguage,
        baseStatus: val.baseStatus,
        modelPrecision,
        trainableBasePack: val.baseStatus === 'trainable',
        confirmedCount: val.confirmedCount,
        usableConfirmedCount,
        skippedConfirmedCount,
        minRequiredLines: minRequired,
        unsupportedChars: val.unsupportedChars,
        unsupportedLines: (val.unsupportedLines ?? []).slice(0, 20),
        advice,
      };
    },

    async proposeRun({
      fontId,
      fontName,
      baseLanguage,
      preset = 'standard',
      startFrom = 'base',
      mode = 'project',
    }) {
      const ocr = requireOcrState(runtime);
      const { project } = ocr;
      await ensureOcrCatalogLoaded(ctx.rpc, ctx.store);

      const font = fontId
        ? ((project.trainedFonts ?? []).find((f) => f.id === fontId) ?? null)
        : fontName
          ? ((project.trainedFonts ?? []).find(
              (f) => f.name.toLocaleLowerCase() === fontName.trim().toLocaleLowerCase(),
            ) ?? null)
          : null;
      if (!font) {
        throw makeToolError(
          runtime,
          'invalidArguments',
          'Create or select a project font with training lines first.',
        );
      }

      if (baseLanguage !== font.baseLanguage && font.hasModel) {
        return {
          approved: false,
          ok: false,
          baseLanguage,
          fontBaseLanguage: font.baseLanguage,
          reason: `Font "${font.name}" already has a trained model based on "${font.baseLanguage}". Train it with baseLanguage "${font.baseLanguage}" or create a separate font for "${baseLanguage}".`,
        };
      }

      const packs = getInstalledOcrPacks(ctx.store);
      const pack = packs.find((p) => p.code === baseLanguage);
      if (!pack || !pack.trainable) {
        return {
          approved: false,
          ok: false,
          baseLanguage,
          modelPrecision: pack?.modelPrecision ?? 'missing',
          trainableBasePack: false,
          reason: !pack
            ? `Base language pack "${baseLanguage}" is not installed.`
            : `Base language pack "${baseLanguage}" is fast-only (${pack.modelPrecision ?? 'fast'}) and cannot be fine-tuned; install a high-accuracy (best) pack in Settings -> OCR.`,
        };
      }

      const minLines =
        mode === 'area' ? MIN_AREA_TRAINING_CONFIRMED_LINES : MIN_TRAINING_CONFIRMED_LINES;
      let usableConfirmedCount = font.samples.filter(
        (s) => s.status === 'confirmed' && s.text.trim().length > 0,
      ).length;
      let confirmedCount = usableConfirmedCount;
      let skippedConfirmedCount = 0;
      let unsupportedChars: string[] = [];

      // Pre-validate with the core before prompting so unsupported-glyph or insufficient-usable-line
      // datasets fail cleanly without showing an invalid proposal card (`FR-024`, `T067`).
      if (ctx.rpc) {
        await flushSyncState(ctx);
        const val = await ctx.rpc.runJob('ocrProject.validateTraining', {
          sessionId: ocr.sessionId,
          fontId: font.id,
          startFrom: font.hasModel && font.iteration > 0 ? startFrom : 'base',
          baseLanguage,
          samples: font.samples,
        });
        confirmedCount = val.confirmedCount;
        usableConfirmedCount = val.usableConfirmedCount ?? val.confirmedCount;
        skippedConfirmedCount = val.skippedConfirmedCount ?? 0;
        unsupportedChars = val.unsupportedChars ?? [];
        const unsupportedLines = val.unsupportedLines ?? [];
        if (val.baseStatus !== 'trainable') {
          return {
            approved: false,
            ok: false,
            baseLanguage: val.baseLanguage,
            baseStatus: val.baseStatus,
            trainableBasePack: false,
            reason: `Base language pack "${val.baseLanguage}" cannot be trained (status: ${val.baseStatus}). Install/enable a high-accuracy (best) pack in Settings -> OCR.`,
          };
        }
        if (!val.ok || usableConfirmedCount < minLines) {
          const reason =
            unsupportedChars.length > 0
              ? `Only ${usableConfirmedCount} usable confirmed line(s) remain after skipping unsupported "${baseLanguage}" characters (${unsupportedChars.join(' ')}); need at least ${minLines} for ${mode} mode.`
              : `Need at least ${minLines} confirmed training line(s) for ${mode} mode (currently ${usableConfirmedCount}).`;
          return {
            approved: false,
            ok: false,
            baseLanguage: val.baseLanguage,
            confirmedCount,
            usableConfirmedCount,
            skippedConfirmedCount,
            minRequiredLines: minLines,
            unsupportedChars,
            unsupportedLines: unsupportedLines.slice(0, 20),
            reason,
          };
        }
      } else if (usableConfirmedCount < minLines) {
        return {
          approved: false,
          ok: false,
          confirmedCount,
          usableConfirmedCount,
          minRequiredLines: minLines,
          reason: `Need at least ${minLines} confirmed training line(s) for ${mode} mode (currently ${usableConfirmedCount}).`,
        };
      }

      const warnings = [ctx.t('aiContext.proposal.warnings.cpuTraining')];
      if (unsupportedChars.length > 0 && skippedConfirmedCount > 0) {
        warnings.push(
          `${skippedConfirmedCount} confirmed line(s) contain characters unsupported by "${baseLanguage}" (${unsupportedChars.join(' ')}) and will be skipped.`,
        );
      }

      const decision = await runtime.requestProposal({
        kind: 'ocr_start_font_training',
        titleKey: 'aiContext.proposal.titles.ocr_start_font_training',
        summary: `Train "${font.name}" (${baseLanguage}, ${preset}, ${usableConfirmedCount} trainable confirmed lines)`,
        details: [
          { labelKey: 'aiContext.proposal.labels.font', value: font.name },
          { labelKey: 'aiContext.proposal.labels.baseLanguage', value: baseLanguage },
          { labelKey: 'aiContext.proposal.labels.preset', value: preset },
          { labelKey: 'aiContext.proposal.labels.mode', value: mode },
        ],
        warnings,
        approveLabelKey: 'aiContext.proposal.approve',
        declineLabelKey: 'aiContext.proposal.decline',
      });

      if (decision !== 'approve' || runtime.isCancelled()) {
        return { approved: false, declined: true };
      }

      // Only persist an untrained font's baseLanguage change after validation passes and the user approves (`T080`).
      if (baseLanguage !== font.baseLanguage && !font.hasModel) {
        setProjectTrainedFontBaseLanguage(ctx, font.id, baseLanguage);
      }

      let outcome: OcrFontTrainingRunOutcome = { decision: 'cancelled' };
      await openFontTrainingCommand(ctx, {
        initialFontId: font.id,
        mode: mode === 'area' ? 'area' : 'full',
        autoStartRun: {
          preset,
          startFrom,
          baseLanguage,
          allowSmallDataset: mode === 'area',
        },
        onRunOutcome: (reported) => {
          outcome = reported;
        },
      });

      if (
        outcome.decision === 'kept' &&
        outcome.fontId &&
        outcome.iteration !== undefined &&
        outcome.sampleComparisons
      ) {
        recentTrainingComparisons.set(
          `${ocr.sessionId}:${outcome.fontId}:${outcome.iteration}`,
          outcome.sampleComparisons.slice(0, 5),
        );
      }

      return {
        approved: true,
        ...outcome,
      };
    },

    async manageFont({ fontId, action, newName, targets }) {
      const ocr = requireOcrState(runtime);
      const { project } = ocr;
      const font = (project.trainedFonts ?? []).find((f) => f.id === fontId);
      if (!font) {
        throw makeToolError(
          runtime,
          'invalidArguments',
          `No project trained font with id "${fontId}".`,
        );
      }

      switch (action) {
        case 'rename': {
          if (!newName?.trim()) {
            throw makeToolError(runtime, 'invalidArguments', 'newName is required for rename.');
          }
          const ok = renameProjectTrainedFont(ctx, fontId, newName.trim());
          return { ok, action, fontId, name: newName.trim() };
        }
        case 'set_default': {
          const ok = setProjectDefaultTrainedFont(ctx, fontId);
          return { ok, action, fontId };
        }
        case 'assign_to_areas': {
          if (!targets || targets.length === 0) {
            throw makeToolError(
              runtime,
              'invalidArguments',
              'targets are required for assign_to_areas.',
            );
          }
          const langCode = projectFontLanguageCode(fontId);
          let assigned = 0;
          for (const target of targets) {
            const page = pageByNumber(runtime, project, target.pageNumber);
            if (page.areas.some((a) => a.id === target.areaId)) {
              setAreaLanguage(ctx, page.id, target.areaId, langCode);
              assigned += 1;
            }
          }
          return {
            ok: true,
            action,
            fontId,
            assignedAreas: assigned,
            recognizedTextPreserved: true,
          };
        }
        case 'delete': {
          const refCount = countFontReferences(project, fontId);
          if (refCount > 0) {
            const decision = await runtime.requestProposal({
              kind: 'ocr_delete_referenced_font',
              titleKey: 'aiContext.proposal.titles.ocr_delete_referenced_font',
              summary: `Delete trained font "${font.name}" referenced by ${refCount} area(s)`,
              details: [
                { labelKey: 'aiContext.proposal.labels.font', value: font.name },
                {
                  labelKey: 'aiContext.proposal.labels.referencedAreas',
                  value: String(refCount),
                },
              ],
              warnings: [ctx.t('aiContext.proposal.warnings.referencedFont')],
              approveLabelKey: 'aiContext.proposal.approveDelete',
              declineLabelKey: 'aiContext.proposal.decline',
            });
            if (decision !== 'approve' || runtime.isCancelled()) {
              return { approved: false, declined: true };
            }
          }
          const ok = deleteProjectTrainedFont(ctx, fontId);
          return { ok, approved: true, action, fontId, referencedAreaCount: refCount };
        }
      }
    },
  };

  return { ocrWorkflow, ocrFontTraining };
}
