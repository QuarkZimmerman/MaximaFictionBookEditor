/**
 * Feature 028 (US3, `FR-015`–`FR-021`, `contracts/ai-catalogue.md §3`): 9 focused Manual OCR
 * workflow MCP tools (strictly excluding raw bounding-box geometry creation/movement/resizing per
 * Clarify Q4, enforcing <= 16 KB bounded outputs and tiered in-chat ActionProposalCard gates).
 *
 * Lives under `src/ai/tools/` inside the lazy `ai-assistant` chunk.
 */

import type { McpServer, RegisteredTool } from '@modelcontextprotocol/server';
import { z } from 'zod';

import { defineTool, ToolError, type ToolContext } from '../catalogue';
import { clampPagination, fitArrayPayload } from './payloadLimits';

export const OCR_WORKFLOW_TOOL_NAMES = [
  'get_ocr_project_status',
  'list_ocr_pages',
  'find_ocr_uncertain_words',
  'prepare_ocr_pages',
  'manage_ocr_areas',
  'run_ocr_action',
  'get_ocr_accuracy_rules',
  'update_ocr_accuracy_rules',
  'propose_ocr_generate_fb2',
] as const;

export interface OcrScanCleanupPatch {
  invert?: boolean;
  normalizeBackground?: boolean;
  despeckle?: boolean;
  brightness?: number;
  contrast?: number;
  adaptiveBinarize?: boolean;
  binarizeThreshold?: number;
  strokeWeight?: number;
}

export interface OcrWorkflowCatalogueDeps {
  getProjectStatus(): Promise<Record<string, unknown>>;
  listPages(args: {
    filter?: 'all' | 'unrecognized' | 'stale' | 'uncertain' | 'cover' | 'image' | 'ignored';
    includeCleanup?: boolean;
    offset: number;
    limit: number;
  }): Promise<Record<string, unknown>>;
  findUncertainWords(args: {
    pageNumbers?: number[];
    maxConfidence?: number;
    offset: number;
    limit: number;
  }): Promise<Record<string, unknown>>;
  preparePages(args: {
    pageNumbers: number[];
    action:
      | 'rotate_cw'
      | 'rotate_ccw'
      | 'rotate_180'
      | 'auto_rotate'
      | 'auto_deskew'
      | 'reset_transforms'
      | 'set_cleanup'
      | 'reset_cleanup'
      | 'set_role';
    cleanup?: OcrScanCleanupPatch;
    role?: 'normal' | 'cover' | 'image' | 'ignored';
  }): Promise<Record<string, unknown>>;
  manageAreas(args: {
    action:
      | 'set_type'
      | 'reorder'
      | 'set_language'
      | 'set_section_title'
      | 'set_semantic_role'
      | 'delete_area'
      | 'clear_areas'
      | 'apply_template';
    pageNumber?: number;
    pageNumbers?: number[];
    areaId?: string;
    areaType?: 'text' | 'notes' | 'image' | 'ignored';
    newOrder?: number;
    language?: string;
    sectionTitle?: boolean;
    semanticRole?:
      | 'body'
      | 'heading1'
      | 'heading2'
      | 'heading3'
      | 'subtitle'
      | 'cite'
      | 'epigraph'
      | 'poem'
      | 'note';
    templateName?: string;
  }): Promise<Record<string, unknown>>;
  runOcrAction(args: {
    action:
      | 'analyze_layout'
      | 'recognize_area'
      | 're_recognize_area'
      | 'recognize_pages'
      | 'extract_embedded_text';
    pageNumber?: number;
    pageNumbers?: number[];
    areaId?: string;
    reRecognize?: boolean;
    conflictPolicy?: 'skip' | 'replace';
  }): Promise<Record<string, unknown>>;
  getAccuracyRules(args: {
    scope: 'project' | 'global' | 'effective';
    offset: number;
    limit: number;
  }): Promise<Record<string, unknown>>;
  updateAccuracyRules(args: {
    action:
      | 'add_words'
      | 'remove_words'
      | 'upsert_rule'
      | 'remove_rule'
      | 'toggle_rule'
      | 'suppress_global_rule'
      | 'apply_substitutions';
    scope?: 'project' | 'global';
    words?: string[];
    rule?: {
      id?: string;
      find: string;
      replace: string;
      caseSensitive?: boolean;
      regex?: boolean;
      enabled?: boolean;
      language?: string;
    };
    ruleId?: string;
    includeUserEdited?: boolean;
  }): Promise<Record<string, unknown>>;
  proposeGenerateFb2(args: {
    rejoinHyphens?: boolean;
    mergeParagraphs?: boolean;
    linkSuperscriptNotes?: boolean;
  }): Promise<Record<string, unknown>>;
}

function requireWorkflow(context: ToolContext): OcrWorkflowCatalogueDeps {
  const wf = context.deps.ocrWorkflow;
  if (!wf) {
    throw new ToolError(
      'unavailable',
      'Manual OCR workflow tools are not bound to an open OCR project.',
    );
  }
  return wf;
}

