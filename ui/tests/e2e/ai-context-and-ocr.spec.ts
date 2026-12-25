/**
 * Feature 028 (US1, US3, US4; T038 + T043 + T070): Playwright E2E journeys for context-scoped
 * MCP tool catalogues, Manual OCR workflow automation (status, page transforms, cleanup, accuracy
 * rules, single-turn Undo without false no-change warning, FB2 assembly proposal keeping the
 * conversation intact), deferred `font_training` activation (both via `enable_tool_group` and
 * menu auto-activation), line curation, unsupported-character diagnosis, `OcrFontTrainingDialog`
 * auto-start handoff in area mode, and strict privacy invariants.
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Page } from '@playwright/test';

import { ensureAssistantOn, expect, test, type CoreHandle } from './fixtures/core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const OCR_PDF = path.join(ROOT, 'tests', 'fixtures', 'pdf', 'ocr', 'clean-ocr-layer.pdf');

async function waitForPageImageLoaded(page: Page): Promise<void> {
  await expect
    .poll(
      async () =>
        page.getByTestId('ocr-page-image').evaluate((el) => {
          const img = el as unknown as { complete: boolean; naturalWidth: number };
          return img.complete && img.naturalWidth > 0;
        }),
      { timeout: 25_000 },
    )
    .toBe(true);
}

async function openPdfInManualOcr(core: CoreHandle, page: Page, filePath: string): Promise<void> {
  await core.enqueueDialog('dialog.openFile', { paths: [filePath] });
  await page.getByTestId('menu-file').click();
  await page.getByTestId('menu-file-import').hover();
  await page.getByTestId('menu-file-import-importPdfManualOcr').click();
  await expect(page.getByTestId('app-root')).toHaveAttribute('data-editor-mode', 'ocr', {
    timeout: 30_000,
  });
  await waitForPageImageLoaded(page);
}

test.describe('Feature 028 US1/US3/US4 — AI Context Scoping, Manual OCR Workflow & Deferred Font Training', () => {
  test.afterEach(async ({ core }) => {
    if (!core.hasCore) return;
    await core
      .rpc('settings.set', {
        patch: { ai: null, session: { aiPanelVisible: true, treeVisible: true } },
      })
      .catch(() => {});
  });

  test('executes Manual OCR workflow tools, Undo, full Font Training curation + dialog handoff, and FB2 assembly privately', async ({
    core,
    page,
    standin,
  }) => {
    test.skip(!core.hasCore, 'needs mfbe-core');
    test.setTimeout(150_000);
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
    await openPdfInManualOcr(core, page, OCR_PDF);

    // Auto-analyze page 1 so we have a real Text area to operate on.
    await page.getByTestId('ocr-tb-analyze').click();
    await expect(page.getByTestId('ocr-scope-dialog')).toBeVisible();
    await page.getByTestId('ocr-scope-current').check();
    await page.getByTestId('ocr-scope-apply').click();
    await expect
      .poll(async () => page.locator('[data-testid^="ocr-verify-card-"]').count(), {
        timeout: 20_000,
      })
      .toBeGreaterThan(0);

    await ensureAssistantOn(page);

    // Turn 1: inspect OCR status, rotate page 1 CW, apply despeckle cleanup, add project accuracy word.
    await standin.scenarios([
      {
        toolCalls: [
          { id: 'c1', name: 'get_ocr_project_status', arguments: {} },
          {
            id: 'c2',
            name: 'prepare_ocr_pages',
            arguments: { pageNumbers: [1], action: 'rotate_cw' },
          },
          {
            id: 'c3',
            name: 'prepare_ocr_pages',
            arguments: {
              pageNumbers: [1],
              action: 'set_cleanup',
              cleanup: { despeckle: true, normalizeBackground: true },
            },
          },
          {
            id: 'c4',
            name: 'update_ocr_accuracy_rules',
            arguments: {
              action: 'add_words',
              scope: 'project',
              words: ['MaximaTestTerm'],
            },
          },
        ],
      },
      {
        text: 'Rotated page 1, enabled despeckle and background cleanup, and saved the project word.',
      },
    ]);

    let beforeReq = await page.evaluate<string | null>(
      'window.__mfbeTest?.ai?.lastRequest?.()?.id ?? null',
    );
    await page
      .getByTestId('ai-input')
      .fill('Rotate page 1 clockwise, clean up background, and add MaximaTestTerm');
    await page.getByTestId('ai-input').press('Enter');
    await expect
      .poll(() =>
        page.evaluate<string | null>('window.__mfbeTest?.ai?.lastRequest?.()?.id ?? null'),
      )
      .not.toBe(beforeReq);

    // Workflow-only OCR turn commits cleanly (no false "No change was made") and enables Undo.
    const turn1State = await page.evaluate<{ state?: string; changes?: number } | null>(
      'window.__mfbeTest?.ai?.lastRequest?.() ?? null',
    );
    expect(turn1State?.state).toBe('committed');
    expect((turn1State?.changes ?? 0) >= 3).toBe(true);
    await expect(page.getByTestId('ai-undo')).toBeEnabled();

    // Verify offered toolset in Turn 1: Manual OCR core + workflow + Help + enable_tool_group,
    // strictly excluding FB2 body/table/script, Batch, and deferred font_training tools.
    const turn1Requests = await standin.requests();
    const firstTools = (
      (turn1Requests[0]!.body as { tools?: Array<{ function: { name: string } }> }).tools ?? []
    ).map((t) => t.function.name);
    expect(firstTools).toContain('get_ocr_project_status');
    expect(firstTools).toContain('prepare_ocr_pages');
    expect(firstTools).toContain('enable_tool_group');
    expect(firstTools).not.toContain('replace_node');
    expect(firstTools).not.toContain('get_batch_config');
    expect(firstTools).not.toContain('get_ocr_font_training_state');

    // Single Undo step reverts all grouped workflow edits cleanly.
    await page.getByTestId('ai-undo').click();

    // Turn 2 (US4): activate deferred `font_training` group mid-turn, query state, collect lines
    // into a new project font, and list extracted lines.
    await standin.reset();
    await standin.scenarios([
      {
        toolCalls: [
          { id: 'c-en-ft', name: 'enable_tool_group', arguments: { group: 'font_training' } },
        ],
      },
      {
        toolCalls: [
          { id: 'c-ft-state', name: 'get_ocr_font_training_state', arguments: {} },
          {
            id: 'c-ft-collect',
            name: 'edit_ocr_training_dataset',
            arguments: {
              action: 'collect_lines',
              fontName: 'Book Serif 1',
              baseLanguage: 'eng',
              targets: [{ pageNumber: 1 }],
            },
          },
        ],
      },
      { text: 'Collected candidate training lines into Book Serif 1.' },
    ]);

    beforeReq = await page.evaluate<string | null>(
      'window.__mfbeTest?.ai?.lastRequest?.()?.id ?? null',
    );
    await page.getByTestId('ai-input').fill('Collect training lines from page 1 for Book Serif 1');
    await page.getByTestId('ai-input').press('Enter');
    await expect
      .poll(() =>
        page.evaluate<string | null>('window.__mfbeTest?.ai?.lastRequest?.()?.id ?? null'),
      )
      .not.toBe(beforeReq);

    const turn2Requests = await standin.requests();
    expect(turn2Requests.length).toBe(3);
    const round2Tools = (
      (turn2Requests[1]!.body as { tools?: Array<{ function: { name: string } }> }).tools ?? []
    ).map((t) => t.function.name);
    expect(round2Tools).toContain('get_ocr_font_training_state');
    expect(round2Tools).toContain('edit_ocr_training_dataset');
    expect(round2Tools).toContain('propose_ocr_font_training_run');

    // Parse created fontId from collect_lines tool response in Round 3 request payload.
    const round3Msgs = (
      turn2Requests[2]!.body as {
        messages: Array<{ role: string; tool_call_id?: string; content: string }>;
      }
    ).messages;
    const collectToolMsg = round3Msgs.find(
      (m) => m.role === 'tool' && m.tool_call_id === 'c-ft-collect',
    );
    expect(collectToolMsg).toBeTruthy();
    const collectParsed = JSON.parse(collectToolMsg!.content) as {
      ok: boolean;
      fontId: string;
      addedCount: number;
    };
    expect(collectParsed.ok).toBe(true);
    expect(collectParsed.addedCount).toBeGreaterThan(0);
    const fontId = collectParsed.fontId;

    // Turn 3 (US4): list lines -> inspect first lineId -> confirm line -> diagnose unsupported Latin
    // chars under `rus` -> approve `propose_ocr_font_training_run` (area mode) -> verify
    // OcrFontTrainingDialog launches directly into training/review and returns outcome to chat!
    await standin.reset();
    await standin.scenarios([
      {
        toolCalls: [{ id: 'c-ft-list', name: 'list_ocr_training_lines', arguments: { fontId } }],
      },
      { text: 'Listed extracted lines.' },
    ]);
    beforeReq = await page.evaluate<string | null>(
      'window.__mfbeTest?.ai?.lastRequest?.()?.id ?? null',
    );
    await page.getByTestId('ai-input').fill('Show the training lines');
    await page.getByTestId('ai-input').press('Enter');
    await expect
      .poll(() =>
        page.evaluate<string | null>('window.__mfbeTest?.ai?.lastRequest?.()?.id ?? null'),
      )
      .not.toBe(beforeReq);

    const turn3Requests = await standin.requests();
    const listToolMsg = (
      turn3Requests[1]!.body as {
        messages: Array<{ role: string; tool_call_id?: string; content: string }>;
      }
    ).messages.find((m) => m.role === 'tool' && m.tool_call_id === 'c-ft-list');
    const listParsed = JSON.parse(listToolMsg!.content) as {
      baseLanguage: string;
      counts: { total: number };
      lines: Array<{ lineId: string }>;
    };
    expect(listParsed.baseLanguage).toBe('eng');
    expect(listParsed.counts.total).toBeGreaterThan(0);
    const firstLineId = listParsed.lines[0]!.lineId;

    // Confirm the line with Latin text, verify unsupported-char diagnosis against `rus`, then launch
    // `propose_ocr_font_training_run` in `area` mode against trainable `eng`.
    await standin.reset();
    await standin.scenarios([
      {
        toolCalls: [
          {
            id: 'c-ft-upd',
            name: 'edit_ocr_training_dataset',
            arguments: {
              fontId,
              action: 'update_lines',
              updates: [{ lineId: firstLineId, groundTruth: 'Chapter I', status: 'confirmed' }],
            },
          },
          {
            id: 'c-ft-val-rus',
            name: 'edit_ocr_training_dataset',
            arguments: {
              fontId,
              action: 'validate_dataset',
              baseLanguage: 'rus',
              mode: 'area',
            },
          },
        ],
      },
      {
        toolCalls: [
          {
            id: 'c-ft-run',
            name: 'propose_ocr_font_training_run',
            arguments: {
              fontId,
              baseLanguage: 'eng',
              preset: 'quick',
              startFrom: 'base',
              mode: 'area',
            },
          },
        ],
      },
      { text: 'Font training session finished and reported back to chat.' },
    ]);

    beforeReq = await page.evaluate<string | null>(
      'window.__mfbeTest?.ai?.lastRequest?.()?.id ?? null',
    );
    await page
      .getByTestId('ai-input')
      .fill('Confirm the first line, check rus compatibility, and run quick area training in eng');
    await page.getByTestId('ai-input').press('Enter');

    // Approve the CPU-only Font Training proposal card -> existing OcrFontTrainingDialog launches!
    const ftProposal = page.getByTestId('ai-action-proposal');
    await expect(ftProposal).toBeVisible({ timeout: 20_000 });
    await expect(ftProposal).toHaveAttribute('data-proposal-kind', 'ocr_start_font_training');
    await page.getByTestId('ai-action-proposal-approve').click();

    const trainerDlg = page.getByTestId('ocr-font-training-dialog');
    await expect(trainerDlg).toBeVisible({ timeout: 15_000 });
    // Auto-start enters running progress (or completes directly into review); cancel or discard cleanly.
    const progressOrReview = page.locator(
      '[data-testid="ocr-font-training-progress"], [data-testid="ocr-font-training-review"]',
    );
    await expect(progressOrReview.first()).toBeVisible({ timeout: 30_000 });
    if (await page.getByTestId('ocr-training-cancel-run').isVisible()) {
      await page.getByTestId('ocr-training-cancel-run').click();
    } else if (await page.getByTestId('ocr-training-review-discard').isVisible()) {
      await page.getByTestId('ocr-training-review-discard').click();
    }
    await expect(trainerDlg).toHaveCount(0, { timeout: 30_000 });

    await expect
      .poll(() =>
        page.evaluate<string | null>('window.__mfbeTest?.ai?.lastRequest?.()?.id ?? null'),
      )
      .not.toBe(beforeReq);
    await expect(page.getByTestId('ai-panel')).toContainText(
      'Font training session finished and reported back to chat.',
    );

    const turn4Requests = await standin.requests();
    // Verify rus validation flagged Latin unsupported characters and included actionable advice.
    const valRusMsg = (
      turn4Requests[1]!.body as {
        messages: Array<{ role: string; tool_call_id?: string; content: string }>;
      }
    ).messages.find((m) => m.role === 'tool' && m.tool_call_id === 'c-ft-val-rus');
    const valRus = JSON.parse(valRusMsg!.content) as {
      ok: boolean;
      unsupportedChars: string[];
      advice: string[];
    };
    expect(valRus.ok).toBe(false);
    expect(valRus.unsupportedChars.length).toBeGreaterThan(0);
    expect(valRus.advice.length).toBeGreaterThan(0);

    // Turn 5: propose FB2 assembly -> ActionProposalCard -> Approve transitions to FB2 WITHOUT
    // cancelling the active turn or wiping the conversation!
    await standin.reset();
    await standin.scenarios([
      {
        toolCalls: [
          {
            id: 'c-gen',
            name: 'propose_ocr_generate_fb2',
            arguments: { rejoinHyphens: true, mergeParagraphs: true },
          },
        ],
      },
      { text: 'Assembled the FB2 book from your OCR project.' },
    ]);

    beforeReq = await page.evaluate<string | null>(
      'window.__mfbeTest?.ai?.lastRequest?.()?.id ?? null',
    );
    await page.getByTestId('ai-input').fill('Generate the FB2 book now');
    await page.getByTestId('ai-input').press('Enter');

    const proposal = page.getByTestId('ai-action-proposal');
    await expect(proposal).toBeVisible({ timeout: 15_000 });
    await page.getByTestId('ai-action-proposal-approve').click();

    await expect(page.getByTestId('app-root')).toHaveAttribute('data-editor-mode', 'fb2', {
      timeout: 30_000,
    });
    await expect
      .poll(() =>
        page.evaluate<string | null>('window.__mfbeTest?.ai?.lastRequest?.()?.id ?? null'),
      )
      .not.toBe(beforeReq);

    const genReqState = await page.evaluate<{ state?: string } | null>(
      'window.__mfbeTest?.ai?.lastRequest?.() ?? null',
    );
    expect(genReqState?.state).toBe('answered');
    await expect(page.getByTestId('ai-panel')).toContainText('Generate the FB2 book now');
    await expect(page.getByTestId('ai-panel')).toContainText(
      'Assembled the FB2 book from your OCR project.',
    );

    const turn5Requests = await standin.requests();

    // Turn 6: a follow-up request on the newly generated FB2 document retains Turn 5's history
    // and exposes only FB2 tools (no leaked OCR or Batch tools).
    await standin.reset();
    await standin.scenarios([{ text: 'Ready to edit the generated FB2 book.' }]);
    beforeReq = await page.evaluate<string | null>(
      'window.__mfbeTest?.ai?.lastRequest?.()?.id ?? null',
    );
    await page.getByTestId('ai-input').fill('Check the generated FB2 book');
    await page.getByTestId('ai-input').press('Enter');
    await expect
      .poll(() =>
        page.evaluate<string | null>('window.__mfbeTest?.ai?.lastRequest?.()?.id ?? null'),
      )
      .not.toBe(beforeReq);

    const turn6Requests = await standin.requests();
    const turn6Body = turn6Requests[0]!.body as {
      messages: Array<{ role: string; content: string }>;
      tools?: Array<{ function: { name: string } }>;
    };
    const turn6Tools = (turn6Body.tools ?? []).map((t) => t.function.name);
    expect(turn6Tools).toContain('get_outline');
    expect(turn6Tools).not.toContain('get_ocr_project_status');
    expect(turn6Tools).not.toContain('get_batch_config');
    expect(
      turn6Body.messages.some(
        (m) => m.role === 'user' && m.content.includes('Generate the FB2 book now'),
      ),
    ).toBe(true);
    expect(
      turn6Body.messages.some(
        (m) =>
          m.role === 'assistant' &&
          m.content.includes('Assembled the FB2 book from your OCR project.'),
      ),
    ).toBe(true);

    // Privacy invariant across ALL stand-in requests: zero scan images, PDFs, .traineddata bytes, or raw OS paths.
    const allReqs = [
      ...turn1Requests,
      ...turn2Requests,
      ...turn3Requests,
      ...turn4Requests,
      ...turn5Requests,
      ...turn6Requests,
    ];
    for (const req of allReqs) {
      const serialized = JSON.stringify(req.body);
      expect(serialized).not.toContain('data:image/');
      expect(serialized).not.toContain('%PDF-');
      expect(serialized).not.toContain('.traineddata');
      expect(serialized).not.toContain('/root/');
      expect(serialized).not.toContain(ROOT);
    }
  });

  test('auto-activates deferred font_training tools when Font Training opens from the OCR Training menu', async ({
    core,
    page,
    standin,
  }) => {
    test.skip(!core.hasCore, 'needs mfbe-core');
    test.setTimeout(90_000);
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
    await openPdfInManualOcr(core, page, OCR_PDF);
    await ensureAssistantOn(page);

    // Opening Font Training from OCR Training menu auto-activates `font_training` on the live catalogue.
    await page.getByTestId('menu-training').click();
    await page.getByTestId('menu-training-trainFont').click();
    const dlg = page.getByTestId('ocr-font-training-dialog');
    await expect(dlg).toBeVisible({ timeout: 15_000 });
    await page.keyboard.press('Escape');
    await expect(dlg).toHaveCount(0);

    await standin.scenarios([{ text: 'Font training tools are already active.' }]);
    const beforeReq = await page.evaluate<string | null>(
      'window.__mfbeTest?.ai?.lastRequest?.()?.id ?? null',
    );
    await page.getByTestId('ai-input').fill('What font training tools are ready?');
    await page.getByTestId('ai-input').press('Enter');
    await expect
      .poll(() =>
        page.evaluate<string | null>('window.__mfbeTest?.ai?.lastRequest?.()?.id ?? null'),
      )
      .not.toBe(beforeReq);

    const reqs = await standin.requests();
    const offeredTools = (
      (reqs[0]!.body as { tools?: Array<{ function: { name: string } }> }).tools ?? []
    ).map((t) => t.function.name);
    expect(offeredTools).toContain('get_ocr_font_training_state');
    expect(offeredTools).toContain('propose_ocr_font_training_run');
    expect(offeredTools).not.toContain('enable_tool_group');
  });
});
