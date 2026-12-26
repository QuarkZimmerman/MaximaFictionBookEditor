/**
 * Feature 028 (`FR-011`, `FR-012`, `contracts/ai-catalogue.md §2.1–§2.2`): universal compact Help
 * MCP tools (`search_help`, `read_help_topic`) exposed across every active AI context.
 *
 * Uses dynamic imports via `@/features/help/search` so Help topic chunks load lazily from
 * `help-data-<lang>` only when invoked (never bundled into `ai-assistant` or startup `index`).
 */

import type { McpServer, RegisteredTool } from '@modelcontextprotocol/server';
import { z } from 'zod';

import {
  normalizeHelpLanguage,
  readHelpTopicsByIds,
  searchHelp,
  type HelpContextTag,
} from '@/features/help/search';
import type { CatalogueContext } from '@/model/store';

import { defineTool, type ToolContext } from '../catalogue';

export const HELP_TOOL_NAMES = ['search_help', 'read_help_topic'] as const;

const HELP_CONTEXT_ENUM = z.enum([
  'global',
  'fb2',
  'package',
  'ocr',
  'font_training',
  'batch',
  'settings',
]);
const HELP_LANGUAGE_ENUM = z.enum(['en', 'ru', 'uk']);

function defaultHelpContextOf(mode: CatalogueContext): HelpContextTag {
  if (mode === 'fb2') return 'fb2';
  if (mode === 'package') return 'package';
  if (mode === 'ocr') return 'ocr';
  return 'batch';
}

export function registerHelpTools(
  server: McpServer,
  context: ToolContext,
  mode: CatalogueContext,
): RegisteredTool[] {
  const resolveLanguage = (requested?: 'en' | 'ru' | 'uk') =>
    normalizeHelpLanguage(requested ?? context.deps.helpLanguage?.() ?? 'en');

  const searchHandle = defineTool(
    server,
    'search_help',
    {
      title: 'Search Built-in Help',
      description:
        'Searches or browses the offline built-in editor Help index (en, ru, uk) and returns compact topic metadata (id, category, title, summary, related) without full bodies. Call read_help_topic with 1-3 ids to read details.',
      inputSchema: z.object({
        query: z.string().max(200).optional(),
        category: z.string().max(64).optional(),
        context: HELP_CONTEXT_ENUM.optional(),
        language: HELP_LANGUAGE_ENUM.optional(),
        limit: z.coerce.number().int().min(1).max(20).optional(),
      }),
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async (args) => {
      const language = resolveLanguage(args.language);
      return (await searchHelp({
        ...(args.query !== undefined ? { query: args.query } : {}),
        ...(args.category !== undefined ? { category: args.category } : {}),
        context: args.context ?? defaultHelpContextOf(mode),
        language,
        ...(args.limit !== undefined ? { limit: args.limit } : {}),
      })) as unknown as Record<string, unknown>;
    },
  );

  const readHandle = defineTool(
    server,
    'read_help_topic',
    {
      title: 'Read Help Topic Chunk',
      description:
        'Reads 1 to 3 compact, self-contained Help topic chunks by id (each <= 4 KB), explaining what the feature is, how to use it, options, tips, and related topic ids.',
      inputSchema: z.object({
        ids: z.array(z.string().min(1).max(80)).min(1).max(3),
        language: HELP_LANGUAGE_ENUM.optional(),
      }),
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async (args) => {
      const language = resolveLanguage(args.language);
      return (await readHelpTopicsByIds(args.ids, language)) as unknown as Record<string, unknown>;
    },
  );

  return [searchHandle, readHandle];
}
