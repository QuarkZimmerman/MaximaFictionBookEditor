/**
 * Feature 028 (US5, `FR-026`–`FR-031`, `contracts/ai-catalogue.md §5`): 5 privacy-safe Batch
 * Conversion MCP tools exposed strictly when the AI panel context switcher is set to Batch
 * Conversion. Never accepts or transmits raw OS filesystem paths; approving `propose_batch_run`
 * launches the strictly modal `BatchConverterDialog`.
 *
 * Lives under `src/ai/tools/` inside the lazy `ai-assistant` chunk.
 */

import type { McpServer, RegisteredTool } from '@modelcontextprotocol/server';
import { z } from 'zod';

import { defineTool, ToolError, type ToolContext } from '../catalogue';
import {
  clampPagination,
  fitArrayPayload,
  MAX_TOOL_RESPONSE_BYTES,
  utf8ByteLength,
} from './payloadLimits';

export const BATCH_TOOL_NAMES = [
  'get_batch_config',
  'update_batch_config',
  'request_batch_folder_selection',
  'propose_batch_run',
  'get_batch_report',
] as const;

const BATCH_FORMAT_ENUM = z.enum(['epub', 'mobi', 'pdf', 'txt', 'markdown', 'docx']);

export interface BatchConfigPatchArgs {
  direction?: 'fb2ToExport' | 'importToFb2';
  exportFormat?: 'epub' | 'mobi' | 'pdf' | 'txt' | 'markdown' | 'docx';
  importAll?: boolean;
  importFormats?: Partial<Record<'epub' | 'mobi' | 'pdf' | 'txt' | 'markdown' | 'docx', boolean>>;
  includeSubfolders?: boolean;
  inPlace?: boolean;
  keepTree?: boolean;
  overwrite?: boolean;
  zipOutput?: boolean;
  fixBroken?: boolean;
  parallel?: boolean;
  workerCount?: number;
  pdfUseOcr?: boolean;
  ocrAutoDetect?: boolean;
  ocrLanguages?: string[];
  namingMode?: 'source' | 'custom';
  namingPattern?: string;
  namingTransliteration?: 'auto' | 'none' | 'transliterate';
  exportSettingsOverrides?: {
    pdf?: Record<string, unknown>;
    txt?: Record<string, unknown>;
    mobi?: Record<string, unknown>;
    markdown?: Record<string, unknown>;
    docx?: Record<string, unknown>;
  };
}

export interface BatchCatalogueDeps {
  getConfig(): Promise<Record<string, unknown>>;
  updateConfig(patch: BatchConfigPatchArgs): Promise<Record<string, unknown>>;
  requestFolderSelection(target: 'source' | 'destination'): Promise<Record<string, unknown>>;
  proposeRun(): Promise<Record<string, unknown>>;
  getReport(args: {
    filter: 'summary' | 'failed' | 'skipped' | 'fixed' | 'ocr';
    offset: number;
    limit: number;
  }): Promise<Record<string, unknown>>;
}

function requireBatch(context: ToolContext): BatchCatalogueDeps {
  const batch = context.deps.batch;
  if (!batch) {
    throw new ToolError('unavailable', 'Batch Conversion tools are not available right now.');
  }
  return batch;
}

