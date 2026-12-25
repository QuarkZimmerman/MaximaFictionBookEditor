/**
 * Feature 028 (US4, `FR-022`–`FR-025`, `contracts/ai-catalogue.md §4`): 5 deferred Manual OCR
 * Font Training MCP tools activated on demand via `enable_tool_group({ group: 'font_training' })`
 * or automatically when Font Training opens. Never transmits line-crop PNGs or binary fonts.
 *
 * Lives under `src/ai/tools/` inside the lazy `ai-assistant` chunk.
 */

import type { McpServer, RegisteredTool } from '@modelcontextprotocol/server';
import { z } from 'zod';

import { defineTool, ToolError, type ToolContext } from '../catalogue';
import { clampPagination, fitArrayPayload } from './payloadLimits';

export const OCR_FONT_TRAINING_TOOL_NAMES = [
  'get_ocr_font_training_state',
  'list_ocr_training_lines',
  'edit_ocr_training_dataset',
  'propose_ocr_font_training_run',
  'manage_ocr_trained_font',
] as const;

export interface OcrFontTrainingCatalogueDeps {
  getState(): Promise<Record<string, unknown>>;
  listLines(args: {
    fontId: string;
    status?: 'all' | 'pending' | 'confirmed' | 'excluded' | 'unsupported';
    offset: number;
    limit: number;
  }): Promise<Record<string, unknown>>;
  editDataset(args: {
    fontId?: string;
    fontName?: string;
    baseLanguage?: string;
    action: 'collect_lines' | 'update_lines' | 'remove_lines' | 'validate_dataset';
    targets?: { pageNumber: number; areaId?: string }[];
    updates?: {
      lineId: string;
      groundTruth?: string;
      status?: 'pending' | 'confirmed' | 'excluded';
    }[];
    lineIds?: string[];
    mode?: 'area' | 'project';
  }): Promise<Record<string, unknown>>;
  proposeRun(args: {
    fontId?: string;
    fontName?: string;
    baseLanguage: string;
    preset?: 'quick' | 'standard' | 'thorough';
    startFrom?: 'base' | 'previous';
    mode?: 'area' | 'project';
  }): Promise<Record<string, unknown>>;
  manageFont(args: {
    fontId: string;
    action: 'rename' | 'set_default' | 'assign_to_areas' | 'delete';
    newName?: string;
    targets?: { pageNumber: number; areaId: string }[];
  }): Promise<Record<string, unknown>>;
}

function requireTraining(context: ToolContext): OcrFontTrainingCatalogueDeps {
  const ft = context.deps.ocrFontTraining;
  if (!ft) {
    throw new ToolError(
      'unavailable',
      'OCR Font Training tools are not bound to an active Manual OCR project.',
    );
  }
  return ft;
}