export function registerOcrWorkflowTools(
  server: McpServer,
  context: ToolContext,
): RegisteredTool[] {
  const handles: RegisteredTool[] = [];

  handles.push(
    defineTool(
      server,
      'get_ocr_project_status',
      {
        title: 'Get OCR Project Status',
        description:
          'Returns a compact diagnostic overview of the open Manual OCR project: page role counts, area/unrecognized/stale/uncertain totals, default language/font, installed/enabled/trainable OCR packs, saved template names, and FB2 readiness blockers/warnings. Never returns images or full text.',
        inputSchema: z.object({}),
        annotations: { readOnlyHint: true, idempotentHint: true },
      },
      async () => requireWorkflow(context).getProjectStatus(),
    ),
  );

  handles.push(
    defineTool(
      server,
      'list_ocr_pages',
      {
        title: 'List OCR Pages',
        description:
          'Lists paginated Manual OCR page summaries filterable by status (all, unrecognized, stale, uncertain, cover, image, ignored). Includes active numeric Scan Cleanup settings automatically (or when includeCleanup is true). Never returns images or full text.',
        inputSchema: z.object({
          filter: z
            .enum(['all', 'unrecognized', 'stale', 'uncertain', 'cover', 'image', 'ignored'])
            .optional(),
          includeCleanup: z.boolean().optional(),
          offset: z.coerce.number().int().min(0).optional(),
          limit: z.coerce.number().int().min(1).max(50).optional(),
        }),
        annotations: { readOnlyHint: true, idempotentHint: true },
      },
      async (args) => {
        const { offset, limit } = clampPagination(args.offset, args.limit, 20, 50);
        const raw = await requireWorkflow(context).listPages({
          ...(args.filter ? { filter: args.filter } : {}),
          ...(args.includeCleanup !== undefined ? { includeCleanup: args.includeCleanup } : {}),
          offset,
          limit,
        });
        return fitArrayPayload(raw, 'pages');
      },
    ),
  );

  handles.push(
    defineTool(
      server,
      'find_ocr_uncertain_words',
      {
        title: 'Find Uncertain OCR Words',
        description:
          'Searches across Manual OCR pages for low-confidence uncertain words, returning paginated compact snippets (pageNumber, areaId, word, conf, contextSnippet).',
        inputSchema: z.object({
          pageNumbers: z.array(z.coerce.number().int().min(1)).max(200).optional(),
          maxConfidence: z.coerce.number().min(0).max(100).optional(),
          offset: z.coerce.number().int().min(0).optional(),
          limit: z.coerce.number().int().min(1).max(50).optional(),
        }),
        annotations: { readOnlyHint: true, idempotentHint: true },
      },
      async (args) => {
        const { offset, limit } = clampPagination(args.offset, args.limit, 25, 50);
        const raw = await requireWorkflow(context).findUncertainWords({
          ...(args.pageNumbers ? { pageNumbers: args.pageNumbers } : {}),
          ...(args.maxConfidence !== undefined ? { maxConfidence: args.maxConfidence } : {}),
          offset,
          limit,
        });
        return fitArrayPayload(raw, 'items');
      },
    ),
  );

  handles.push(
    defineTool(
      server,
      'prepare_ocr_pages',
      {
        title: 'Prepare OCR Pages',
        description:
          'Applies reversible page preparation operations to specified 1-based pageNumbers: rotate_cw, rotate_ccw, rotate_180, auto_rotate, auto_deskew, reset_transforms, set_cleanup, reset_cleanup, or set_role (normal, cover, image, ignored).',
        inputSchema: z.object({
          pageNumbers: z.array(z.coerce.number().int().min(1)).min(1).max(200),
          action: z.enum([
            'rotate_cw',
            'rotate_ccw',
            'rotate_180',
            'auto_rotate',
            'auto_deskew',
            'reset_transforms',
            'set_cleanup',
            'reset_cleanup',
            'set_role',
          ]),
          cleanup: z
            .object({
              invert: z.boolean().optional(),
              normalizeBackground: z.boolean().optional(),
              despeckle: z.boolean().optional(),
              brightness: z.coerce.number().int().min(-100).max(100).optional(),
              contrast: z.coerce.number().int().min(-100).max(100).optional(),
              adaptiveBinarize: z.boolean().optional(),
              binarizeThreshold: z.coerce.number().int().min(-50).max(50).optional(),
              strokeWeight: z.coerce.number().int().min(-2).max(2).optional(),
            })
            .optional(),
          role: z.enum(['normal', 'cover', 'image', 'ignored']).optional(),
        }),
        annotations: { destructiveHint: false },
      },
      async (args) => requireWorkflow(context).preparePages(args),
    ),
  );

  handles.push(
    defineTool(
      server,
      'manage_ocr_areas',
      {
        title: 'Manage Existing OCR Areas',
        description:
          'Manages existing Manual OCR areas without numeric bounding-box geometry: set_type (text, image, ignored), reorder, set_language (auto, pack, multi-lang, or project:<fontId>), set_semantic_role (body, heading1..heading3, subtitle, cite, epigraph, poem, note), set_section_title (compatibility shorthand), delete_area, clear_areas, or apply_template. Never overwrites existing recognized text when only changing language or template.',
        inputSchema: z.object({
          action: z.enum([
            'set_type',
            'reorder',
            'set_language',
            'set_section_title',
            'set_semantic_role',
            'delete_area',
            'clear_areas',
            'apply_template',
          ]),
          pageNumber: z.coerce.number().int().min(1).optional(),
          pageNumbers: z.array(z.coerce.number().int().min(1)).max(200).optional(),
          areaId: z.string().min(1).max(120).optional(),
          areaType: z.enum(['text', 'notes', 'image', 'ignored']).optional(),
          newOrder: z.coerce.number().int().min(1).optional(),
          language: z.string().min(1).max(128).optional(),
          sectionTitle: z.boolean().optional(),
          semanticRole: z
            .enum([
              'body',
              'heading1',
              'heading2',
              'heading3',
              'subtitle',
              'cite',
              'epigraph',
              'poem',
              'note',
            ])
            .optional(),
          templateName: z.string().min(1).max(128).optional(),
        }),
        annotations: { destructiveHint: false },
      },
      async (args) => requireWorkflow(context).manageAreas(args),
    ),
  );

  handles.push(
    defineTool(
      server,
      'run_ocr_action',
      {
        title: 'Run Local Offline OCR Action',
        description:
          'Runs local offline OCR operations: analyze_layout, recognize_area, re_recognize_area, recognize_pages, or extract_embedded_text. Single-area/single-page runs directly; multi-page runs (>1 page) show an in-chat confirmation card first. Reports missing/disabled language packs cleanly.',
        inputSchema: z.object({
          action: z.enum([
            'analyze_layout',
            'recognize_area',
            're_recognize_area',
            'recognize_pages',
            'extract_embedded_text',
          ]),
          pageNumber: z.coerce.number().int().min(1).optional(),
          pageNumbers: z.array(z.coerce.number().int().min(1)).max(500).optional(),
          areaId: z.string().min(1).max(120).optional(),
          reRecognize: z.boolean().optional(),
          conflictPolicy: z.enum(['skip', 'replace']).optional(),
        }),
        annotations: { destructiveHint: false },
      },
      async (args) => requireWorkflow(context).runOcrAction(args),
    ),
  );

  handles.push(
    defineTool(
      server,
      'get_ocr_accuracy_rules',
      {
        title: 'Get OCR Word Lists and Substitution Rules',
        description:
          'Reads paginated Per-Project, Global, or effective merged OCR word lists and post-OCR substitution rules (showing per-project override precedence).',
        inputSchema: z.object({
          scope: z.enum(['project', 'global', 'effective']).optional(),
          offset: z.coerce.number().int().min(0).optional(),
          limit: z.coerce.number().int().min(1).max(50).optional(),
        }),
        annotations: { readOnlyHint: true, idempotentHint: true },
      },
      async (args) => {
        const { offset, limit } = clampPagination(args.offset, args.limit, 30, 50);
        const raw = await requireWorkflow(context).getAccuracyRules({
          scope: args.scope ?? 'effective',
          offset,
          limit,
        });
        return fitArrayPayload(raw, 'rules');
      },
    ),
  );

  handles.push(
    defineTool(
      server,
      'update_ocr_accuracy_rules',
      {
        title: 'Update OCR Accuracy Rules',
        description:
          'Adds/removes OCR word-list entries or upserts/toggles/removes/suppresses post-OCR substitution rules (validating regex before accepting), or applies enabled substitutions to unedited areas. Project rules execute directly; Global rule changes show an in-chat confirmation card first.',
        inputSchema: z.object({
          action: z.enum([
            'add_words',
            'remove_words',
            'upsert_rule',
            'remove_rule',
            'toggle_rule',
            'suppress_global_rule',
            'apply_substitutions',
          ]),
          scope: z.enum(['project', 'global']).optional(),
          words: z.array(z.string().min(1).max(120)).max(100).optional(),
          rule: z
            .object({
              id: z.string().max(120).optional(),
              find: z.string().min(1).max(500),
              replace: z.string().max(500),
              caseSensitive: z.boolean().optional(),
              regex: z.boolean().optional(),
              enabled: z.boolean().optional(),
              language: z.string().max(32).optional(),
            })
            .optional(),
          ruleId: z.string().min(1).max(120).optional(),
          includeUserEdited: z.boolean().optional(),
        }),
        annotations: { destructiveHint: false },
      },
      async (args) => requireWorkflow(context).updateAccuracyRules(args),
    ),
  );

  handles.push(
    defineTool(
      server,
      'propose_ocr_generate_fb2',
      {
        title: 'Propose Generating FB2 Book',
        description:
          'Checks Manual OCR project readiness for FB2 assembly and presents an in-chat confirmation card with blockers/warnings and hyphen/paragraph options; assembles and opens the FB2 book on user approval.',
        inputSchema: z.object({
          rejoinHyphens: z.boolean().optional(),
          mergeParagraphs: z.boolean().optional(),
          linkSuperscriptNotes: z.boolean().optional(),
        }),
        annotations: { destructiveHint: false },
      },
      async (args) => requireWorkflow(context).proposeGenerateFb2(args),
    ),
  );

  return handles;
}
