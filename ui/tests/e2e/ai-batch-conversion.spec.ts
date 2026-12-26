/**
 * Feature 028 (US1, US5; T048 + T070; FR-004, FR-026..FR-031, Clarify Q2): Playwright E2E journey
 * for AI-assisted Batch Conversion via the AI panel's `Workspace | Batch Conversion` context
 * switcher.
 *
 * Verifies:
 * - Separate in-memory chat threads across `Workspace` and `Batch Conversion`
 * - Strict 7-tool Batch catalogue (`5` Batch + `2` Help) with zero FB2/OCR/Script tools
 * - Native folder selection (`dialog.pickFolder`) exposing ONLY leaf folder labels (zero raw OS
 *   paths in any AI stand-in request)
 * - Staged AI settings persist into the modal *Tools -> Batch Converter...* dialog
 * - In-chat `ActionProposalCard` launching the strictly modal `BatchConverterDialog` (`aria-modal`)
 * - Real batch conversion of valid + intentionally broken FB2 books + diagnosing failures via
 *   privacy-scrubbed `get_batch_report({ filter: 'failed' })`
 */

import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { resetBatchSettings } from './fixtures/batchHelpers';
import { ensureAssistantOn, expect, fixtureBook, test, waitForBook } from './fixtures/core';

const BOOK = fixtureBook('modern-utf8.fb2');

