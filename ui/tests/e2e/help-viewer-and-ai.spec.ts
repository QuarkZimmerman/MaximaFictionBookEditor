/**
 * Feature 028 (US2, T026; FR-007..FR-012, SC-003): Playwright E2E journey for offline Built-in
 * Help (`Help -> Help Contents...` and `F1`) across `en`/`ru`/`uk` including `Disabled` AI mode,
 * plus chunked AI Help lookup (`search_help` -> `read_help_topic`) in <= 2 tool calls.
 */

import {
  ensureAssistantOn,
  expect,
  fixtureBook,
  test,
  waitForBook,
  withUiLang,
} from './fixtures/core';

const BOOK = fixtureBook('modern-utf8.fb2');

test.describe('Feature 028 US2 — Offline Built-in Help & AI Help Lookup', () => {
  test('Help -> Help Contents... and F1 work completely offline across en/ru/uk even when AI is Disabled', async ({
    core,
    page,
  }) => {
    test.skip(!core.hasCore, 'needs mfbe-core');
    const loadedAssets: string[] = [];
    page.on('request', (req) => {
      const url = req.url();
      if (url.includes('/assets/')) loadedAssets.push(url);
    });

    await core.rpc('settings.set', {
      patch: {
        ai: { mode: 'disabled' },
        view: { uiLanguage: 'en' },
      },
    });
    await core.openApp(page);

    // Open via Help -> Help Contents...
    await page.getByTestId('menu-help').click();
    await page.getByTestId('menu-help-open').click();
    const dialog = page.getByTestId('help-dialog');
    await expect(dialog).toBeVisible();
    await expect(page.getByTestId('help-section-what-it-is')).toBeVisible();
    await expect(page.getByTestId('help-section-how-to-use')).toBeVisible();

    // Search for a feature topic, verify filtered list & details, follow a related topic link.
    await page.getByTestId('help-search-input').fill('batch');
    const batchItem = page.getByTestId('help-topic-item-batch-converter-overview');
    await expect(batchItem).toBeVisible();
    await batchItem.click();
    await expect(page.getByTestId('help-topic-title')).toContainText(/Batch Converter/i);

    const relatedBtn = page.getByTestId('help-related-batch-converter-options');
    if ((await relatedBtn.count()) > 0) {
      await relatedBtn.click();
      await expect(page.getByTestId('help-topic-title')).toContainText(/Batch/i);
    }

    // Close dialog via Close button, then re-open via F1 hotkey.
    await page.getByTestId('help-dialog-button-close').click();
    await expect(dialog).toHaveCount(0);
    await page.keyboard.press('F1');
    await expect(dialog).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);

    // Zero ai-assistant chunk loaded while AI is Disabled.
    expect(loadedAssets.some((u) => u.includes('ai-assistant-'))).toBe(false);

    // Switch UI language to Russian and Ukrainian and verify localized Help corpus loads offline.
    for (const [lang, query, expectedRegex] of [
      ['ru', 'пакетн', /Пакетн/i],
      ['uk', 'пакетн', /Пакетн/i],
    ] as const) {
      await page.goto(withUiLang(core.baseURL, lang));
      await expect(page.getByTestId('app-root')).toHaveAttribute('data-startup', 'ready', {
        timeout: 15_000,
      });
      await page.keyboard.press('F1');
      await expect(page.getByTestId('help-dialog')).toBeVisible();
      await page.getByTestId('help-search-input').fill(query);
      await expect(page.getByTestId('help-topic-item-batch-converter-overview')).toBeVisible();
      await page.getByTestId('help-topic-item-batch-converter-overview').click();
      await expect(page.getByTestId('help-topic-title')).toContainText(expectedRegex);
      await page.keyboard.press('Escape');
    }
  });

  test('AI answers how-to questions via search_help and read_help_topic in <= 2 tool calls with <= 4096 B chunks', async ({
    core,
    page,
    standin,
  }) => {
    test.skip(!core.hasCore, 'needs mfbe-core');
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

    await standin.scenarios([
      {
        toolCalls: [
          {
            id: 'c-search',
            name: 'search_help',
            arguments: { query: 'custom font training', context: 'ocr' },
          },
        ],
      },
      {
        toolCalls: [
          {
            id: 'c-read',
            name: 'read_help_topic',
            arguments: { ids: ['ocr-font-training-workflow'] },
          },
        ],
      },
      {
        text: 'Open OCR Training -> Train Custom Font... to train a book font on confirmed lines.',
      },
    ]);

    const beforeReq = await page.evaluate<string | null>(
      'window.__mfbeTest?.ai?.lastRequest?.()?.id ?? null',
    );
    await page.getByTestId('ai-input').fill('How do I train a custom OCR font?');
    await page.getByTestId('ai-input').press('Enter');
    await expect
      .poll(() =>
        page.evaluate<string | null>('window.__mfbeTest?.ai?.lastRequest?.()?.id ?? null'),
      )
      .not.toBe(beforeReq);

    await expect(page.getByTestId('ai-panel')).toContainText('Train Custom Font');
    const requests = await standin.requests();
    expect(requests.length).toBe(3);

    // Inspect tool payloads returned to the stand-in: bounded chunk size and zero full-manual dump.
    const lastBody = requests.at(-1)!.body as {
      messages: Array<{ role: string; content: string }>;
    };
    const toolMsgs = lastBody.messages.filter((m) => m.role === 'tool');
    expect(toolMsgs).toHaveLength(2);
    const searchPayload = JSON.parse(toolMsgs[0]!.content) as {
      matches: Array<{ id: string }>;
    };
    expect(searchPayload.matches.some((m) => m.id === 'ocr-font-training-workflow')).toBe(true);
    const readPayload = JSON.parse(toolMsgs[1]!.content) as {
      topics: Array<{ id: string; whatItIs: string[]; howToUse: string[] }>;
    };
    expect(readPayload.topics).toHaveLength(1);
    expect(Buffer.byteLength(JSON.stringify(readPayload.topics[0]!), 'utf8')).toBeLessThanOrEqual(
      4096,
    );
  });
});
