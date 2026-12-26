/**
 * Feature 028 (`FR-001`, `FR-002`, `contracts/ai-catalogue.md §1, §2.3`): context-scoped
 * deferred tool groups and the compact `enable_tool_group` meta-tool.
 *
 * Lives under `src/ai/tools/` inside the lazy `ai-assistant` chunk.
 */

import type { McpServer, RegisteredTool } from '@modelcontextprotocol/server';
import { z } from 'zod';

import type { CatalogueContext, DeferredToolGroup } from '@/model/store';

import { defineTool, ToolError } from '../catalogue';

export const CONTEXT_DEFERRED_GROUPS: Readonly<
  Record<CatalogueContext, readonly DeferredToolGroup[]>
> = {
  fb2: ['tables', 'scripts'],
  package: [],
  ocr: ['font_training'],
  batch: [],
};

export const GROUP_DESCRIPTIONS: Readonly<Record<DeferredToolGroup, string>> = {
  tables: 'Table inspection and structural table editing tools (read_table, edit_table)',
  scripts:
    'User-script discovery, reading, running, authoring, and backup tools (list_scripts, read_script, read_resource, list_script_backups, run_script, propose_script, reload_scripts, restore_script_backup)',
  font_training:
    'Manual OCR custom book font training tools (get_ocr_font_training_state, list_ocr_training_lines, edit_ocr_training_dataset, propose_ocr_font_training_run, manage_ocr_trained_font)',
};

export function allowedGroupsForContext(mode: CatalogueContext): readonly DeferredToolGroup[] {
  return CONTEXT_DEFERRED_GROUPS[mode];
}

export function inactiveGroupsForContext(
  mode: CatalogueContext,
  active: ReadonlySet<DeferredToolGroup>,
): DeferredToolGroup[] {
  return allowedGroupsForContext(mode).filter((g) => !active.has(g));
}

export function buildEnableToolGroupDescription(
  mode: CatalogueContext,
  active: ReadonlySet<DeferredToolGroup>,
): string {
  const inactive = inactiveGroupsForContext(mode, active);
  const list = inactive.map((g) => `"${g}": ${GROUP_DESCRIPTIONS[g]}`).join('; ');
  return `Activates a deferred specialized tool group for this session so its tools become callable on the next round. Available: ${list || 'none'}.`;
}

export interface EnableGroupController {
  mode: CatalogueContext;
  active: ReadonlySet<DeferredToolGroup>;
  activate(group: DeferredToolGroup): Promise<{ activated: boolean; unlockedTools: string[] }>;
}

/**
 * Registers the `enable_tool_group` meta-tool for `mode` and returns its `RegisteredTool` handle
 * so the catalogue can update/disable it whenever deferred groups activate.
 */
export function registerEnableToolGroupMetaTool(
  server: McpServer,
  controller: EnableGroupController,
): RegisteredTool | null {
  const allowed = allowedGroupsForContext(controller.mode);
  if (allowed.length === 0) return null;

  const schema = z.object({
    group: z.enum(allowed as [DeferredToolGroup, ...DeferredToolGroup[]]),
  });

  return defineTool(
    server,
    'enable_tool_group',
    {
      title: 'Enable Deferred Tool Group',
      description: buildEnableToolGroupDescription(controller.mode, controller.active),
      inputSchema: schema,
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async ({ group }) => {
      if (!allowed.includes(group)) {
        throw new ToolError(
          'groupUnavailableInContext',
          `Tool group "${group}" is not available in "${controller.mode}" context.`,
          { hint: `Allowed groups here: ${allowed.join(', ')}.` },
        );
      }
      const { activated, unlockedTools } = await controller.activate(group);
      return {
        activated: group,
        alreadyActive: !activated,
        unlockedTools,
        note: `The "${group}" tools are now enabled and will appear in your available tool list on the next turn.`,
      };
    },
  );
}