export function registerBatchTools(server: McpServer, context: ToolContext): RegisteredTool[] {
  const handles: RegisteredTool[] = [];

  handles.push(
    defineTool(
      server,
      'get_batch_config',
      {
        title: 'Get Batch Converter Configuration',
        description:
          'Reads the persisted Batch Converter settings, available OCR language packs, validation diagnostics, and privacy-safe folder readiness labels (leaf folder names only; never full OS paths).',
        inputSchema: z.object({}),
        annotations: { readOnlyHint: true, idempotentHint: true },
      },
      async () => requireBatch(context).getConfig(),
    ),
  );

  handles.push(
    defineTool(
      server,
      'update_batch_config',
      {
        title: 'Update Batch Converter Configuration',
        description:
          'Updates and persists Batch Converter options (direction, formats, subfolders, inPlace, keepTree, overwrite, zipOutput, fixBroken, parallel/workerCount, PDF OCR, custom namingPattern/transliteration, per-format export overrides) and returns validation status. Cannot set filesystem paths directly — use request_batch_folder_selection.',
        inputSchema: z
          .object({
            direction: z.enum(['fb2ToExport', 'importToFb2']).optional(),
            exportFormat: BATCH_FORMAT_ENUM.optional(),
            importAll: z.boolean().optional(),
            importFormats: z
              .object({
                epub: z.boolean().optional(),
                mobi: z.boolean().optional(),
                pdf: z.boolean().optional(),
                txt: z.boolean().optional(),
                markdown: z.boolean().optional(),
                docx: z.boolean().optional(),
              })
              .optional(),
            includeSubfolders: z.boolean().optional(),
            inPlace: z.boolean().optional(),
            keepTree: z.boolean().optional(),
            overwrite: z.boolean().optional(),
            zipOutput: z.boolean().optional(),
            fixBroken: z.boolean().optional(),
            parallel: z.boolean().optional(),
            workerCount: z.coerce.number().int().min(1).max(32).optional(),
            pdfUseOcr: z.boolean().optional(),
            ocrAutoDetect: z.boolean().optional(),
            ocrLanguages: z.array(z.string().min(2).max(32)).max(8).optional(),
            namingMode: z.enum(['source', 'custom']).optional(),
            namingPattern: z.string().max(240).optional(),
            namingTransliteration: z.enum(['auto', 'none', 'transliterate']).optional(),
            exportSettingsOverrides: z
              .object({
                pdf: z.record(z.string(), z.unknown()).optional(),
                txt: z.record(z.string(), z.unknown()).optional(),
                mobi: z.record(z.string(), z.unknown()).optional(),
                markdown: z.record(z.string(), z.unknown()).optional(),
                docx: z.record(z.string(), z.unknown()).optional(),
              })
              .optional(),
          })
          .strict(),
        annotations: { destructiveHint: false },
      },
      async (args) => requireBatch(context).updateConfig(args),
    ),
  );

  handles.push(
    defineTool(
      server,
      'request_batch_folder_selection',
      {
        title: 'Request Batch Folder Picker',
        description:
          'Opens the native OS folder picker so the user selects the source or destination folder for Batch Conversion, saves it locally, and returns only readiness state and sanitized leaf folder label (never full OS path).',
        inputSchema: z.object({
          target: z.enum(['source', 'destination']),
        }),
        annotations: { destructiveHint: false },
      },
      async ({ target }) => requireBatch(context).requestFolderSelection(target),
    ),
  );

  handles.push(
    defineTool(
      server,
      'propose_batch_run',
      {
        title: 'Propose Batch Conversion Run',
        description:
          'Validates the staged Batch Converter configuration and displays an in-chat confirmation card with overwrite/OCR warnings. On user approval, opens the modal Batch Converter dialog and executes the batch run non-interactively, returning a privacy-safe report summary when finished.',
        inputSchema: z.object({}),
        annotations: { destructiveHint: false },
      },
      async () => {
        const res = await requireBatch(context).proposeRun();
        if (
          res.report &&
          typeof res.report === 'object' &&
          utf8ByteLength(JSON.stringify(res)) > MAX_TOOL_RESPONSE_BYTES
        ) {
          let bounded = fitArrayPayload(res.report as Record<string, unknown>, 'groupedFailures');
          if (
            utf8ByteLength(JSON.stringify({ ...res, report: bounded })) > MAX_TOOL_RESPONSE_BYTES
          ) {
            bounded = fitArrayPayload(bounded, 'groupedSkips');
          }
          return { ...res, report: bounded };
        }
        return res;
      },
    ),
  );

  handles.push(
    defineTool(
      server,
      'get_batch_report',
      {
        title: 'Get Batch Conversion Report Summary',
        description:
          'Returns a compact, privacy-sanitized summary of the latest Batch Conversion run (totals, grouped failure/skip causes with counts, and paginated relative display names — never full OS paths).',
        inputSchema: z.object({
          filter: z.enum(['summary', 'failed', 'skipped', 'fixed', 'ocr']).optional(),
          offset: z.coerce.number().int().min(0).optional(),
          limit: z.coerce.number().int().min(1).max(40).optional(),
        }),
        annotations: { readOnlyHint: true, idempotentHint: true },
      },
      async (args) => {
        const { offset, limit } = clampPagination(args.offset, args.limit, 20, 40);
        const raw = await requireBatch(context).getReport({
          filter: args.filter ?? 'summary',
          offset,
          limit,
        });
        let bounded = fitArrayPayload(raw, 'items');
        // Also cap grouped failure/skip slices when `filter === 'summary'` and reasons are lengthy.
        if (utf8ByteLength(JSON.stringify(bounded)) > MAX_TOOL_RESPONSE_BYTES) {
          bounded = fitArrayPayload(bounded, 'groupedFailures');
        }
        if (utf8ByteLength(JSON.stringify(bounded)) > MAX_TOOL_RESPONSE_BYTES) {
          bounded = fitArrayPayload(bounded, 'groupedSkips');
        }
        return bounded;
      },
    ),
  );

  return handles;
}
