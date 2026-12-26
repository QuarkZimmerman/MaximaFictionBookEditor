/**
 * Feature 029 (T021; US2 / SC-001): Reliable editable comboboxes in Settings -> View and
 * Settings -> AI (GitHub Issue #24).
 */

import { expect, startStandin, test, waitForStartupDocument } from './fixtures/core';

test.describe('Settings editable comboboxes (Feature 029 US2)', () => {
  test('Body font and XML source font comboboxes open full lists after selecting Segoe UI / Consolas, filter live, and clear to default', async ({
    page,
    core,
  }) => {
    test.skip(!core.hasCore, 'needs mfbe-core');
    // Inject a mock local font API before navigating so we also verify deduplicated installed fonts.
    await page.addInitScript(() => {
      (
        globalThis as unknown as { queryLocalFonts?: () => Promise<Array<{ family: string }>> }
      ).queryLocalFonts = async () => [
        { family: 'Georgia' }, // duplicate of built-in recommendation
        { family: 'Fira Sans' },
        { family: 'Fira Sans' }, // multi-weight duplicate
        { family: 'Ubuntu Mono' },
      ];
    });

    await core.openApp(page);
    await waitForStartupDocument(page);

    // Open Settings -> View.
    await page.getByTestId('menu-tools').click();
    await page.getByTestId('menu-tools-settings').click();
    await expect(page.getByTestId('settings-page-view')).toBeVisible({ timeout: 10_000 });

    // 1. Select "Segoe UI" in Body font combobox and Apply.
    await page.getByTestId('settings-view-body-font-toggle').click();
    const bodyList = page.getByTestId('settings-view-body-font-listbox');
    await expect(bodyList).toBeVisible();
    await expect(bodyList.locator('[role="option"][data-option-value="Segoe UI"]')).toBeVisible();
    await expect(bodyList.locator('[role="option"][data-option-value="Fira Sans"]')).toBeVisible();
    await bodyList.locator('[role="option"][data-option-value="Segoe UI"]').click();
    await expect(page.getByTestId('settings-view-body-font')).toHaveValue('Segoe UI');

    // Select "Consolas" in XML source font combobox.
    await page.getByTestId('settings-view-source-font-toggle').click();
    const srcList = page.getByTestId('settings-view-source-font-listbox');
    await expect(srcList).toBeVisible();
    await srcList.locator('[role="option"][data-option-value="Consolas"]').click();
    await expect(page.getByTestId('settings-view-source-font')).toHaveValue('Consolas');

    // Save settings and close Settings dialog.
    await page.getByTestId('dialog-settings-button-ok').click();
    await expect(page.getByTestId('dialog-settings')).toHaveCount(0);

    // 2. Reopen Settings -> View: clicking toggle WITHOUT clearing "Segoe UI" MUST show 100% of options!
    await page.getByTestId('menu-tools').click();
    await page.getByTestId('menu-tools-settings').click();
    await expect(page.getByTestId('settings-page-view')).toBeVisible();
    await expect(page.getByTestId('settings-view-body-font')).toHaveValue('Segoe UI');

    await page.getByTestId('settings-view-body-font-toggle').click();
    const reopenedCount = await bodyList.locator('[role="option"]').count();
    expect(reopenedCount).toBeGreaterThanOrEqual(8);
    // Built-in "Georgia" appears once (deduplicated against installed "Georgia").
    await expect(bodyList.locator('[role="option"][data-option-value="Georgia"]')).toHaveCount(1);
    await expect(bodyList.locator('[role="option"][data-option-value="Fira Sans"]')).toHaveCount(1);

    // 3. Live case-insensitive filter while open -> pick Georgia via Enter.
    const bodyInput = page.getByTestId('settings-view-body-font');
    await bodyInput.fill('geor');
    await expect(bodyList.locator('[role="option"]')).toHaveCount(1);
    await bodyInput.press('Enter');
    await expect(bodyInput).toHaveValue('Georgia');
    await expect(bodyList).toBeHidden();

    // 4. Clear back to default font.
    await page.getByTestId('settings-view-body-font-clear').click();
    await expect(bodyInput).toHaveValue('');

    // 5. XML source font combobox also opens full unfiltered list while "Consolas" is selected.
    await page.getByTestId('settings-view-source-font-toggle').click();
    expect(await srcList.locator('[role="option"]').count()).toBeGreaterThanOrEqual(6);
    await page.getByTestId('settings-view-source-font-clear').click();
    await expect(page.getByTestId('settings-view-source-font')).toHaveValue('');

    await page.getByTestId('dialog-settings-button-cancel').click();
  });

  test('Settings -> AI Model combobox opens full fetched list even after selecting a model', async ({
    page,
    core,
  }) => {
    test.skip(!core.hasCore, 'needs mfbe-core');
    const standin = await startStandin();
    try {
      await core.openApp(page);
      await waitForStartupDocument(page);

      await page.getByTestId('menu-tools').click();
      await page.getByTestId('menu-tools-settings').click();
      await page.getByTestId('settings-tab-ai').click();
      await page.getByTestId('settings-ai-mode-custom').check();
      await page.getByTestId('settings-ai-address').fill(standin.url);
      await page.getByTestId('settings-ai-key').fill('');
      await page.getByTestId('settings-ai-fetch-models').click();
      await expect(page.getByTestId('settings-ai-models-note')).toContainText(/model/i, {
        timeout: 15_000,
      });

      const modelToggle = page.getByTestId('settings-ai-model-toggle');
      const modelList = page.getByTestId('settings-ai-model-listbox');
      await modelToggle.click();
      const firstCount = await modelList.locator('[role="option"]').count();
      expect(firstCount).toBeGreaterThanOrEqual(2);
      const firstOption = modelList.locator('[role="option"]').first();
      const chosenId = await firstOption.getAttribute('data-option-value');
      expect(chosenId).toBeTruthy();
      await firstOption.click();
      await expect(page.getByTestId('settings-ai-model')).toHaveValue(chosenId!);

      // Reopening dropdown with a model already filled still shows ALL fetched models!
      await modelToggle.click();
      await expect(modelList.locator('[role="option"]')).toHaveCount(firstCount);
      await page.getByTestId('dialog-settings-button-cancel').click();
    } finally {
      await standin.stop();
    }
  });
});