export function registerOcrFontTrainingTools(
  server: McpServer,
  context: ToolContext,
): RegisteredTool[] {
  const handles: RegisteredTool[] = [];

  handles.push(
    defineTool(
      server,
      'get_ocr_font_training_state',
      {
        title: 'Get OCR Font Training State',
        description:
          'Lists project trained fonts (names, base packs, iteration history with before/after CER and up to 5 text-only sample comparisons, default status, referenced area counts) and installed base language packs (trainable best vs fast-only). Never returns images or binary font bytes.',
        inputSchema: z.object({}),
        annotations: { readOnlyHint: true, idempotentHint: true },
      },
      async () => requireTraining(context).getState(),
    ),
  );

  handles.push(
    defineTool(
      server,
      'list_ocr_training_lines',
      {
        title: 'List OCR Training Lines',
        description:
          'Lists paginated text-only training dataset lines for a project font (lineId, pageNumber, areaId, status, rawText, groundTruth, unsupportedChars), filterable by pending, confirmed, excluded, or unsupported.',
        inputSchema: z.object({
          fontId: z.string().min(1).max(120),
          status: z.enum(['all', 'pending', 'confirmed', 'excluded', 'unsupported']).optional(),
          offset: z.coerce.number().int().min(0).optional(),
          limit: z.coerce.number().int().min(1).max(40).optional(),
        }),
        annotations: { readOnlyHint: true, idempotentHint: true },
      },
      async (args) => {
        const { offset, limit } = clampPagination(args.offset, args.limit, 20, 40);
        const raw = await requireTraining(context).listLines({
          fontId: args.fontId,
          ...(args.status ? { status: args.status } : {}),
          offset,
          limit,
        });
        return fitArrayPayload(raw, 'lines');
      },
    ),
  );

  handles.push(
    defineTool(
      server,
      'edit_ocr_training_dataset',
      {
        title: 'Edit or Validate OCR Training Dataset',
        description:
          'Collects candidate text lines from OCR areas/pages (local line slicing), updates ground-truth text or confirmed/excluded status, removes lines, or validates the dataset against the base language pack (reporting unsupported characters like Latin I in rus, pack trainability, and line-count thresholds).',
        inputSchema: z.object({
          fontId: z.string().min(1).max(120).optional(),
          fontName: z.string().min(1).max(64).optional(),
          baseLanguage: z.string().min(2).max(32).optional(),
          action: z.enum(['collect_lines', 'update_lines', 'remove_lines', 'validate_dataset']),
          targets: z
            .array(
              z.object({
                pageNumber: z.coerce.number().int().min(1),
                areaId: z.string().min(1).max(120).optional(),
              }),
            )
            .max(50)
            .optional(),
          updates: z
            .array(
              z.object({
                lineId: z.string().min(1).max(120),
                groundTruth: z.string().max(1000).optional(),
                status: z.enum(['pending', 'confirmed', 'excluded']).optional(),
              }),
            )
            .max(100)
            .optional(),
          lineIds: z.array(z.string().min(1).max(120)).max(100).optional(),
          mode: z.enum(['area', 'project']).optional(),
        }),
        annotations: { destructiveHint: false },
      },
      async (args) => requireTraining(context).editDataset(args),
    ),
  );

  handles.push(
    defineTool(
      server,
      'propose_ocr_font_training_run',
      {
        title: 'Propose CPU OCR Font Training Run',
        description:
          'Pre-validates trainable high-accuracy base pack and confirmed line count, then shows an in-chat confirmation card with CPU-only runtime warning. On approval, opens the Font Training progress and visual Before/After review dialog and returns the decision (kept, discarded, cancelled) with before/after CER and text comparisons.',
        inputSchema: z.object({
          fontId: z.string().min(1).max(120).optional(),
          fontName: z.string().min(1).max(64).optional(),
          baseLanguage: z.string().min(2).max(32),
          preset: z.enum(['quick', 'standard', 'thorough']).optional(),
          startFrom: z.enum(['base', 'previous']).optional(),
          mode: z.enum(['area', 'project']).optional(),
        }),
        annotations: { destructiveHint: false },
      },
      async (args) => requireTraining(context).proposeRun(args),
    ),
  );

  handles.push(
    defineTool(
      server,
      'manage_ocr_trained_font',
      {
        title: 'Manage Project Trained Font',
        description:
          'Renames a project trained font, sets it as Project Default, assigns it to specific areas (without overwriting existing recognized text), or deletes it (showing a confirmation card when areas still reference it).',
        inputSchema: z.object({
          fontId: z.string().min(1).max(120),
          action: z.enum(['rename', 'set_default', 'assign_to_areas', 'delete']),
          newName: z.string().min(1).max(64).optional(),
          targets: z
            .array(
              z.object({
                pageNumber: z.coerce.number().int().min(1),
                areaId: z.string().min(1).max(120),
              }),
            )
            .max(200)
            .optional(),
        }),
        annotations: { destructiveHint: false },
      },
      async (args) => requireTraining(context).manageFont(args),
    ),
  );

  return handles;
}