test.describe('Feature 028 US5 — AI-Assisted Batch Conversion (Strictly Modal)', () => {
  test('switches to Batch context, persists settings to modal dialog, runs conversion with intentional failure, diagnoses via get_batch_report privately, and preserves Workspace thread', async ({
    core,
    page,
    standin,
  }) => {
    test.skip(!core.hasCore, 'needs mfbe-core');
    test.setTimeout(90_000);
    resetBatchSettings(core.dataDir);

    const workDir = path.join(tmpdir(), `mfbe-e2e-ai-batch-${Date.now()}`);
    const srcDir = path.join(workDir, 'SourceBooks');
    const dstDir = path.join(workDir, 'ExportedTxt');
    mkdirSync(srcDir, { recursive: true });
    mkdirSync(dstDir, { recursive: true });
    copyFileSync(BOOK, path.join(srcDir, 'sample.fb2'));
    // Intentional malformed FB2 to verify non-interactive error reporting & AI failure diagnosis.
    writeFileSync(path.join(srcDir, 'broken.fb2'), '<<<definitely not valid XML', 'utf8');

    try {
      await standin.reset();
      await core.rpc('settings.set', {
        patch: {
          ai: {
            mode: 'custom',
            custom: { address: `${standin.url}/v1`, key: '', model: 'standin-chat' },
          },
          session: { aiPanelVisible: true },
          view: { uiLanguage: 'en' },
        },
      });
      await core.openApp(page);
      await core.enqueueDialog('dialog.openFile', { paths: [BOOK] });
      await page.getByTestId('menu-file').click();
      await page.getByTestId('menu-file-open').click();
      await waitForBook(page, BOOK);
      await ensureAssistantOn(page);

      // 1. Send one Workspace turn so we can prove thread preservation on switch-back.
      await standin.scenarios([{ text: 'Workspace greeting preserved.' }]);
      let beforeReq = await page.evaluate<string | null>(
        'window.__mfbeTest?.ai?.lastRequest?.()?.id ?? null',
      );
      await page.getByTestId('ai-input').fill('Hello from Workspace');
      await page.getByTestId('ai-input').press('Enter');
      await expect
        .poll(() =>
          page.evaluate<string | null>('window.__mfbeTest?.ai?.lastRequest?.()?.id ?? null'),
        )
        .not.toBe(beforeReq);
      await expect(page.getByTestId('ai-panel')).toContainText('Workspace greeting preserved.');

      // 2. Switch AI panel to Batch Conversion context -> clean separate conversation.
      await page.getByTestId('ai-context-batch').click();
      await expect(page.getByTestId('ai-context-batch')).toHaveAttribute('aria-pressed', 'true');
      await expect(page.getByTestId('ai-panel')).not.toContainText('Workspace greeting preserved.');

      // 3. Configure via AI first so we can verify persistence in modal Tools -> Batch Converter...
      await core.enqueueDialog('dialog.pickFolder', { path: srcDir });
      await core.enqueueDialog('dialog.pickFolder', { path: dstDir });

      await standin.reset();
      await standin.scenarios([
        {
          toolCalls: [
            { id: 'b1', name: 'request_batch_folder_selection', arguments: { target: 'source' } },
            {
              id: 'b2',
              name: 'request_batch_folder_selection',
              arguments: { target: 'destination' },
            },
            {
              id: 'b3',
              name: 'update_batch_config',
              arguments: {
                direction: 'fb2ToExport',
                exportFormat: 'txt',
                inPlace: false,
                overwrite: true,
                fixBroken: false,
                namingMode: 'custom',
                namingPattern: '%t%',
              },
            },
          ],
        },
        { text: 'Configured Batch Converter for FB2 to TXT export with custom title naming.' },
      ]);

      beforeReq = await page.evaluate<string | null>(
        'window.__mfbeTest?.ai?.lastRequest?.()?.id ?? null',
      );
      await page
        .getByTestId('ai-input')
        .fill('Pick my source and output folders and configure FB2 to TXT named by title');
      await page.getByTestId('ai-input').press('Enter');
      await expect
        .poll(() =>
          page.evaluate<string | null>('window.__mfbeTest?.ai?.lastRequest?.()?.id ?? null'),
        )
        .not.toBe(beforeReq);
      const configTurn = await page.evaluate<{ claimedChange?: boolean } | null>(
        'window.__mfbeTest?.ai?.lastRequest?.() ?? null',
      );
      expect(configTurn?.claimedChange).toBeFalsy();

      // Verify Tools -> Batch Converter... opens as a strict modal reflecting the AI-staged settings.
      await page.getByTestId('menu-tools').click();
      await page.getByTestId('menu-tools-batchConverter').click();
      const previewDialog = page.getByTestId('dialog-batch-converter');
      await expect(previewDialog).toBeVisible({ timeout: 10_000 });
      await expect(previewDialog).toHaveAttribute('aria-modal', 'true');
      await expect(page.getByTestId('batch-export-format')).toHaveValue('txt');
      await expect(page.getByTestId('batch-naming-mode')).toHaveValue('custom');
      await expect(page.getByTestId('batch-naming-pattern')).toHaveValue('%t%');
      await page.getByTestId('dialog-batch-converter-button-close').click();
      await expect(previewDialog).toHaveCount(0);

      // 4. Propose & run modal Batch Converter, then diagnose broken.fb2 via get_batch_report(failed).
      const setupReqs = await standin.requests();
      await standin.reset();
      await standin.scenarios([
        {
          toolCalls: [{ id: 'b4', name: 'propose_batch_run', arguments: {} }],
        },
        {
          toolCalls: [{ id: 'b5', name: 'get_batch_report', arguments: { filter: 'failed' } }],
        },
        { text: 'Converted sample.fb2 to TXT and found malformed XML in broken.fb2.' },
      ]);

      beforeReq = await page.evaluate<string | null>(
        'window.__mfbeTest?.ai?.lastRequest?.()?.id ?? null',
      );
      await page.getByTestId('ai-input').fill('Run the batch conversion and diagnose any failures');
      await page.getByTestId('ai-input').press('Enter');

      // Wait for inline ActionProposalCard and approve.
      const proposal = page.getByTestId('ai-action-proposal');
      await expect(proposal).toBeVisible({ timeout: 20_000 });
      await page.getByTestId('ai-action-proposal-approve').click();

      // Strictly modal Batch Converter opens, runs non-interactively (0 pop-ups), and finishes.
      // (Deterministic Escape/close blocking while running is verified in aiAutoStartModal.test.tsx.)
      const batchDialog = page.getByTestId('dialog-batch-converter');
      await expect(batchDialog).toBeVisible({ timeout: 15_000 });
      await expect(batchDialog).toHaveAttribute('aria-modal', 'true');
      await expect(page.getByTestId('batch-report-summary')).toBeVisible({ timeout: 30_000 });
      await page.getByTestId('dialog-batch-converter-button-close').click();
      await expect(batchDialog).toHaveCount(0);

      await expect
        .poll(() =>
          page.evaluate<string | null>('window.__mfbeTest?.ai?.lastRequest?.()?.id ?? null'),
        )
        .not.toBe(beforeReq);
      await expect(page.getByTestId('ai-panel')).toContainText(
        'Converted sample.fb2 to TXT and found malformed XML in broken.fb2.',
      );

      // Verify converted TXT output exists on disk.
      expect(existsSync(dstDir)).toBe(true);
      const outputs = readdirSync(dstDir).filter((f) => f.endsWith('.txt'));
      expect(outputs.length).toBe(1);

      // Inspect the `get_batch_report({ filter: 'failed' })` result sent to AI: confirms broken.fb2
      // failed with grouped error and relative displayPath, ZERO raw OS paths anywhere!
      const runReqs = await standin.requests();
      expect(runReqs.length).toBeGreaterThanOrEqual(3);
      const reportToolMsg = (
        runReqs[2]!.body as {
          messages: Array<{ role: string; tool_call_id?: string; content: string }>;
        }
      ).messages.find((m) => m.role === 'tool' && m.tool_call_id === 'b5');
      expect(reportToolMsg).toBeTruthy();
      const reportJson = JSON.parse(reportToolMsg!.content) as {
        totals: { total: number; converted: number; failed: number };
        groupedFailures: Array<{ reason: string; count: number }>;
        items: Array<{ displayPath: string; status: string }>;
      };
      expect(reportJson.totals.total).toBe(2);
      expect(reportJson.totals.converted).toBe(1);
      expect(reportJson.totals.failed).toBe(1);
      expect(reportJson.groupedFailures.length).toBeGreaterThanOrEqual(1);
      expect(reportJson.items).toContainEqual(
        expect.objectContaining({ displayPath: 'broken.fb2', status: 'failed' }),
      );

      // Verify strictly 7 Batch+Help tools advertised and ZERO raw OS paths leaked across all requests.
      const batchToolNames = (
        (setupReqs[0]!.body as { tools?: Array<{ function: { name: string } }> }).tools ?? []
      ).map((t) => t.function.name);
      expect(batchToolNames).toEqual([
        'get_batch_config',
        'update_batch_config',
        'request_batch_folder_selection',
        'propose_batch_run',
        'get_batch_report',
        'search_help',
        'read_help_topic',
      ]);
      for (const req of [...setupReqs, ...runReqs]) {
        const serialized = JSON.stringify(req.body);
        expect(serialized).not.toContain(workDir);
        expect(serialized).not.toContain(srcDir);
        expect(serialized).not.toContain(dstDir);
        expect(serialized).not.toContain('/tmp/');
      }

      // 5. Switch back to Workspace -> original Workspace thread preserved!
      await page.getByTestId('ai-context-workspace').click();
      await expect(page.getByTestId('ai-panel')).toContainText('Workspace greeting preserved.');
      await expect(page.getByTestId('ai-panel')).not.toContainText(
        'Converted sample.fb2 to TXT and found malformed XML in broken.fb2.',
      );
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });
});
