// @vitest-environment node
/**
 * Feature 028 (US1, T015; FR-001..FR-004, SC-001, SC-002): context-scoped MCP catalogue
 * isolation, deferred tool-group activation (`enable_tool_group`), FB2 baseline payload budget,
 * out-of-context `unknownTool` rejection, and `<= 16 KB` payload bounds.
 */

import {
  BATCH_TOOL_NAMES,
  CATALOGUE_VERSION,
  createCatalogue,
  FB2_CORE_TOOL_NAMES,
  HELP_TOOL_NAMES,
  OCR_FONT_TRAINING_TOOL_NAMES,
  OCR_MODE_TOOL_NAMES,
  PACKAGE_MODE_TOOL_NAMES,
  SCRIPT_GROUP_TOOL_NAMES,
  TABLE_GROUP_TOOL_NAMES,
  TOOL_NAMES,
} from '@/ai/catalogue';
import {
  containsRawOsPath,
  fitArrayPayload,
  MAX_TOOL_RESPONSE_BYTES,
  sanitizeFolderLabel,
  sanitizeRelativeDisplayPath,
  utf8ByteLength,
} from '@/ai/tools/payloadLimits';

import { harness, tablesBook } from './catalogueHarness';

describe('Feature 028 US1 — context-scoped MCP catalogue isolation (SC-001, SC-002)', () => {
  it('bumps CATALOGUE_VERSION to 4', () => {
    expect(CATALOGUE_VERSION).toBe(4);
  });

  it('exposes lean 19-tool FB2 non-table baseline (strictly smaller than full 26-tool legacy FB2 set) with 0 OCR/Font/Batch tools', async () => {
    const base = await harness({ activeGroups: [] });
    const fullLegacy = await harness({ activeGroups: ['scripts', 'tables'] });
    try {
      const baseNames = base.catalogue.listed().map((t) => t.name);
      expect(baseNames).toEqual([...FB2_CORE_TOOL_NAMES, ...HELP_TOOL_NAMES, 'enable_tool_group']);
      expect(baseNames).toHaveLength(19);
      // Zero script, table, OCR, Font Training, or Batch tools in non-table FB2 baseline.
      for (const excluded of [
        ...SCRIPT_GROUP_TOOL_NAMES,
        ...TABLE_GROUP_TOOL_NAMES,
        ...OCR_FONT_TRAINING_TOOL_NAMES,
        ...BATCH_TOOL_NAMES,
        'list_ocr_page_areas',
        'get_ocr_area_text',
        'set_ocr_area_text',
      ]) {
        expect(baseNames).not.toContain(excluded);
      }

      // SC-002: FB2 non-table baseline JSON tool definitions are strictly smaller than the
      // pre-feature 26-tool FB2 catalogue (excluding the 2 new Help tools).
      const baselineBytes = utf8ByteLength(JSON.stringify(base.catalogue.tools()));
      const legacy26Tools = fullLegacy.catalogue
        .tools()
        .filter((t) => (TOOL_NAMES as readonly string[]).includes(t.function.name));
      const legacy26Bytes = utf8ByteLength(JSON.stringify(legacy26Tools));
      expect(baselineBytes).toBeLessThan(legacy26Bytes);

      // Out-of-context and inactive deferred tool calls reject cleanly as unknownTool.
      const ocrAttempt = await base.catalogue.call('list_ocr_page_areas', {});
      expect(ocrAttempt.isError).toBe(true);
      expect(ocrAttempt.error?.code).toBe('unknownTool');

      const scriptAttempt = await base.catalogue.call('list_scripts', {});
      expect(scriptAttempt.isError).toBe(true);
      expect(scriptAttempt.error?.code).toBe('unknownTool');
    } finally {
      await base.catalogue.close();
      await fullLegacy.catalogue.close();
    }
  });

  it('auto-includes table tools when the FB2 document contains a table and unlocks scripts dynamically via enable_tool_group', async () => {
    const h = await harness({ doc: tablesBook(), activeGroups: ['tables'] });
    try {
      const initialNames = h.catalogue.listed().map((t) => t.name);
      expect(initialNames).toContain('read_table');
      expect(initialNames).toContain('edit_table');
      expect(initialNames).not.toContain('list_scripts');
      expect(initialNames).toContain('enable_tool_group');

      // Attempting to activate an OCR-only group in FB2 mode returns contracted groupUnavailableInContext.
      const badGroup = await h.catalogue.call('enable_tool_group', { group: 'font_training' });
      expect(badGroup.isError).toBe(true);
      expect(badGroup.error?.code).toBe('groupUnavailableInContext');

      // Activating 'scripts' unlocks all 8 script tools immediately and removes enable_tool_group.
      const ok = await h.catalogue.call('enable_tool_group', { group: 'scripts' });
      expect(ok.isError).toBe(false);
      const afterNames = h.catalogue.listed().map((t) => t.name);
      for (const name of SCRIPT_GROUP_TOOL_NAMES) {
        expect(afterNames).toContain(name);
      }
      expect(afterNames).not.toContain('enable_tool_group');
    } finally {
      await h.catalogue.close();
    }
  });

  it('isolates Package context to 7 tools (5 description/schema + 2 Help) with 0 FB2/OCR/Batch tools', async () => {
    const h = await harness({ mode: 'package' });
    try {
      const names = h.catalogue.listed().map((t) => t.name);
      expect(names).toEqual([...PACKAGE_MODE_TOOL_NAMES, ...HELP_TOOL_NAMES]);
      expect(names).toHaveLength(7);
      expect(names).not.toContain('enable_tool_group');
      expect(names).not.toContain('read_part');
      expect(names).not.toContain('get_batch_config');
    } finally {
      await h.catalogue.close();
    }
  });

  it('isolates Manual OCR context and defers font_training until enable_tool_group is called', async () => {
    const h = await harness({ mode: 'ocr' });
    try {
      const initialNames = h.catalogue.listed().map((t) => t.name);
      for (const name of [...OCR_MODE_TOOL_NAMES, ...HELP_TOOL_NAMES, 'enable_tool_group']) {
        expect(initialNames).toContain(name);
      }
      // Zero FB2 body/table/script, Batch, or deferred Font Training tools in baseline OCR.
      for (const excluded of [
        'read_part',
        'replace_node',
        'read_table',
        'list_scripts',
        ...BATCH_TOOL_NAMES,
        ...OCR_FONT_TRAINING_TOOL_NAMES,
      ]) {
        expect(initialNames).not.toContain(excluded);
      }

      const activate = await h.catalogue.call('enable_tool_group', { group: 'font_training' });
      expect(activate.isError).toBe(false);
      const afterNames = h.catalogue.listed().map((t) => t.name);
      for (const name of OCR_FONT_TRAINING_TOOL_NAMES) {
        expect(afterNames).toContain(name);
      }
      expect(afterNames).not.toContain('enable_tool_group');
      expect(h.catalogue.activeGroups()).toEqual(['font_training']);

      // Cross-context group call in OCR mode also returns contracted groupUnavailableInContext.
      const h2 = await harness({ mode: 'ocr' });
      try {
        const wrong = await h2.catalogue.call('enable_tool_group', { group: 'scripts' });
        expect(wrong.isError).toBe(true);
        expect(wrong.error?.code).toBe('groupUnavailableInContext');
      } finally {
        await h2.catalogue.close();
      }
    } finally {
      await h.catalogue.close();
    }
  });

  it('isolates Batch context to Batch + Help tools only with 0 FB2/Package/OCR/Font Training tools', async () => {
    const h = await harness({ mode: 'batch' });
    try {
      const names = h.catalogue.listed().map((t) => t.name);
      expect(names).toEqual([...BATCH_TOOL_NAMES, ...HELP_TOOL_NAMES]);
      expect(names).not.toContain('enable_tool_group');
      for (const excluded of [
        'get_context',
        'get_description',
        'read_part',
        'list_scripts',
        'list_ocr_page_areas',
        ...OCR_FONT_TRAINING_TOOL_NAMES,
      ]) {
        expect(names).not.toContain(excluded);
      }
      const fb2Call = await h.catalogue.call('get_outline', {});
      expect(fb2Call.isError).toBe(true);
      expect(fb2Call.error?.code).toBe('unknownTool');
    } finally {
      await h.catalogue.close();
    }
  });

  it('enforces <= 16 KB response cap and strips raw OS paths via payloadLimits helpers', () => {
    const huge = {
      items: Array.from({ length: 500 }, (_, i) => ({
        id: `item-${i}`,
        detail: 'x'.repeat(120),
      })),
      hasMore: false,
    };
    const bounded = fitArrayPayload(huge, 'items');
    expect(utf8ByteLength(JSON.stringify(bounded))).toBeLessThanOrEqual(MAX_TOOL_RESPONSE_BYTES);
    expect(bounded.hasMore).toBe(true);
    expect(bounded.items.length).toBeLessThan(500);

    expect(sanitizeFolderLabel('C:\\Users\\Alice\\Documents\\MyBooks\\')).toBe('MyBooks');
    expect(sanitizeFolderLabel('/home/alice/books/scifi')).toBe('scifi');
    expect(sanitizeFolderLabel('C:\\')).toBe('root');
    expect(sanitizeRelativeDisplayPath('C:\\Users\\Alice\\sub\\book.fb2')).toBe(
      'Users/Alice/sub/book.fb2',
    );
    expect(containsRawOsPath({ msg: 'saved in C:\\Users\\Alice\\books' })).toBe(true);
    expect(containsRawOsPath({ msg: 'saved in /home/alice/books/a.fb2' })).toBe(true);
    expect(containsRawOsPath({ folderLabel: 'books', relativeItem: 'sub/a.fb2' })).toBe(false);
  });

  it('creates an unbound batch catalogue cleanly via createCatalogue({ mode: "batch" })', async () => {
    const h = await harness();
    const batchCat = await createCatalogue(h.deps, { mode: 'batch' });
    try {
      expect(batchCat.mode).toBe('batch');
      expect(batchCat.tools().map((t) => t.function.name)).toEqual([
        ...BATCH_TOOL_NAMES,
        ...HELP_TOOL_NAMES,
      ]);
    } finally {
      await batchCat.close();
      await h.catalogue.close();
    }
  });
});
