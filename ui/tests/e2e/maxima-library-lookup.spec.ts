/**
 * End-to-end Playwright journeys for Feature 021 — Maxima Library Lookup Service v2 integration
 * (`US1`–`US5`: T017, T023, T028, T035, T040).
 *
 * Runs against real `mfbe-core` (`MFBE_CORE_BIN`) and the deterministic loopback mock Lookup
 * Service v2 server (`helpers/mockMaximaLookupServer.ts`). Zero external network calls are made.
 */

import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { Page } from '@playwright/test';

import {
  expect,
  startCoreWith,
  test,
  waitForBook,
  waitForStartupDocument,
  type CoreHandle,
} from './fixtures/core';
import { MockMaximaLookupServer } from './helpers/mockMaximaLookupServer';

const VALID_TOKEN = 'e2e-secret-lookup-token-9876543210';

async function openMenu(page: Page, menuId: string, itemId: string): Promise<void> {
  await page.getByTestId(`menu-${menuId}`).click();
  await page.getByTestId(`menu-${menuId}-${itemId}`).click();
}

async function openMaximaSettings(page: Page): Promise<void> {
  await openMenu(page, 'tools', 'settings');
  await expect(page.getByTestId('dialog-settings')).toBeVisible();
  await page.getByTestId('settings-tab-maximaLibrary').click();
  await expect(page.getByTestId('settings-page-maximaLibrary')).toBeVisible();
}

async function enableMaximaIntegration(page: Page, domain: string, token: string): Promise<void> {
  await openMaximaSettings(page);
  const enableCheckbox = page.getByTestId('settings-maxima-enable');
  if (!(await enableCheckbox.isChecked())) {
    await enableCheckbox.check();
  }
  await page.getByTestId('settings-maxima-domain').fill(domain);
  await page.getByTestId('settings-maxima-token').fill(token);
  await page.getByTestId('settings-maxima-test').click();
  await expect(page.getByTestId('settings-maxima-status')).toHaveAttribute(
    'data-status',
    'verified',
  );
  await expect(page.getByTestId('dialog-settings-button-ok')).toBeEnabled();
  await page.getByTestId('dialog-settings-button-ok').click();
  await expect(page.getByTestId('dialog-settings')).toHaveCount(0);
}

async function showDescription(page: Page): Promise<void> {
  await page.getByTestId('view-description').click();
  await expect(page.getByTestId('description-view')).toBeVisible();
}

async function showSource(page: Page): Promise<void> {
  await page.getByTestId('view-source').click();
  await expect(page.getByTestId('source-view')).toBeVisible();
  await expect(page.getByTestId('source-view')).toHaveAttribute('data-status', 'ready');
}

async function openBookViaDialog(
  core: CoreHandle,
  page: Page,
  file: string,
  discardIfDirty = false,
): Promise<void> {
  await core.enqueueDialog('dialog.openFile', { paths: [file] });
  await openMenu(page, 'file', 'open');
  if (discardIfDirty) {
    const noBtn = page.getByRole('dialog').getByRole('button', { name: 'No' });
    await noBtn.waitFor({ state: 'visible', timeout: 3000 }).catch(() => {});
    if (await noBtn.isVisible()) {
      await noBtn.click();
    }
  }
  await waitForBook(page, file);
}

async function saveAsViaDialog(core: CoreHandle, page: Page, file: string): Promise<string> {
  await core.enqueueDialog('dialog.saveFile', { path: file, encoding: 'utf-8' });
  await openMenu(page, 'file', 'saveAs');
  const prompt = page.getByTestId('dialog-validation-failed');
  await expect
    .poll(
      async () =>
        (await prompt.count()) > 0 ||
        /saved|found/i.test(await page.getByTestId('status-message').innerText()),
    )
    .toBe(true);
  if ((await prompt.count()) > 0) {
    await page.getByTestId('dialog-validation-failed-button-yes').click();
  }
  await expect(page.getByTestId('status-message')).toContainText(/saved|found/i);
  return readFileSync(file, 'utf8');
}

function writeMinimalBook(dir: string, filename: string, extraCustomInfoXml = ''): string {
  const file = path.join(dir, filename);
  writeFileSync(
    file,
    `<?xml version="1.0" encoding="utf-8"?>
<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0" xmlns:l="http://www.w3.org/1999/xlink">
<description>
<title-info>
<genre>sf</genre>
<author><first-name>Ann</first-name><last-name>Writer</last-name></author>
<book-title>Lookup Test Book</book-title>
<lang>ru</lang>
</title-info>
<document-info>
<author><first-name>Doc</first-name><last-name>Maker</last-name></author>
<date value="2026-11-26">2026</date>
<id>lookup-test-0001</id>
<version>1.0</version>
</document-info>
${extraCustomInfoXml}
</description>
<body>
<section><p>Body text for lookup test.</p></section>
</body>
</FictionBook>
`,
    'utf8',
  );
  return file;
}

function assertNoPlaintextTokenInDir(dir: string, secret: string): void {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      assertNoPlaintextTokenInDir(full, secret);
    } else if (entry.isFile()) {
      const content = readFileSync(full);
      expect(content.includes(Buffer.from(secret, 'utf8'))).toBe(false);
    }
  }
}

test.describe('Maxima Library Lookup Service v2 integration (feature 021)', () => {
  test.describe.configure({ mode: 'serial' });

  test.afterAll(async ({ core }) => {
    if (!core.hasCore) return;
    await core
      .rpc('maximaLookup.saveConfig', {
        enabled: false,
        domain: 'https://www.maxima-library.com',
        clearToken: true,
      })
      .catch(() => {});
    await core
      .rpc('settings.set', { patch: { view: { theme: 'system', uiLanguage: 'en' } } })
      .catch(() => {});
  });

  test('@platform US1: Settings defaults, Apply/OK test gate, errors, tab-leave revert, Cancel mid-test, encrypted persistence across restart, zero plaintext leaks (T017)', async ({
    page,
    core,
    browser,
  }) => {
    test.skip(!core.hasCore, 'requires real mfbe-core binary');
    const mock = new MockMaximaLookupServer();
    mock.setValidToken(VALID_TOKEN);
    const baseUrl = await mock.start();

    try {
      await page.goto(core.baseURL);
      await waitForStartupDocument(page);

      // Zero outbound traffic when disabled and zero Description lookup badges.
      await showDescription(page);
      expect(mock.requests).toHaveLength(0);
      await expect(page.getByTestId('description-author-0-lookup-confirmed')).toHaveCount(0);

      // Open Settings -> Maxima Library integration: verify defaults and disabled controls.
      await openMaximaSettings(page);
      await expect(page.getByTestId('settings-maxima-enable')).not.toBeChecked();
      await expect(page.getByTestId('settings-maxima-domain')).toHaveValue(
        'https://www.maxima-library.com',
      );
      await expect(page.getByTestId('settings-maxima-domain')).toBeDisabled();
      await expect(page.getByTestId('settings-maxima-token')).toBeDisabled();
      await expect(page.getByTestId('settings-maxima-test')).toBeDisabled();
      await expect(page.getByTestId('dialog-settings-button-apply')).toBeDisabled();
      await expect(page.getByTestId('dialog-settings-button-ok')).toBeEnabled();

      // Enable -> Apply/OK disabled until Test integration passes.
      await page.getByTestId('settings-maxima-enable').check();
      await expect(page.getByTestId('dialog-settings-button-apply')).toBeDisabled();
      await expect(page.getByTestId('dialog-settings-button-ok')).toBeDisabled();

      // External token link uses configured domain and records URL in test.openedUrls().
      await page.getByTestId('settings-maxima-domain').fill(baseUrl);
      const beforeLinks = (await core.rpc<string[]>('test.openedUrls')).length;
      await page.getByTestId('settings-maxima-token-link').click();
      await expect
        .poll(async () => (await core.rpc<string[]>('test.openedUrls')).slice(beforeLinks))
        .toContain(`${baseUrl}/index.php?option=com_maxlib&view=maxlibuserconfig&tab=token`);

      // Invalid token error -> distinct error feedback, Apply/OK remain disabled.
      await page.getByTestId('settings-maxima-token').fill('wrong-token');
      await page.getByTestId('settings-maxima-test').click();
      await expect(page.getByTestId('settings-maxima-status')).toHaveAttribute(
        'data-status',
        'failed',
      );
      await expect(page.getByTestId('dialog-settings-button-apply')).toBeDisabled();
      await expect(page.getByTestId('dialog-settings-button-ok')).toBeDisabled();

      // Tab-leave revert while unverified restores saved disabled state: OK re-enables, Apply stays disabled (no unsaved changes).
      await page.getByTestId('settings-tab-view').click();
      await expect(page.getByTestId('dialog-settings-button-apply')).toBeDisabled();
      await expect(page.getByTestId('dialog-settings-button-ok')).toBeEnabled();
      await page.getByTestId('settings-tab-maximaLibrary').click();
      await expect(page.getByTestId('settings-maxima-enable')).not.toBeChecked();

      // Cancel mid-test aborts in-flight verify cleanly without hanging.
      mock.setDelayMs(4000);
      await page.getByTestId('settings-maxima-enable').check();
      await page.getByTestId('settings-maxima-domain').fill(baseUrl);
      await page.getByTestId('settings-maxima-token').fill(VALID_TOKEN);
      await page.getByTestId('settings-maxima-test').click();
      await expect(page.getByTestId('settings-maxima-status')).toHaveAttribute(
        'data-status',
        'testing',
      );
      await page.getByTestId('dialog-settings-button-cancel').click();
      await expect(page.getByTestId('dialog-settings')).toHaveCount(0);
      mock.setDelayMs(0);

      // Valid test -> Apply & OK unlock -> Save & verify encrypted persistence on disk.
      await enableMaximaIntegration(page, baseUrl, VALID_TOKEN);

      const settingsFile = path.join(core.dataDir!, 'settings.json');
      const tokenFile = path.join(core.dataDir!, 'maxima-lookup-token.json');
      const keyFile = path.join(core.dataDir!, 'maxima-lookup.key');
      expect(existsSync(settingsFile)).toBe(true);
      expect(existsSync(tokenFile)).toBe(true);
      expect(existsSync(keyFile)).toBe(true);

      const tokenJson = JSON.parse(readFileSync(tokenFile, 'utf8')) as Record<string, unknown>;
      expect(tokenJson.scheme).toBe('aes256gcm-keyfile');
      // Zero plaintext secret anywhere in dataDir (settings.json, token JSON, logs).
      assertNoPlaintextTokenInDir(core.dataDir!, VALID_TOKEN);

      // Verify encrypted token persists across a real core restart AND portable directory copy.
      const portableCopy = mkdtempSync(path.join(tmpdir(), 'mfbe-ml-portable-'));
      cpSync(core.dataDir!, portableCopy, { recursive: true });
      const secondCore = await startCoreWith(process.env.MFBE_CORE_BIN!, portableCopy, []);
      const secondPage = await browser.newPage();
      try {
        await secondPage.goto(secondCore.url);
        await waitForStartupDocument(secondPage);
        await openMaximaSettings(secondPage);
        await expect(secondPage.getByTestId('settings-maxima-enable')).toBeChecked();
        await expect(secondPage.getByTestId('settings-maxima-domain')).toHaveValue(baseUrl);
        await expect(secondPage.getByTestId('settings-maxima-status')).toHaveAttribute(
          'data-status',
          'verified',
        );
        // Reveal toggle fetches decrypted stored token on demand.
        await secondPage.getByTestId('settings-maxima-reveal').click();
        await expect(secondPage.getByTestId('settings-maxima-token')).toHaveAttribute(
          'type',
          'text',
        );
        await expect(secondPage.getByTestId('settings-maxima-token')).toHaveValue(VALID_TOKEN);
        await secondPage.getByTestId('dialog-settings-button-cancel').click();
      } finally {
        await secondPage.close();
        await secondCore.stop();
        rmSync(portableCopy, { recursive: true, force: true });
      }
    } finally {
      await mock.stop();
    }
  });

  test('US2: Live Person autocomplete, paging, external links, blur exists, edit/role withdrawal, and Document/Source title info silence (T023)', async ({
    page,
    core,
  }) => {
    test.skip(!core.hasCore, 'requires real mfbe-core binary');
    const mock = new MockMaximaLookupServer();
    mock.setValidToken(VALID_TOKEN);
    const baseUrl = await mock.start();

    try {
      await page.goto(core.baseURL);
      await waitForStartupDocument(page);
      await enableMaximaIntegration(page, baseUrl, VALID_TOKEN);
      await showDescription(page);
      mock.resetRequests();

      // 1. Author: first-name-only search (1000 ms debounce), suggestion external URL, pick clears empty middle name.
      await page.getByTestId('description-author-0-middle').fill('TemporaryMiddle');
      await page.getByTestId('description-author-0-last').fill('');
      await page.getByTestId('description-author-0-first').fill('Лев');
      await expect(page.getByTestId('description-author-0-lookup-dropdown')).toBeVisible({
        timeout: 4000,
      });

      const beforeUrls = (await core.rpc<string[]>('test.openedUrls')).length;
      await page.getByTestId('description-author-0-lookup-item-link-101').click();
      await expect
        .poll(async () => (await core.rpc<string[]>('test.openedUrls')).slice(beforeUrls))
        .toContain(
          `${baseUrl}/index.php?option=com_maxlib&view=maxlibbookslist&layout=author&id=101`,
        );

      // Pick Толстой Лев (#103, empty middleName) and verify TemporaryMiddle is explicitly cleared!
      await page.getByTestId('description-author-0-lookup-item-103').click();
      await expect(page.getByTestId('description-author-0-last')).toHaveValue('Толстой');
      await expect(page.getByTestId('description-author-0-first')).toHaveValue('Лев');
      await expect(page.getByTestId('description-author-0-middle')).toHaveValue('');
      await expect(page.getByTestId('description-author-0-lookup-confirmed')).toContainText('#103');

      // 2. Pagination check (35 paged authors "Пагинаторов Имя01..35", IDs 201..235).
      await page.getByTestId('description-author-add').click();
      await page.getByTestId('description-author-1-last').fill('Пагинаторов');
      await expect(page.getByTestId('description-author-1-lookup-dropdown')).toBeVisible({
        timeout: 4000,
      });
      await expect(page.getByTestId('description-author-1-lookup-next')).toBeEnabled();
      await page.getByTestId('description-author-1-lookup-next').click();
      await expect(page.getByTestId('description-author-1-lookup-page')).toContainText('2');
      await page.getByTestId('description-author-1-lookup-item-235').click();
      await expect(page.getByTestId('description-author-1-lookup-confirmed')).toContainText('#235');

      // 3. Translator blur exact-match confirmation + edit withdrawal.
      await page.getByTestId('description-translator-add').click();
      await page.getByTestId('description-translator-0-last').fill('Первомайский');
      await page.getByTestId('description-translator-0-first').fill('Аркадий');
      await page.getByTestId('description-translator-0-middle').fill('Петрович');
      await page.getByTestId('description-book-title').click();
      await expect(page.getByTestId('description-translator-0-lookup-confirmed')).toContainText(
        '#107',
      );
      await page.getByTestId('description-translator-0-first').fill('Аркадий2');
      await expect(page.getByTestId('description-translator-0-lookup-confirmed')).toHaveCount(0);

      // 4. Other persons (RoleList): pick illustrator (#108), then change role -> withdraws mlillustratorid.
      await page.getByTestId('description-role-add').click();
      await page.getByTestId('description-role-0-last').fill('Билиб');
      await expect(page.getByTestId('description-role-0-lookup-dropdown')).toBeVisible({
        timeout: 4000,
      });
      await page.getByTestId('description-role-0-lookup-item-108').click();
      await expect(page.getByTestId('description-role-0-lookup-confirmed')).toContainText('#108');
      await page.getByTestId('description-role-0-role').selectOption('editor');
      await expect(page.getByTestId('description-role-0-lookup-confirmed')).toHaveCount(0);

      // 5. Document info and Source title info MUST send zero lookup requests.
      await page.getByTestId('description-src-title-info-add').click();
      await page.getByTestId('description-sti-author-add').click();
      mock.resetRequests();
      await page.getByTestId('description-doc-author-0-last').fill('Толстой');
      await page.getByTestId('description-sti-author-0-last').fill('Толстой');
      await page.getByTestId('description-book-title').click();
      await page.waitForTimeout(1300);
      expect(mock.requests).toHaveLength(0);
    } finally {
      await mock.stop();
    }
  });

  test('US3: 3-tab Author Series + nested sub-series, Publisher multi-match advisory never blocking Save, 2-tab Publisher Series, and zero calls for Genres/Languages/open (T028)', async ({
    page,
    core,
  }) => {
    test.skip(!core.hasCore, 'requires real mfbe-core binary');
    const mock = new MockMaximaLookupServer();
    mock.setValidToken(VALID_TOKEN);
    const baseUrl = await mock.start();
    const tmp = mkdtempSync(path.join(tmpdir(), 'mfbe-ml-us3-'));

    try {
      await page.goto(core.baseURL);
      await waitForStartupDocument(page);
      await enableMaximaIntegration(page, baseUrl, VALID_TOKEN);

      // Opening a book with integration enabled sends ZERO automatic lookup requests.
      const startBook = writeMinimalBook(tmp, 'us3-start.fb2');
      mock.resetRequests();
      await openBookViaDialog(core, page, startBook);
      await showDescription(page);
      await page.waitForTimeout(500);
      expect(mock.requests).toHaveLength(0);

      // Confirm Author (Толстой Лев Николаевич #101) + Translator (Первомайский #107) -> enables all 3 Author Series tabs.
      await page.getByTestId('description-author-0-last').fill('Толстой');
      await page.getByTestId('description-author-0-first').fill('Лев');
      await page.getByTestId('description-author-0-middle').fill('Николаевич');
      await page.getByTestId('description-translator-add').click();
      await page.getByTestId('description-translator-0-last').fill('Первомайский');
      await page.getByTestId('description-translator-0-first').fill('Аркадий');
      await page.getByTestId('description-translator-0-middle').fill('Петрович');
      await page.getByTestId('description-book-title').click();
      await expect(page.getByTestId('description-author-0-lookup-confirmed')).toContainText('#101');

      // Author Series: empty box opens local "Type to search..." on All with 0 requests; narrowed tab fetches empty query.
      await page.getByTestId('description-sequence-add').click();
      mock.resetRequests();
      await page.getByTestId('description-sequence-0-name').click();
      await expect(page.getByTestId('description-sequence-0-lookup-type-prompt')).toBeVisible();
      await expect(page.getByTestId('description-sequence-0-lookup-tab-all')).toHaveAttribute(
        'aria-selected',
        'true',
      );
      await expect(page.getByTestId('description-sequence-0-lookup-tab-authors')).toBeVisible();
      await expect(page.getByTestId('description-sequence-0-lookup-tab-makers')).toBeVisible();
      expect(mock.requests).toHaveLength(0);

      await page.getByTestId('description-sequence-0-lookup-tab-authors').click();
      await expect(page.getByTestId('description-sequence-0-lookup-item-301')).toHaveAttribute(
        'data-highlight',
        'authors',
      );
      await page.getByTestId('description-sequence-0-lookup-item-301').click();
      await expect(page.getByTestId('description-sequence-0-lookup-confirmed')).toContainText(
        '#301',
      );
      await expect(page.getByTestId('description-sequence-0-number')).toBeFocused();

      // Nested sub-series sends excludedSeriesId: 301 and confirms #302 on blur via parentSeriesId: 301.
      await page.getByTestId('description-sequence-0-add-nested').click();
      await page.getByTestId('description-sequence-0-0-name').fill('Война и мир: Тома');
      await expect(page.getByTestId('description-sequence-0-0-lookup-dropdown')).toBeVisible({
        timeout: 4000,
      });
      // Parent series #301 must be excluded from child suggestions.
      await expect(page.getByTestId('description-sequence-0-0-lookup-item-301')).toHaveCount(0);
      await page.getByTestId('description-book-title').click();
      await expect(page.getByTestId('description-sequence-0-0-lookup-confirmed')).toContainText(
        '#302',
      );

      // Publisher: "Наука" has 2 homonyms (#403, #404) -> blur triggers advisory disambiguation, NEVER blocks Save!
      await page.getByTestId('description-publish-publisher').fill('Наука');
      await page.getByTestId('description-publish-city').click();
      await expect(
        page.getByTestId('description-publish-publisher-lookup-unresolved'),
      ).toBeVisible();
      await expect(
        page.getByTestId('description-publish-publisher-lookup-disambiguation'),
      ).toBeVisible();

      // File -> Save As succeeds completely unblocked even with unresolved Publisher!
      const savedUnresolved = path.join(tmp, 'us3-unresolved-save.fb2');
      await saveAsViaDialog(core, page, savedUnresolved);
      expect(existsSync(savedUnresolved)).toBe(true);

      // Now pick Publisher АСТ (#401, bookCount 15420) -> drives Publisher Series 2-tab lookup (All + By publisher).
      await page.getByTestId('description-publish-publisher').fill('АСТ');
      await expect(page.getByTestId('description-publish-publisher-lookup-item-401')).toContainText(
        '15420',
      );
      await page.getByTestId('description-publish-publisher-lookup-item-401').click();
      await expect(
        page.getByTestId('description-publish-publisher-lookup-confirmed'),
      ).toContainText('#401');

      await page.getByTestId('description-publish-sequence-add').click();
      await page.getByTestId('description-publish-sequence-0-name').click();
      await expect(
        page.getByTestId('description-publish-sequence-0-lookup-type-prompt'),
      ).toBeVisible();
      await page.getByTestId('description-publish-sequence-0-lookup-tab-publisher').click();
      await expect(
        page.getByTestId('description-publish-sequence-0-lookup-item-501'),
      ).toHaveAttribute('data-highlight', 'linked');
      await expect(
        page.getByTestId('description-publish-sequence-0-lookup-item-502'),
      ).toHaveAttribute('data-highlight', 'nameMatch');
      await page.getByTestId('description-publish-sequence-0-lookup-item-501').click();
      await expect(
        page.getByTestId('description-publish-sequence-0-lookup-confirmed'),
      ).toContainText('#501');

      // Blur exact-match on homonym "Золотой фонд" prioritizes #504 (linked to АСТ #401) over #505 (Эксмо).
      await page.getByTestId('description-publish-sequence-add').click();
      await page.getByTestId('description-publish-sequence-1-name').fill('Золотой фонд');
      await page.getByTestId('description-publish-city').click();
      await expect(
        page.getByTestId('description-publish-sequence-1-lookup-confirmed'),
      ).toContainText('#504');

      // Genres & Languages remain local and emit zero Lookup Service v2 requests.
      mock.resetRequests();
      await page.getByTestId('description-lang').selectOption('en');
      await page.waitForTimeout(600);
      expect(mock.requests).toHaveLength(0);
    } finally {
      await mock.stop();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('US4: FB2 2.1 persistence, XSD validation, Custom info live sync, single-step Undo/Redo, zero-network reopen, and Source view Light/Dark highlight (T035)', async ({
    page,
    core,
  }) => {
    test.skip(!core.hasCore, 'requires real mfbe-core binary');
    const mock = new MockMaximaLookupServer();
    mock.setValidToken(VALID_TOKEN);
    const baseUrl = await mock.start();
    const tmp = mkdtempSync(path.join(tmpdir(), 'mfbe-ml-us4-'));

    try {
      await page.goto(core.baseURL);
      await waitForStartupDocument(page);
      await enableMaximaIntegration(page, baseUrl, VALID_TOKEN);

      // Open book with an unrelated <custom-info> and an unmatched pre-existing mlauthorid.
      const inputBook = writeMinimalBook(
        tmp,
        'us4-input.fb2',
        `<custom-info info-type="unrelated">Keep verbatim</custom-info>
<custom-info info-type="mlauthorid">999 Unmatched Historical</custom-info>`,
      );
      await openBookViaDialog(core, page, inputBook);
      await showDescription(page);

      // Pick Author #101 via autocomplete -> single atomic Undo/Redo check!
      await page.getByTestId('description-author-0-first').fill('');
      await page.getByTestId('description-author-0-last').fill('Толс');
      await expect(page.getByTestId('description-author-0-lookup-item-101')).toBeVisible({
        timeout: 4000,
      });
      await page.getByTestId('description-author-0-lookup-item-101').click();
      await expect(page.getByTestId('description-author-0-lookup-confirmed')).toContainText('#101');

      // One Undo step reverts BOTH the picked name parts AND the mlauthorid badge.
      await openMenu(page, 'edit', 'undo');
      await expect(page.getByTestId('description-author-0-last')).toHaveValue('Толс');
      await expect(page.getByTestId('description-author-0-lookup-confirmed')).toHaveCount(0);

      // One Redo step restores BOTH together.
      await openMenu(page, 'edit', 'redo');
      await expect(page.getByTestId('description-author-0-last')).toHaveValue('Толстой');
      await expect(page.getByTestId('description-author-0-lookup-confirmed')).toContainText('#101');

      // Also confirm a Publisher (#401) and verify NO publisher ID custom-info is written.
      await page.getByTestId('description-publish-publisher').fill('АСТ');
      await expect(page.getByTestId('description-publish-publisher-lookup-item-401')).toBeVisible({
        timeout: 4000,
      });
      await page.getByTestId('description-publish-publisher-lookup-item-401').click();

      // Save to disk and validate strictly against FB2 2.1 XSD.
      const savedPath = path.join(tmp, 'us4-saved.fb2');
      const xml = await saveAsViaDialog(core, page, savedPath);
      expect(xml).toContain(
        '<custom-info info-type="mlauthorid">101 Толстой Лев Николаевич</custom-info>',
      );
      expect(xml).toContain(
        '<custom-info info-type="mlauthorid">999 Unmatched Historical</custom-info>',
      );
      expect(xml).toContain('<custom-info info-type="unrelated">Keep verbatim</custom-info>');
      expect(xml).not.toContain('mlpublisherid');

      // Verify FB2 2.1 XSD validity via File -> Validate.
      await openMenu(page, 'file', 'validate');
      await expect(page.getByTestId('status-message')).toContainText(/no errors/i);

      // Live Custom info edit withdraws paired confirmation immediately.
      const customRows = page.locator('[data-testid^="description-custom-"][data-testid$="-text"]');
      const count = await customRows.count();
      let authorIdRowIndex = -1;
      for (let i = 0; i < count; i += 1) {
        const val = await customRows.nth(i).inputValue();
        if (val.includes('101 Толстой Лев Николаевич')) {
          authorIdRowIndex = i;
          break;
        }
      }
      expect(authorIdRowIndex).toBeGreaterThanOrEqual(0);
      await customRows.nth(authorIdRowIndex).fill('101 Edited Name');
      await expect(page.getByTestId('description-author-0-lookup-confirmed')).toHaveCount(0);

      // Close via File -> New -> FB2 Document (discarding the unsaved Custom info test edit) and reopen saved file:
      // confirmed state restores locally with ZERO network calls (and ephemeral Publisher state resets)!
      await page.getByTestId('menu-file').click();
      await page.getByTestId('menu-file-newMenu').click();
      await page.getByTestId('menu-file-newMenu-new').click();
      const noBtn = page.getByRole('dialog').getByRole('button', { name: 'No' });
      await expect(noBtn).toBeVisible();
      await noBtn.click();
      await waitForStartupDocument(page);

      mock.resetRequests();
      await openBookViaDialog(core, page, savedPath);
      await showDescription(page);
      await expect(page.getByTestId('description-author-0-lookup-confirmed')).toContainText('#101');
      await expect(page.getByTestId('description-publish-publisher-lookup-confirmed')).toHaveCount(
        0,
      );
      expect(mock.requests).toHaveLength(0);

      // Source view: scroll `<custom-info>` into the virtualized viewport, verify `.cm-maxima-custom-info`
      // highlights Maxima tags in Light AND Dark themes, leaves unrelated `<custom-info>` unhighlighted,
      // and remains freely editable with zero edit protection.
      await showSource(page);
      await page.locator('.cm-scroller').evaluate((el) => {
        el.scrollTop = el.scrollHeight;
      });
      const marked = page.locator('.cm-maxima-custom-info');
      await expect(marked.first()).toBeVisible();
      const markedText = (await marked.allInnerTexts()).join('\n');
      expect(markedText).toContain('mlauthorid');
      expect(markedText).not.toContain('Keep verbatim');

      // Switch to Dark theme and confirm `.cm-maxima-custom-info` remains visible and styled.
      await openMenu(page, 'tools', 'settings');
      await page.getByTestId('settings-view-theme').selectOption('dark');
      await page.getByTestId('dialog-settings-button-ok').click();
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
      await expect(page.locator('.cm-maxima-custom-info').first()).toBeVisible();

      // Confirm direct editing of the highlighted `<custom-info>` succeeds freely.
      await marked.first().click();
      await page.keyboard.type(' ');
      await expect(page).toHaveTitle(/\*/);
    } finally {
      await core
        .rpc('settings.set', { patch: { view: { theme: 'system', uiLanguage: 'en' } } })
        .catch(() => {});
      await mock.stop();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('US5: Graceful offline, 401/403/429/400/500 degradation, non-intrusive banner Retry & Settings shortcut, uninterrupted Save, zero secret leaks (T040)', async ({
    page,
    core,
  }) => {
    test.skip(!core.hasCore, 'requires real mfbe-core binary');
    const mock = new MockMaximaLookupServer();
    mock.setValidToken(VALID_TOKEN);
    const baseUrl = await mock.start();
    const tmp = mkdtempSync(path.join(tmpdir(), 'mfbe-ml-us5-'));

    try {
      await page.goto(core.baseURL);
      await waitForStartupDocument(page);
      await enableMaximaIntegration(page, baseUrl, VALID_TOKEN);
      await showDescription(page);

      // 1. HTTP 401 invalid_token -> non-intrusive banner, Settings... opens maximaLibrary tab.
      mock.setMode('invalid_token');
      await page.getByTestId('description-author-0-last').fill('Тол');
      await expect(page.getByTestId('description-maxima-banner')).toBeVisible({ timeout: 4000 });
      await expect(page.getByTestId('description-maxima-banner')).toHaveAttribute(
        'data-code',
        'invalid_token',
      );
      await page.getByTestId('description-maxima-banner-settings').click();
      await expect(page.getByTestId('dialog-settings')).toBeVisible();
      await expect(page.getByTestId('settings-page-maximaLibrary')).toBeVisible();
      await page.getByTestId('dialog-settings-button-cancel').click();

      // 2. HTTP 403 account_disabled -> banner updates cleanly.
      mock.setMode('account_disabled');
      await page.getByTestId('description-author-0-last').fill('Толс');
      await expect(page.getByTestId('description-maxima-banner')).toHaveAttribute(
        'data-code',
        'account_disabled',
        { timeout: 4000 },
      );

      // 3. HTTP 429 with Retry-After=2 -> suppresses requests during cooldown, resumes cleanly after.
      mock.setMode('rate_limited');
      mock.setRetryAfter(2);
      mock.resetRequests();
      await page.getByTestId('description-author-0-last').fill('Толст');
      await expect(page.getByTestId('description-maxima-banner')).toHaveAttribute(
        'data-code',
        'rate_limited',
        { timeout: 4000 },
      );
      const countAt429 = mock.requests.length;
      expect(countAt429).toBeGreaterThanOrEqual(1);

      // Typing immediately during 2 s cooldown sends ZERO additional server requests.
      await page.getByTestId('description-author-0-last').fill('Толсто');
      await page.waitForTimeout(1100);
      expect(mock.requests.length).toBe(countAt429);

      // Wait for cooldown to expire, restore server, click Retry -> succeeds and clears banner.
      mock.setMode('ok');
      await expect(page.getByTestId('description-maxima-banner-retry')).toBeEnabled({
        timeout: 4000,
      });
      await page.getByTestId('description-maxima-banner-retry').click();
      await expect(page.getByTestId('description-maxima-banner')).toHaveCount(0);

      // 4. HTTP 400 wrong_version & HTTP 500 server_error.
      mock.setMode('wrong_version');
      await page.getByTestId('description-author-0-last').fill('Дост');
      await expect(page.getByTestId('description-maxima-banner')).toHaveAttribute(
        'data-code',
        'wrong_version',
        { timeout: 4000 },
      );

      mock.setMode('server_error');
      await page.getByTestId('description-author-0-last').fill('Досто');
      await expect(page.getByTestId('description-maxima-banner')).toHaveAttribute(
        'data-code',
        'server_error',
        { timeout: 4000 },
      );

      // 5. Complete server drop (offline) -> non-intrusive offline banner, typing & Save unblocked.
      await mock.stop();
      await page.getByTestId('description-author-0-last').fill('Офлайн');
      await page.getByTestId('description-author-0-first').fill('Автор');
      await expect(page.getByTestId('description-maxima-banner')).toBeVisible({ timeout: 4000 });
      await page.getByTestId('description-book-title').fill('Saved While Offline');

      const offlineFile = path.join(tmp, 'us5-offline.fb2');
      const xml = await saveAsViaDialog(core, page, offlineFile);
      expect(xml).toContain('Saved While Offline');
      expect(xml).toContain('Офлайн');

      // Zero plaintext token anywhere in dataDir or logs.
      assertNoPlaintextTokenInDir(core.dataDir!, VALID_TOKEN);
    } finally {
      await mock.stop();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('Feature 030: Role-grouped person autocomplete across all 8 roles, dimmed dividers, keyboard skip, repeated entries, multi-page section splits, role switch, Light/Dark themes, en/ru/uk labels, and legacy flat fallback (T016)', async ({
    page,
    core,
  }) => {
    test.skip(!core.hasCore, 'requires real mfbe-core binary');
    const mock = new MockMaximaLookupServer();
    mock.setValidToken(VALID_TOKEN);
    const baseUrl = await mock.start();
    const tmp = mkdtempSync(path.join(tmpdir(), 'mfbe-ml-030-'));

    try {
      await page.goto(core.baseURL);
      await waitForStartupDocument(page);
      await enableMaximaIntegration(page, baseUrl, VALID_TOKEN);
      await showDescription(page);

      // 1. Author search: groupByRole: true sent, primary Authors first (normal), then dimmed secondary roles + No role yet.
      mock.resetRequests();
      const authorLast = page.getByTestId('description-author-0-last');
      await authorLast.fill('Группиров');
      await expect(page.getByTestId('description-author-0-lookup-dropdown')).toBeVisible({
        timeout: 4000,
      });
      const firstPersonReq = mock.requests.find((r) => r.body?.task === 'search');
      expect(firstPersonReq?.body).toMatchObject({ role: 'author', groupByRole: true });

      const authorList = page.getByTestId('description-author-0-lookup-list');
      const orderedIds = await authorList.locator(':scope > li').evaluateAll((els) =>
        els.map((el) => ({
          testId: el.getAttribute('data-testid'),
          role: el.getAttribute('role'),
          section: el.getAttribute('data-section-role'),
          dimmed: el.getAttribute('data-dimmed'),
        })),
      );
      // Primary: #601 Автор, #602 Универсал (once — not repeated in illustrator/editor!).
      // Secondary: Translators (#603), Illustrators (#604), Editors (#604), Compilers (#605),
      // Designers (#606), Commentators (#607), About the author (#608), No role yet (#609).
      expect(orderedIds.map((r) => r.testId)).toEqual([
        'description-author-0-lookup-item-601',
        'description-author-0-lookup-item-602',
        'description-author-0-lookup-divider-translator',
        'description-author-0-lookup-item-603',
        'description-author-0-lookup-divider-illustrator',
        'description-author-0-lookup-item-604',
        'description-author-0-lookup-divider-editor',
        'description-author-0-lookup-item-604',
        'description-author-0-lookup-divider-compiler',
        'description-author-0-lookup-item-605',
        'description-author-0-lookup-divider-designer',
        'description-author-0-lookup-item-606',
        'description-author-0-lookup-divider-commentator',
        'description-author-0-lookup-item-607',
        'description-author-0-lookup-divider-abouttheauthor',
        'description-author-0-lookup-item-608',
        'description-author-0-lookup-divider-none',
        'description-author-0-lookup-item-609',
      ]);
      expect(orderedIds[0]?.dimmed).toBe('false');
      expect(orderedIds[2]?.role).toBe('presentation');
      expect(orderedIds[3]?.dimmed).toBe('true');

      // 2. Light & Dark theme visual styling checks on resting dimmed vs active dimmed rows and dropdown canvas.
      await core.rpc('settings.set', { patch: { view: { theme: 'light' } } });
      await expect(page.locator('html')).not.toHaveAttribute('data-theme', 'dark');
      const dimmedEditor604 = authorList.locator(
        '[data-testid="description-author-0-lookup-item-604"][data-section-role="editor"]',
      );
      const dimmedOpacityLight = await dimmedEditor604.evaluate((el) =>
        Number.parseFloat(el.ownerDocument.defaultView!.getComputedStyle(el).opacity),
      );
      expect(dimmedOpacityLight).toBeLessThan(0.9);

      // Clicking a non-selectable divider does nothing and leaves dropdown open (activeIndex stays 0).
      await page.getByTestId('description-author-0-lookup-divider-illustrator').click();
      await expect(page.getByTestId('description-author-0-lookup-dropdown')).toBeVisible();

      // Keyboard ArrowDown skips dividers: 0 (#601) -> 1 (#602) -> 2 (#603) -> 3 (illus #604) -> 4 (editor #604).
      // Then ArrowUp skips back over the editor divider to illus #604, and ArrowDown returns to editor #604.
      const dimmedIllus604 = authorList.locator(
        '[data-testid="description-author-0-lookup-item-604"][data-section-role="illustrator"]',
      );
      for (let step = 0; step < 4; step += 1) {
        await authorLast.press('ArrowDown');
      }
      await expect(dimmedEditor604).toHaveAttribute('aria-selected', 'true');
      await authorLast.press('ArrowUp');
      await expect(dimmedIllus604).toHaveAttribute('aria-selected', 'true');
      await authorLast.press('ArrowDown');
      await expect(dimmedEditor604).toHaveAttribute('aria-selected', 'true');
      const activeDimmedOpacity = await dimmedEditor604.evaluate((el) =>
        Number.parseFloat(el.ownerDocument.defaultView!.getComputedStyle(el).opacity),
      );
      expect(activeDimmedOpacity).toBe(1);

      // Switch to Dark theme and verify dropdown adopts dark surface background, resting-dimmed secondary rows
      // stay muted (< 0.9 opacity), and active-dimmed rows brighten to full opacity (1) (US3/AC2, SC-004).
      await core.rpc('settings.set', { patch: { view: { theme: 'dark' } } });
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
      const darkDropdownBg = await page
        .getByTestId('description-author-0-lookup-dropdown')
        .evaluate((el) => el.ownerDocument.defaultView!.getComputedStyle(el).backgroundColor);
      expect(darkDropdownBg).toBe('rgb(30, 30, 30)');
      const darkRestingDimmedOpacity = await dimmedIllus604.evaluate((el) =>
        Number.parseFloat(el.ownerDocument.defaultView!.getComputedStyle(el).opacity),
      );
      expect(darkRestingDimmedOpacity).toBeLessThan(0.9);
      const darkActiveDimmedOpacity = await dimmedEditor604.evaluate((el) =>
        Number.parseFloat(el.ownerDocument.defaultView!.getComputedStyle(el).opacity),
      );
      expect(darkActiveDimmedOpacity).toBe(1);

      // Clicking ExternalLink ("Site") on a dimmed secondary row opens its site page without picking or collapsing dropdown (US2/AC4).
      const beforeSecondaryUrls = (await core.rpc<string[]>('test.openedUrls')).length;
      await dimmedIllus604.getByTestId('description-author-0-lookup-item-link-604').click();
      await expect
        .poll(async () => (await core.rpc<string[]>('test.openedUrls')).slice(beforeSecondaryUrls))
        .toContain(
          `${baseUrl}/index.php?option=com_maxlib&view=maxlibbookslist&layout=author&id=604`,
        );
      await expect(page.getByTestId('description-author-0-lookup-dropdown')).toBeVisible();
      await expect(authorLast).toHaveValue('Группиров');
      // Hovering illus #604 while clicking its link moved activeIndex to 3; step down once back to editor #604 (index 4).
      await authorLast.press('ArrowDown');
      await expect(dimmedEditor604).toHaveAttribute('aria-selected', 'true');

      // Switch UI language to Russian and Ukrainian to verify live localized divider labels, then restore English.
      await core.rpc('settings.set', { patch: { view: { uiLanguage: 'ru' } } });
      await expect(page.getByTestId('description-author-0-lookup-divider-illustrator')).toHaveText(
        'Иллюстраторы',
      );
      await expect(page.getByTestId('description-author-0-lookup-divider-none')).toHaveText(
        'Без роли',
      );
      await core.rpc('settings.set', { patch: { view: { uiLanguage: 'uk' } } });
      await expect(page.getByTestId('description-author-0-lookup-divider-illustrator')).toHaveText(
        'Ілюстратори',
      );
      await expect(page.getByTestId('description-author-0-lookup-divider-none')).toHaveText(
        'Без ролі',
      );
      await core.rpc('settings.set', { patch: { view: { uiLanguage: 'en', theme: 'light' } } });
      await expect(page.getByTestId('description-author-0-lookup-divider-illustrator')).toHaveText(
        'Illustrators',
      );

      // Press Enter to pick the second repeated appearance (editor #604) -> populates all 3 name parts, binds mlauthorid,
      // and single-step Undo/Redo reverts/restores BOTH the picked name fields AND the mlauthorid badge together (US2/AC3).
      await expect(dimmedEditor604).toHaveAttribute('aria-selected', 'true');
      await authorLast.press('Enter');
      await expect(page.getByTestId('description-author-0-lookup-dropdown')).toHaveCount(0);
      await expect(page.getByTestId('description-author-0-last')).toHaveValue('Группиров');
      await expect(page.getByTestId('description-author-0-first')).toHaveValue('Двухрольный');
      await expect(page.getByTestId('description-author-0-middle')).toHaveValue('Борисович');
      await expect(page.getByTestId('description-author-0-lookup-confirmed')).toContainText('#604');

      await openMenu(page, 'edit', 'undo');
      await expect(page.getByTestId('description-author-0-last')).toHaveValue('Группиров');
      await expect(page.getByTestId('description-author-0-first')).toHaveValue('');
      await expect(page.getByTestId('description-author-0-middle')).toHaveValue('');
      await expect(page.getByTestId('description-author-0-lookup-confirmed')).toHaveCount(0);
      await openMenu(page, 'edit', 'redo');
      await expect(page.getByTestId('description-author-0-last')).toHaveValue('Группиров');
      await expect(page.getByTestId('description-author-0-first')).toHaveValue('Двухрольный');
      await expect(page.getByTestId('description-author-0-middle')).toHaveValue('Борисович');
      await expect(page.getByTestId('description-author-0-lookup-confirmed')).toContainText('#604');

      const savedGrouped = path.join(tmp, 'grouped-030.fb2');
      const xml = await saveAsViaDialog(core, page, savedGrouped);
      expect(xml).toContain(
        '<custom-info info-type="mlauthorid">604 Группиров Двухрольный Борисович</custom-info>',
      );

      // Deduplicated blur exact-match confirmation for multi-secondary person #604.
      await authorLast.fill('Группиров_');
      await expect(page.getByTestId('description-author-0-lookup-confirmed')).toHaveCount(0);
      await authorLast.fill('Группиров');
      await page.getByTestId('description-book-title').click();
      await expect(page.getByTestId('description-author-0-lookup-confirmed')).toContainText('#604');

      // 3. Zero primary matches & first-name-only grouped search.
      await authorLast.fill('Тольковторичный');
      await page.getByTestId('description-author-0-first').fill('');
      await expect(page.getByTestId('description-author-0-lookup-dropdown')).toBeVisible({
        timeout: 4000,
      });
      await expect(
        page.getByTestId('description-author-0-lookup-list').locator(':scope > li').first(),
      ).toHaveAttribute('data-testid', 'description-author-0-lookup-divider-illustrator');

      await authorLast.fill('');
      await page.getByTestId('description-author-0-first').fill('Группомир');
      await expect(page.getByTestId('description-author-0-lookup-item-610')).toBeVisible({
        timeout: 4000,
      });
      await expect(page.getByTestId('description-author-0-lookup-item-610')).toHaveAttribute(
        'data-dimmed',
        'true',
      );
      // Escape closes the grouped dropdown cleanly (US2/AC1).
      await page.getByTestId('description-author-0-first').press('Escape');
      await expect(page.getByTestId('description-author-0-lookup-dropdown')).toHaveCount(0);

      // 4. Multi-page section-spanning pagination ("Страничнов": 2 authors + 33 illustrators).
      await page.getByTestId('description-author-0-first').fill('');
      await authorLast.fill('Страничнов');
      await expect(page.getByTestId('description-author-0-lookup-dropdown')).toBeVisible({
        timeout: 4000,
      });
      await expect(
        page.getByTestId('description-author-0-lookup-list').locator('[role="option"]'),
      ).toHaveCount(30);
      await expect(
        page.getByTestId('description-author-0-lookup-divider-illustrator'),
      ).toBeVisible();
      await expect(page.getByTestId('description-author-0-lookup-next')).toBeEnabled();
      await page.getByTestId('description-author-0-lookup-next').click();
      await expect(page.getByTestId('description-author-0-lookup-page')).toContainText('2');
      await expect(
        page.getByTestId('description-author-0-lookup-list').locator(':scope > li').first(),
      ).toHaveAttribute('data-testid', 'description-author-0-lookup-divider-illustrator');
      await expect(
        page.getByTestId('description-author-0-lookup-list').locator('[role="option"]'),
      ).toHaveCount(5);
      await expect(page.getByTestId('description-author-0-lookup-next')).toBeDisabled();
      // Previous returns cleanly from page 2 to page 1 with 30 person rows (US3/AC1).
      await page.getByTestId('description-author-0-lookup-prev').click();
      await expect(page.getByTestId('description-author-0-lookup-page')).toContainText('1');
      await expect(
        page.getByTestId('description-author-0-lookup-list').locator('[role="option"]'),
      ).toHaveCount(30);
      await expect(
        page.getByTestId('description-author-0-lookup-list').locator(':scope > li').first(),
      ).toHaveAttribute('data-testid', 'description-author-0-lookup-item-701');
      await page.getByTestId('description-author-0-lookup-close').click();

      // 5. Non-Author roles (Translator + all 6 Other persons roles): primary first, Authors first among secondary sections.
      await page.getByTestId('description-translator-add').click();
      await page.getByTestId('description-translator-0-last').fill('Группиров');
      await expect(page.getByTestId('description-translator-0-lookup-dropdown')).toBeVisible({
        timeout: 4000,
      });
      const translatorRows = await page
        .getByTestId('description-translator-0-lookup-list')
        .locator(':scope > li')
        .evaluateAll((els) => els.map((el) => el.getAttribute('data-testid')));
      expect(translatorRows.slice(0, 4)).toEqual([
        'description-translator-0-lookup-item-603',
        'description-translator-0-lookup-divider-author',
        'description-translator-0-lookup-item-601',
        'description-translator-0-lookup-item-602',
      ]);
      await page.getByTestId('description-translator-0-lookup-close').click();

      await page.getByTestId('description-role-add').click();
      const roleSelect = page.getByTestId('description-role-0-role');
      const roleLast = page.getByTestId('description-role-0-last');
      const otherRoles: Array<[string, string, number]> = [
        ['illustrator', 'illustrator', 602],
        ['editor', 'editor', 602],
        ['compiler', 'compiler', 605],
        ['designer', 'designer', 606],
        ['commentator', 'commentator', 607],
        ['aboutTheAuthor', 'abouttheauthor', 608],
      ];
      for (const [uiRole, lookupRole, expectedPrimaryId] of otherRoles) {
        await roleSelect.focus();
        await roleSelect.selectOption(uiRole);
        if ((await roleLast.inputValue()) === 'Группиров') {
          await roleLast.click();
        } else {
          await roleLast.fill('Группиров');
        }
        await expect(page.getByTestId('description-role-0-lookup-dropdown')).toBeVisible({
          timeout: 4000,
        });
        const firstDivider = page
          .getByTestId('description-role-0-lookup-list')
          .locator('[role="presentation"]')
          .first();
        await expect(firstDivider).toHaveAttribute(
          'data-testid',
          'description-role-0-lookup-divider-author',
        );
        await expect(
          page
            .getByTestId('description-role-0-lookup-list')
            .locator(`[data-testid="description-role-0-lookup-item-${expectedPrimaryId}"]`),
        ).toHaveAttribute('data-dimmed', 'false');
        const req = [...mock.requests]
          .reverse()
          .find((r) => r.body?.task === 'search' && r.body?.role === lookupRole);
        expect(req?.body?.groupByRole).toBe(true);
        await page.getByTestId('description-role-0-lookup-close').click();
      }

      // 6. Role switch mid-flight discards stale reply for previous role.
      await roleSelect.selectOption('illustrator');
      mock.setDelayMs(800);
      await roleLast.fill('Групп');
      await expect(page.getByTestId('description-role-0-lookup-dropdown')).toBeVisible({
        timeout: 4000,
      });
      await roleSelect.selectOption('editor');
      await expect(page.getByTestId('description-role-0-lookup-dropdown')).toHaveCount(0);
      await page.waitForTimeout(1000);
      await expect(page.getByTestId('description-role-0-lookup-dropdown')).toHaveCount(0);
      mock.setDelayMs(0);

      // 7. Legacy Lookup v2 server mode omitting matchedRole/isPrimaryRole renders flat normal rows with 0 dividers.
      mock.setLegacyFlatPersonSearch(true);
      await authorLast.fill('Группир');
      await expect(page.getByTestId('description-author-0-lookup-dropdown')).toBeVisible({
        timeout: 4000,
      });
      await expect(
        page.getByTestId('description-author-0-lookup-list').locator('[role="presentation"]'),
      ).toHaveCount(0);
      await expect(page.getByTestId('description-author-0-lookup-item-604')).toHaveAttribute(
        'data-dimmed',
        'false',
      );
      await page.getByTestId('description-author-0-lookup-item-601').click();
      await expect(page.getByTestId('description-author-0-lookup-confirmed')).toContainText('#601');
    } finally {
      await core
        .rpc('settings.set', { patch: { view: { theme: 'system', uiLanguage: 'en' } } })
        .catch(() => {});
      await mock.stop();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('Feature 031: Dimmed person short description in autocomplete across all 8 roles, wrapping, XSS safety, Light/Dark contrast, Undo/Redo, dropdown-only non-persistence, pagination, and legacy fallback (T012)', async ({
    page,
    core,
  }) => {
    test.skip(!core.hasCore, 'requires real mfbe-core binary');
    const mock = new MockMaximaLookupServer();
    mock.setValidToken(VALID_TOKEN);
    const baseUrl = await mock.start();
    const tmp = mkdtempSync(path.join(tmpdir(), 'mfbe-ml-031-'));

    try {
      await page.goto(core.baseURL);
      await waitForStartupDocument(page);
      await enableMaximaIntegration(page, baseUrl, VALID_TOKEN);
      await showDescription(page);

      // 1. Homonyms, empty-description omission, multi-secondary repetition, 80-char wrapping, and XSS escaping.
      const authorLast = page.getByTestId('description-author-0-last');
      await authorLast.fill('Тезкин');
      await expect(page.getByTestId('description-author-0-lookup-dropdown')).toBeVisible({
        timeout: 4000,
      });

      const list = page.getByTestId('description-author-0-lookup-list');
      await expect(page.getByTestId('description-author-0-lookup-item-short-desc-801')).toHaveText(
        ' (писатель-фантаст)',
      );
      await expect(page.getByTestId('description-author-0-lookup-item-short-desc-802')).toHaveText(
        ' (историк)',
      );
      await expect(
        page
          .getByTestId('description-author-0-lookup-item-803')
          .locator('.mfbe-ml-item-short-desc'),
      ).toHaveCount(0);
      await expect(page.getByTestId('description-author-0-lookup-item-803')).not.toContainText(
        '()',
      );

      // Repeated dimmed secondary appearances of #804 both show internal parentheses intact.
      const illus804 = list.locator(
        '[data-testid="description-author-0-lookup-item-804"][data-section-role="illustrator"]',
      );
      const editor804 = list.locator(
        '[data-testid="description-author-0-lookup-item-804"][data-section-role="editor"]',
      );
      await expect(illus804.locator('.mfbe-ml-item-short-desc')).toHaveText(' (художник (США))');
      await expect(editor804.locator('.mfbe-ml-item-short-desc')).toHaveText(' (художник (США))');

      // 80-char multilingual description wraps cleanly without horizontal overflow or pushing Site off-screen.
      await expect(page.getByTestId('description-author-0-lookup-item-short-desc-810')).toHaveText(
        ' (российский писатель-фантаст и историк науки (Санкт-Петербург, 1948–2020, мастер))',
      );
      const overflowCheck = await list.evaluate((el) => ({
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
        scriptCount: el.querySelectorAll('script').length,
      }));
      expect(overflowCheck.scrollWidth).toBeLessThanOrEqual(overflowCheck.clientWidth + 1);
      expect(overflowCheck.scriptCount).toBe(0);
      const dropdownBox = await page
        .getByTestId('description-author-0-lookup-dropdown')
        .boundingBox();
      const longLinkBox = await page
        .getByTestId('description-author-0-lookup-item-link-810')
        .boundingBox();
      expect(dropdownBox).not.toBeNull();
      expect(longLinkBox).not.toBeNull();
      expect(longLinkBox!.x + longLinkBox!.width).toBeLessThanOrEqual(
        dropdownBox!.x + dropdownBox!.width + 1,
      );

      // XSS payload renders verbatim as escaped plain text.
      await expect(page.getByTestId('description-author-0-lookup-item-short-desc-811')).toHaveText(
        ' (<script>alert("xss")</script> & "quotes")',
      );

      // 2. Light & Dark theme dimmed contrast (primary & dimmed secondary rows, resting & active).
      await core.rpc('settings.set', { patch: { view: { theme: 'light' } } });
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
      const lightPrimaryStyles = await page
        .getByTestId('description-author-0-lookup-item-801')
        .evaluate((el) => {
          const cs = el.ownerDocument.defaultView!.getComputedStyle;
          const title = el.querySelector('.mfbe-ml-item-title')!;
          const desc = el.querySelector('.mfbe-ml-item-short-desc')!;
          return {
            titleColor: cs(title).color,
            titleWeight: cs(title).fontWeight,
            descColor: cs(desc).color,
            descWeight: cs(desc).fontWeight,
          };
        });
      expect(lightPrimaryStyles.titleColor).not.toBe(lightPrimaryStyles.descColor);
      expect(lightPrimaryStyles.titleWeight).toBe('500');
      expect(lightPrimaryStyles.descWeight).toBe('400');

      await core.rpc('settings.set', { patch: { view: { theme: 'dark' } } });
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
      // Primary row #801 is resting (index 0 is #811 Безопасов alphabetically); check resting vs active Dark contrast.
      const darkResting801 = await page
        .getByTestId('description-author-0-lookup-item-801')
        .evaluate((el) => {
          const cs = el.ownerDocument.defaultView!.getComputedStyle;
          return {
            titleColor: cs(el.querySelector('.mfbe-ml-item-title')!).color,
            descColor: cs(el.querySelector('.mfbe-ml-item-short-desc')!).color,
          };
        });
      expect(darkResting801.titleColor).toBe('rgb(228, 228, 228)');
      expect(darkResting801.descColor).toBe('rgb(157, 157, 157)');
      const darkActive0 = await list
        .locator('[role="option"]')
        .first()
        .evaluate((el) => {
          const cs = el.ownerDocument.defaultView!.getComputedStyle;
          return {
            titleColor: cs(el.querySelector('.mfbe-ml-item-title')!).color,
            descColor: cs(el.querySelector('.mfbe-ml-item-short-desc')!).color,
          };
        });
      expect(darkActive0.titleColor).toBe('rgb(228, 228, 228)');
      expect(darkActive0.descColor).toBe('rgb(184, 196, 206)');

      // Secondary row #804 rests dimmed (< 0.9) and restores opacity 1 on hover with softer short-desc shade.
      const darkSecRestingOpacity = await illus804.evaluate((el) =>
        Number.parseFloat(el.ownerDocument.defaultView!.getComputedStyle(el).opacity),
      );
      expect(darkSecRestingOpacity).toBeLessThan(0.9);
      await illus804.hover();
      const darkSecActive = await illus804.evaluate((el) => {
        const cs = el.ownerDocument.defaultView!.getComputedStyle;
        return {
          opacity: Number.parseFloat(cs(el).opacity),
          titleColor: cs(el.querySelector('.mfbe-ml-item-title')!).color,
          descColor: cs(el.querySelector('.mfbe-ml-item-short-desc')!).color,
        };
      });
      expect(darkSecActive.opacity).toBe(1);
      expect(darkSecActive.titleColor).toBe('rgb(228, 228, 228)');
      expect(darkSecActive.descColor).toBe('rgb(184, 196, 206)');
      await core.rpc('settings.set', { patch: { view: { theme: 'light' } } });

      // 3. Site (ExternalLink) activation on a short-description row opens URL without picking/dismissing.
      const beforeUrls = (await core.rpc<string[]>('test.openedUrls')).length;
      await page.getByTestId('description-author-0-lookup-item-link-801').click();
      await expect
        .poll(async () => (await core.rpc<string[]>('test.openedUrls')).slice(beforeUrls))
        .toContain(
          `${baseUrl}/index.php?option=com_maxlib&view=maxlibbookslist&layout=author&id=801`,
        );
      await expect(page.getByTestId('description-author-0-lookup-dropdown')).toBeVisible();
      await expect(page.getByTestId('description-author-0-lookup-confirmed')).toHaveCount(0);

      // 4. Direct click on '(писатель-фантаст)' picks #801 cleanly, keeps confirmed row & saved FB2 clean,
      // and single-step Undo/Redo reverts and restores both name inputs and #801 badge.
      await page.getByTestId('description-author-0-lookup-item-short-desc-801').click();
      await expect(page.getByTestId('description-author-0-lookup-dropdown')).toHaveCount(0);
      await expect(page.getByTestId('description-author-0-last')).toHaveValue('Тезкин');
      await expect(page.getByTestId('description-author-0-first')).toHaveValue('Иван');
      await expect(page.getByTestId('description-author-0-middle')).toHaveValue('');
      await expect(page.getByTestId('description-author-0-lookup-confirmed')).toContainText('#801');
      await expect(
        page.getByTestId('description-author-0').locator('.mfbe-ml-item-short-desc'),
      ).toHaveCount(0);
      await expect(page.getByTestId('description-author-0')).not.toContainText('писатель-фантаст');

      const saved031 = path.join(tmp, 'short-desc-031.fb2');
      const xml = await saveAsViaDialog(core, page, saved031);
      expect(xml).toContain('<custom-info info-type="mlauthorid">801 Тезкин Иван</custom-info>');
      expect(xml).not.toContain('писатель-фантаст');

      await openMenu(page, 'edit', 'undo');
      await expect(page.getByTestId('description-author-0-first')).toHaveValue('');
      await expect(page.getByTestId('description-author-0-lookup-confirmed')).toHaveCount(0);
      await openMenu(page, 'edit', 'redo');
      await expect(page.getByTestId('description-author-0-first')).toHaveValue('Иван');
      await expect(page.getByTestId('description-author-0-lookup-confirmed')).toContainText('#801');

      // 5. Ambiguous exact-name homonym blur ('Тезкин Иван') does NOT auto-confirm; Escape closes dropdown.
      await authorLast.fill('Тезкин_');
      await expect(page.getByTestId('description-author-0-lookup-confirmed')).toHaveCount(0);
      await authorLast.fill('Тезкин');
      await expect(page.getByTestId('description-author-0-lookup-dropdown')).toBeVisible({
        timeout: 4000,
      });
      await authorLast.press('Escape');
      await expect(page.getByTestId('description-author-0-lookup-dropdown')).toHaveCount(0);
      await page.getByTestId('description-book-title').click();
      await page.waitForTimeout(300);
      await expect(page.getByTestId('description-author-0-lookup-confirmed')).toHaveCount(0);

      // 6. All remaining 7 Title info roles display (short description) + Other persons role switch cancels dropdown.
      await page.getByTestId('description-translator-add').click();
      await page.getByTestId('description-translator-0-last').fill('Тезкин');
      await expect(
        page.getByTestId('description-translator-0-lookup-item-short-desc-805'),
      ).toHaveText(' (переводчик с английского)', { timeout: 4000 });
      await page.getByTestId('description-translator-0-lookup-close').click();

      await page.getByTestId('description-role-add').click();
      const roleSelect = page.getByTestId('description-role-0-role');
      const roleLast = page.getByTestId('description-role-0-last');
      const otherRoles: Array<[string, number, string]> = [
        ['illustrator', 804, ' (художник (США))'],
        ['editor', 804, ' (художник (США))'],
        ['compiler', 806, ' (составитель антологий)'],
        ['designer', 807, ' (дизайнер обложек)'],
        ['commentator', 808, ' (литературовед)'],
        ['aboutTheAuthor', 809, ' (биограф XX века)'],
      ];
      for (const [uiRole, expectedId, expectedText] of otherRoles) {
        await roleSelect.focus();
        await roleSelect.selectOption(uiRole);
        if ((await roleLast.inputValue()) === 'Тезкин') {
          await roleLast.click();
        } else {
          await roleLast.fill('Тезкин');
        }
        await expect(
          page.getByTestId(`description-role-0-lookup-item-short-desc-${expectedId}`),
        ).toHaveText(expectedText, { timeout: 4000 });
        await page.getByTestId('description-role-0-lookup-close').click();
      }
      await roleLast.click();
      await expect(page.getByTestId('description-role-0-lookup-dropdown')).toBeVisible({
        timeout: 4000,
      });
      await roleSelect.selectOption('illustrator');
      await expect(page.getByTestId('description-role-0-lookup-dropdown')).toHaveCount(0);

      // 7. Multi-page Next/Previous pagination ('Листанов': 2 authors + 33 illustrators with short descriptions).
      await page.getByTestId('description-author-0-first').fill('');
      await authorLast.fill('Листанов');
      await expect(page.getByTestId('description-author-0-lookup-dropdown')).toBeVisible({
        timeout: 4000,
      });
      await expect(
        page.getByTestId('description-author-0-lookup-list').locator('[role="option"]'),
      ).toHaveCount(30);
      await expect(page.getByTestId('description-author-0-lookup-item-short-desc-831')).toHaveText(
        ' (описание #01)',
      );
      await page.getByTestId('description-author-0-lookup-next').click();
      await expect(page.getByTestId('description-author-0-lookup-page')).toContainText('2');
      await expect(
        page.getByTestId('description-author-0-lookup-list').locator('[role="option"]'),
      ).toHaveCount(5);
      await expect(page.getByTestId('description-author-0-lookup-item-short-desc-861')).toHaveText(
        ' (описание #31)',
      );
      await page.getByTestId('description-author-0-lookup-prev').click();
      await expect(page.getByTestId('description-author-0-lookup-page')).toContainText('1');
      await expect(
        page.getByTestId('description-author-0-lookup-list').locator('[role="option"]'),
      ).toHaveCount(30);
      await expect(page.getByTestId('description-author-0-lookup-item-short-desc-831')).toHaveText(
        ' (описание #01)',
      );

      // 8. Legacy server fallback omitting shortDescription (both grouped & flat modes).
      mock.setOmitPersonShortDescription(true);
      await authorLast.fill('Тезкин');
      await expect(page.getByTestId('description-author-0-lookup-dropdown')).toBeVisible({
        timeout: 4000,
      });
      await expect(
        page
          .getByTestId('description-author-0-lookup-dropdown')
          .locator('.mfbe-ml-item-short-desc'),
      ).toHaveCount(0);
      mock.setLegacyFlatPersonSearch(true);
      await authorLast.fill('Тезки');
      await expect(page.getByTestId('description-author-0-lookup-dropdown')).toBeVisible({
        timeout: 4000,
      });
      await expect(
        page
          .getByTestId('description-author-0-lookup-dropdown')
          .locator('.mfbe-ml-item-short-desc'),
      ).toHaveCount(0);
      await page.getByTestId('description-author-0-lookup-item-801').click();
      await expect(page.getByTestId('description-author-0-lookup-confirmed')).toContainText('#801');
    } finally {
      await core
        .rpc('settings.set', { patch: { view: { theme: 'system', uiLanguage: 'en' } } })
        .catch(() => {});
      await mock.stop();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('Feature 032: adopts Lookup v2 series/publisher disambiguation, normalized search, and uniform Page X of Y paging across Light/Dark themes and en/ru/uk', async ({
    page,
    core,
  }) => {
    test.skip(!core.hasCore, 'requires real mfbe-core binary');
    const mock = new MockMaximaLookupServer();
    mock.setValidToken(VALID_TOKEN);
    const baseUrl = await mock.start();
    const tmp = mkdtempSync(path.join(tmpdir(), 'mfbe-ml-032-'));

    try {
      await page.goto(core.baseURL);
      await waitForStartupDocument(page);
      await enableMaximaIntegration(page, baseUrl, VALID_TOKEN);
      await showDescription(page);

      // Pick confirmed author #101 (Толстой Лев Николаевич) so Author Series tabs activate.
      const authorLast = page.getByTestId('description-author-0-last');
      await authorLast.fill('Толстой');
      await expect(page.getByTestId('description-author-0-lookup-item-101')).toBeVisible({
        timeout: 4000,
      });
      await page.getByTestId('description-author-0-lookup-item-101').click();
      await expect(page.getByTestId('description-author-0-lookup-confirmed')).toContainText('#101');

      // 1. US1: Author Series single-bracket disambiguation (authors + [note] + overflow + clickable root->parent ancestors + 0 books).
      await page.getByTestId('description-sequence-add').click();
      const seqInput = page.getByTestId('description-sequence-0-name');
      await seqInput.fill('Войны клонов');
      await expect(page.getByTestId('description-sequence-0-lookup-dropdown')).toBeVisible({
        timeout: 4000,
      });
      // Single-page result hides pager while Close remains visible (US3).
      await expect(page.getByTestId('description-sequence-0-lookup-page')).toHaveCount(0);
      await expect(page.getByTestId('description-sequence-0-lookup-close')).toBeVisible();

      const hint3103 = page.getByTestId('description-sequence-0-lookup-item-hint-3103');
      await expect(hint3103).toContainText('писатель-фантаст');
      await expect(hint3103).toContainText('[писатель-фантаст]');
      await expect(hint3103).toContainText('and 2 more');
      await expect(hint3103).toContainText(
        'Subseries in Звёздные войны. Приключения → Звездные войны: становление Империи',
      );
      await expect(page.getByTestId('description-sequence-0-lookup-item-hint-3104')).toHaveText(
        ' (0 books)',
      );

      // Clicking embedded author and ancestor links opens external browser without selecting or collapsing dropdown.
      const beforeLinks = (await core.rpc<string[]>('test.openedUrls')).length;
      await page.getByTestId('description-sequence-0-lookup-item-3103-author-801').click();
      await page.getByTestId('description-sequence-0-lookup-item-3103-ancestor-3101').click();
      await expect
        .poll(async () => (await core.rpc<string[]>('test.openedUrls')).slice(beforeLinks))
        .toEqual(
          expect.arrayContaining([
            `${baseUrl}/index.php?option=com_maxlib&view=maxlibbookslist&layout=author&id=801`,
            `${baseUrl}/index.php?option=com_maxlib&view=maxlibseries&id=3101`,
          ]),
        );
      await expect(page.getByTestId('description-sequence-0-lookup-dropdown')).toBeVisible();
      await expect(seqInput).toHaveValue('Войны клонов');

      // Live language switching (ru -> uk -> en) updates 0 books, and N more, and Subseries in live.
      await core.rpc('settings.set', { patch: { view: { uiLanguage: 'ru' } } });
      await expect(hint3103).toContainText('и ещё 2; Подсерия в серии');
      await expect(page.getByTestId('description-sequence-0-lookup-item-hint-3104')).toHaveText(
        ' (0 книг)',
      );
      await core.rpc('settings.set', { patch: { view: { uiLanguage: 'uk' } } });
      await expect(hint3103).toContainText('і ще 2; Підсерія в');
      await expect(page.getByTestId('description-sequence-0-lookup-item-hint-3104')).toHaveText(
        ' (0 книг)',
      );
      await core.rpc('settings.set', { patch: { view: { uiLanguage: 'en' } } });
      await expect(hint3103).toContainText('and 2 more; Subseries in');

      // Picking disambiguated Author Series writes ONLY clean name, binds mlseriesid, moves focus to number, and supports 1-step Undo/Redo.
      await page.getByTestId('description-sequence-0-lookup-item-3103').click();
      await expect(seqInput).toHaveValue('Войны клонов');
      await expect(page.getByTestId('description-sequence-0-lookup-confirmed')).toContainText(
        '#3103',
      );
      await expect(page.getByTestId('description-sequence-0-number')).toBeFocused();
      await openMenu(page, 'edit', 'undo');
      await expect(page.getByTestId('description-sequence-0-lookup-confirmed')).toHaveCount(0);
      await openMenu(page, 'edit', 'redo');
      await expect(page.getByTestId('description-sequence-0-lookup-confirmed')).toContainText(
        '#3103',
      );

      // 2. US2: Publisher shortDescription (search + blur disambiguation, dropdown-only) & Publisher Series disambiguation.
      const pubInput = page.getByTestId('description-publish-publisher');
      await pubInput.fill('Прогресс');
      await expect(
        page.getByTestId('description-publish-publisher-lookup-item-short-desc-410'),
      ).toHaveText(' (Москва)', { timeout: 4000 });
      await expect(
        page.getByTestId('description-publish-publisher-lookup-item-short-desc-411'),
      ).toHaveText(' (Киев)');
      await expect(
        page.getByTestId('description-publish-publisher-lookup-item-short-desc-412'),
      ).toHaveCount(0);

      // Trigger exact-name blur disambiguation on 'Прогресс' -> shows notes, hides pager, clicking note fills clean name only.
      await page.getByTestId('description-book-title').click();
      await expect(
        page.getByTestId('description-publish-publisher-lookup-disambiguation'),
      ).toBeVisible({ timeout: 4000 });
      await expect(page.getByTestId('description-publish-publisher-lookup-page')).toHaveCount(0);
      await page.getByTestId('description-publish-publisher-lookup-item-short-desc-410').click();
      await expect(pubInput).toHaveValue('Прогресс');
      await expect(
        page.getByTestId('description-publish-publisher-lookup-confirmed'),
      ).toContainText('#410');
      await expect(page.getByTestId('description-publish-info-form')).not.toContainText('Москва');

      // Publisher Series: duplicate linked ([note]), duplicate legacy (?), duplicate unset (0 books), XSS escaped, non-duplicate Publisher: tail.
      await page.getByTestId('description-publish-sequence-add').click();
      const psInput = page.getByTestId('description-publish-sequence-0-name');
      await psInput.fill('Ужастики');
      await expect(
        page.getByTestId('description-publish-sequence-0-lookup-item-hint-5101'),
      ).toHaveText(' (Прогресс [Москва] | АСТ)', { timeout: 4000 });
      await expect(
        page.getByTestId('description-publish-sequence-0-lookup-item-hint-5102'),
      ).toHaveText(' (АСТ <script>x</script>?, 0 books)');
      await expect(
        page.getByTestId('description-publish-sequence-0-lookup-dropdown').locator('script'),
      ).toHaveCount(0);
      await expect(
        page.getByTestId('description-publish-sequence-0-lookup-item-hint-5103'),
      ).toHaveText(' (0 books)');
      // Redundant second-line subtitle omitted on duplicate publisher series.
      await expect(
        page
          .getByTestId('description-publish-sequence-0-lookup-item-5101')
          .locator('.mfbe-ml-item-subtitle'),
      ).toHaveCount(0);

      // Clicking linked publisher opens external browser without picking or dismissing dropdown.
      const beforePubLinks = (await core.rpc<string[]>('test.openedUrls')).length;
      await page
        .getByTestId('description-publish-sequence-0-lookup-item-5101-publisher-410')
        .click();
      await expect
        .poll(async () => (await core.rpc<string[]>('test.openedUrls')).slice(beforePubLinks))
        .toContain(`${baseUrl}/index.php?option=com_maxlib&view=maxlibpublisher&id=410`);
      await expect(
        page.getByTestId('description-publish-sequence-0-lookup-dropdown'),
      ).toBeVisible();

      // Pick 'Ужастики' -> clean name only.
      await page.getByTestId('description-publish-sequence-0-lookup-item-5101').click();
      await expect(psInput).toHaveValue('Ужастики');

      // Non-duplicate Publisher Series: site-aligned Publisher: prefix with clickable link (note) and legacy ?.
      await psInput.fill('РедкаяСерия');
      await expect(
        page.getByTestId('description-publish-sequence-0-lookup-item-hint-5104'),
      ).toHaveText(' (0 books)', { timeout: 4000 });
      await expect(
        page
          .getByTestId('description-publish-sequence-0-lookup-item-5104')
          .locator('.mfbe-ml-item-subtitle'),
      ).toHaveText('Publisher: Прогресс (Москва)');

      await psInput.fill('НаследиеСерия');
      await expect(
        page
          .getByTestId('description-publish-sequence-0-lookup-item-5105')
          .locator('.mfbe-ml-item-subtitle'),
      ).toHaveText('Publisher: Росмэн?', { timeout: 4000 });

      // Non-duplicate explicit unset Publisher Series omits both inline hint and Publisher: subtitle.
      await psInput.fill('БезИздателяСерия');
      await expect(page.getByTestId('description-publish-sequence-0-lookup-item-5106')).toBeVisible(
        { timeout: 4000 },
      );
      await expect(
        page.getByTestId('description-publish-sequence-0-lookup-item-hint-5106'),
      ).toHaveCount(0);
      await expect(
        page
          .getByTestId('description-publish-sequence-0-lookup-item-5106')
          .locator('.mfbe-ml-item-subtitle'),
      ).toHaveCount(0);
      await page.getByTestId('description-publish-sequence-0-lookup-close').click();

      // Save FB2 while Прогресс (#410) and Войны клонов (#3103) are confirmed; verify zero disambiguation text leaked into XML.
      const savedPath = path.join(tmp, 'clean-032.fb2');
      const xml = await saveAsViaDialog(core, page, savedPath);
      expect(xml).toContain('name="Войны клонов"');
      expect(xml).toContain('<publisher>Прогресс</publisher>');
      expect(xml).not.toContain('Москва');
      expect(xml).not.toContain('писатель-фантаст');
      expect(xml).not.toContain('Subseries');
      expect(xml).not.toContain('0 books');

      // Publisher Series exact-name blur disambiguation (switch publisher away from Прогресс so 3 exact matches open disambiguation).
      await pubInput.fill('');
      await psInput.fill('Ужастики');
      await page.getByTestId('description-book-title').click();
      await expect(
        page.getByTestId('description-publish-sequence-0-lookup-disambiguation'),
      ).toBeVisible({ timeout: 4000 });
      await expect(page.getByTestId('description-publish-sequence-0-lookup-page')).toHaveCount(0);
      await expect(
        page.getByTestId('description-publish-sequence-0-lookup-item-hint-5101'),
      ).toHaveText(' (Прогресс [Москва] | АСТ)');
      await expect(
        page.getByTestId('description-publish-sequence-0-lookup-item-hint-5102'),
      ).toHaveText(' (АСТ <script>x</script>?, 0 books)');
      await expect(
        page.getByTestId('description-publish-sequence-0-lookup-item-hint-5103'),
      ).toHaveText(' (0 books)');
      await page.getByTestId('description-publish-sequence-0-lookup-item-5101').click();
      await expect(psInput).toHaveValue('Ужастики');

      // 3. US3: Uniform Page X of Y pagination (62 items = 3 pages, exact-30 hides pager, tab switch resets).
      // 62-item Author Series (while author #101 is bound): Page 1 of 3 on All -> Authors' series tab hides pager (5 items).
      await seqInput.fill('СерияЛистание');
      await expect(page.getByTestId('description-sequence-0-lookup-page')).toHaveText(
        'Page 1 of 3',
        { timeout: 4000 },
      );
      await page.getByTestId('description-sequence-0-lookup-tab-authors').click();
      await expect(page.getByTestId('description-sequence-0-lookup-page')).toHaveCount(0);
      await expect(
        page.getByTestId('description-sequence-0-lookup-list').locator('[role="option"]'),
      ).toHaveCount(5);
      await page.getByTestId('description-sequence-0-lookup-close').click();

      // Exact-30 Persons hides pager completely (clear firstName from author #101 first).
      await page.getByTestId('description-author-0-first').fill('');
      await authorLast.fill('Точнотридцатов');
      await expect(page.getByTestId('description-author-0-lookup-dropdown')).toBeVisible({
        timeout: 4000,
      });
      await expect(
        page.getByTestId('description-author-0-lookup-list').locator('[role="option"]'),
      ).toHaveCount(30);
      await expect(page.getByTestId('description-author-0-lookup-page')).toHaveCount(0);
      await expect(page.getByTestId('description-author-0-lookup-close')).toBeVisible();

      // 62-item Persons -> Page 1 of 3 -> Page 2 of 3 -> Page 3 of 3 (Next disabled on page 3).
      await authorLast.fill('Шестьдесятдвов');
      await expect(page.getByTestId('description-author-0-lookup-page')).toHaveText('Page 1 of 3', {
        timeout: 4000,
      });
      await expect(page.getByTestId('description-author-0-lookup-prev')).toBeDisabled();
      await page.getByTestId('description-author-0-lookup-next').click();
      await expect(page.getByTestId('description-author-0-lookup-page')).toHaveText('Page 2 of 3');
      await page.getByTestId('description-author-0-lookup-next').click();
      await expect(page.getByTestId('description-author-0-lookup-page')).toHaveText('Page 3 of 3');
      await expect(
        page.getByTestId('description-author-0-lookup-list').locator('[role="option"]'),
      ).toHaveCount(2);
      await expect(page.getByTestId('description-author-0-lookup-next')).toBeDisabled();
      await page.getByTestId('description-author-0-lookup-close').click();

      // Exact-30 Publisher hides pager; 62-item Publisher shows Page 1 of 3; Publisher Series 62-item -> By publisher hides pager.
      await pubInput.fill('ИздатТочно30');
      await expect(page.getByTestId('description-publish-publisher-lookup-dropdown')).toBeVisible({
        timeout: 4000,
      });
      await expect(page.getByTestId('description-publish-publisher-lookup-page')).toHaveCount(0);
      await pubInput.fill('ИздатЛистание');
      await expect(page.getByTestId('description-publish-publisher-lookup-page')).toHaveText(
        'Page 1 of 3',
        { timeout: 4000 },
      );
      await page.getByTestId('description-publish-publisher-lookup-close').click();

      // Pick АСТ (#401) and verify 62-item Publisher Series resets from Page 1 of 3 to hidden pager on By publisher tab.
      await pubInput.fill('АСТ');
      await expect(page.getByTestId('description-publish-publisher-lookup-item-401')).toBeVisible({
        timeout: 4000,
      });
      await page.getByTestId('description-publish-publisher-lookup-item-401').click();
      await psInput.fill('ИздСерияЛист');
      await expect(page.getByTestId('description-publish-sequence-0-lookup-page')).toHaveText(
        'Page 1 of 3',
        { timeout: 4000 },
      );
      await page.getByTestId('description-publish-sequence-0-lookup-tab-publisher').click();
      await expect(page.getByTestId('description-publish-sequence-0-lookup-page')).toHaveCount(0);
      await expect(
        page.getByTestId('description-publish-sequence-0-lookup-list').locator('[role="option"]'),
      ).toHaveCount(4);
      await page.getByTestId('description-publish-sequence-0-lookup-close').click();

      // 4. US4: Punctuation-tolerant normalized search + exact blur + Dark theme legibility & no horizontal overflow.
      await pubInput.fill('HarperCollins');
      await expect(page.getByTestId('description-publish-publisher-lookup-item-413')).toBeVisible({
        timeout: 4000,
      });
      await expect(
        page.getByTestId('description-publish-publisher-lookup-item-short-desc-413'),
      ).toHaveText(' (UK & US <script>alert(1)</script>)');
      // Blurring 'HarperCollins' does NOT auto-confirm 'Harper-Collins' (exact-only blur validation).
      await page.getByTestId('description-book-title').click();
      await expect(page.getByTestId('description-publish-publisher-lookup-confirmed')).toHaveCount(
        0,
      );

      // Normalized Author Series queries: STALKER, Я - вор, and punctuation-only ---.
      await seqInput.fill('STALKER');
      await expect(page.getByTestId('description-sequence-0-lookup-item-3107')).toBeVisible({
        timeout: 4000,
      });
      await seqInput.fill('Я - вор');
      await expect(page.getByTestId('description-sequence-0-lookup-item-3108')).toBeVisible({
        timeout: 4000,
      });
      await seqInput.fill('---');
      await expect(page.getByTestId('description-sequence-0-lookup-item-3112')).toBeVisible({
        timeout: 4000,
      });

      // Light & Dark theme wrapping and WCAG 2.1 AA (>= 4.5:1) contrast checks across resting, hovered,
      // and active states for inline hints, inline notes, inline links, and Publisher: subtitles (SC-004, FR-011).
      const measureRowContrasts = async (
        dropdownTestId: string,
        rowTestId: string,
        selectors: string[],
        siteLinkTestId?: string,
      ) =>
        page.getByTestId(dropdownTestId).evaluate(
          (dropdown, { rowId, sels, siteId }) => {
            const win = dropdown.ownerDocument.defaultView!;
            const parseRgba = (color: string) => {
              const m = color.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([0-9.]+))?\)/);
              if (!m) return [0, 0, 0, 1];
              return [
                Number(m[1]),
                Number(m[2]),
                Number(m[3]),
                m[4] === undefined ? 1 : Number(m[4]),
              ];
            };
            const blend = (fg: number[], bg: number[]) => {
              const a = fg[3]!;
              return [
                fg[0]! * a + bg[0]! * (1 - a),
                fg[1]! * a + bg[1]! * (1 - a),
                fg[2]! * a + bg[2]! * (1 - a),
                1,
              ];
            };
            const lum = (rgb: number[]) => {
              const c = rgb.slice(0, 3).map((v) => {
                const s = v / 255;
                return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
              });
              return 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!;
            };
            const ratio = (a: number[], b: number[]) => {
              const l1 = lum(a);
              const l2 = lum(b);
              return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
            };
            const bodyBg = parseRgba(
              win.getComputedStyle(dropdown.ownerDocument.body).backgroundColor,
            );
            const dropBg = blend(parseRgba(win.getComputedStyle(dropdown).backgroundColor), bodyBg);
            const row = dropdown.querySelector(`[data-testid="${rowId}"]`)!;
            const rowBg = blend(parseRgba(win.getComputedStyle(row).backgroundColor), dropBg);
            const contrasts: Record<string, number> = {};
            for (const sel of sels) {
              const el = row.querySelector(sel);
              if (!el) {
                contrasts[sel] = 0;
                continue;
              }
              let effectiveOpacity = 1;
              let cur: typeof el | null = el;
              while (cur && cur !== dropdown) {
                const op = Number(win.getComputedStyle(cur).opacity);
                if (Number.isFinite(op)) effectiveOpacity *= op;
                cur = cur.parentElement;
              }
              const rawFg = parseRgba(win.getComputedStyle(el).color);
              const fg = blend(
                [rawFg[0]!, rawFg[1]!, rawFg[2]!, rawFg[3]! * effectiveOpacity],
                rowBg,
              );
              contrasts[sel] = ratio(fg, rowBg);
            }
            const list = dropdown.querySelector('.mfbe-ml-dropdown-list');
            const dRect = dropdown.getBoundingClientRect();
            const siteEl = siteId ? dropdown.querySelector(`[data-testid="${siteId}"]`) : null;
            const lRect = siteEl?.getBoundingClientRect();
            return {
              hasHorizontalOverflow: list ? list.scrollWidth > list.clientWidth + 1 : true,
              siteInsideDropdown: siteId
                ? Boolean(lRect && lRect.right <= dRect.right + 1 && lRect.width > 0)
                : true,
              scriptCount: dropdown.querySelectorAll('script').length,
              contrasts,
            };
          },
          { rowId: rowTestId, sels: selectors, siteId: siteLinkTestId ?? null },
        );

      const checkThemeContrastAndLayout = async (theme: 'light' | 'dark') => {
        await core.rpc('settings.set', { patch: { view: { theme } } });

        // Author Series: #3109 (active idx 0) and #3111 (resting idx 1 -> hovered+active).
        await seqInput.fill('ОпаснаяСерия');
        const asRow3109 = page.getByTestId('description-sequence-0-lookup-item-3109');
        const asRow3111 = page.getByTestId('description-sequence-0-lookup-item-3111');
        await expect(asRow3109).toBeVisible({ timeout: 4000 });
        await expect(asRow3111).toBeVisible({ timeout: 4000 });
        await expect(asRow3109).toHaveAttribute('aria-selected', 'true');
        await expect(asRow3111).toHaveAttribute('aria-selected', 'false');

        const asSelectors = [
          '.mfbe-ml-item-inline-hint',
          '.mfbe-ml-inline-note',
          '.mfbe-ml-inline-link',
        ];
        const asActive3109 = await measureRowContrasts(
          'description-sequence-0-lookup-dropdown',
          'description-sequence-0-lookup-item-3109',
          asSelectors,
          'description-sequence-0-lookup-item-link-3109',
        );
        expect(asActive3109.hasHorizontalOverflow).toBe(false);
        expect(asActive3109.siteInsideDropdown).toBe(true);
        expect(asActive3109.scriptCount).toBe(0);
        for (const sel of asSelectors) {
          expect(asActive3109.contrasts[sel]).toBeGreaterThanOrEqual(4.5);
        }

        const asResting3111 = await measureRowContrasts(
          'description-sequence-0-lookup-dropdown',
          'description-sequence-0-lookup-item-3111',
          asSelectors,
        );
        for (const sel of asSelectors) {
          expect(asResting3111.contrasts[sel]).toBeGreaterThanOrEqual(4.5);
        }

        await asRow3111.hover();
        await expect(asRow3111).toHaveAttribute('aria-selected', 'true');
        await expect(asRow3109).toHaveAttribute('aria-selected', 'false');
        const asHovered3111 = await measureRowContrasts(
          'description-sequence-0-lookup-dropdown',
          'description-sequence-0-lookup-item-3111',
          asSelectors,
        );
        const asResting3109 = await measureRowContrasts(
          'description-sequence-0-lookup-dropdown',
          'description-sequence-0-lookup-item-3109',
          asSelectors,
        );
        for (const sel of asSelectors) {
          expect(asHovered3111.contrasts[sel]).toBeGreaterThanOrEqual(4.5);
          expect(asResting3109.contrasts[sel]).toBeGreaterThanOrEqual(4.5);
        }
        await page.getByTestId('description-sequence-0-lookup-close').click();

        // Publisher Series (duplicate multi-row): #5101 (active -> resting) and #5102 (resting -> hovered+active).
        await psInput.fill('Ужастики');
        const psRow5101 = page.getByTestId('description-publish-sequence-0-lookup-item-5101');
        const psRow5102 = page.getByTestId('description-publish-sequence-0-lookup-item-5102');
        await expect(psRow5101).toBeVisible({ timeout: 4000 });
        await expect(psRow5102).toBeVisible({ timeout: 4000 });
        await expect(psRow5101).toHaveAttribute('aria-selected', 'true');
        await expect(psRow5102).toHaveAttribute('aria-selected', 'false');

        const psDupActive5101 = await measureRowContrasts(
          'description-publish-sequence-0-lookup-dropdown',
          'description-publish-sequence-0-lookup-item-5101',
          asSelectors,
        );
        for (const sel of asSelectors) {
          expect(psDupActive5101.contrasts[sel]).toBeGreaterThanOrEqual(4.5);
        }
        const psDupResting5102 = await measureRowContrasts(
          'description-publish-sequence-0-lookup-dropdown',
          'description-publish-sequence-0-lookup-item-5102',
          ['.mfbe-ml-item-inline-hint'],
        );
        expect(psDupResting5102.contrasts['.mfbe-ml-item-inline-hint']).toBeGreaterThanOrEqual(4.5);

        await psRow5102.hover();
        await expect(psRow5102).toHaveAttribute('aria-selected', 'true');
        await expect(psRow5101).toHaveAttribute('aria-selected', 'false');
        const psDupHovered5102 = await measureRowContrasts(
          'description-publish-sequence-0-lookup-dropdown',
          'description-publish-sequence-0-lookup-item-5102',
          ['.mfbe-ml-item-inline-hint'],
        );
        expect(psDupHovered5102.contrasts['.mfbe-ml-item-inline-hint']).toBeGreaterThanOrEqual(4.5);
        const psDupResting5101 = await measureRowContrasts(
          'description-publish-sequence-0-lookup-dropdown',
          'description-publish-sequence-0-lookup-item-5101',
          asSelectors,
        );
        for (const sel of asSelectors) {
          expect(psDupResting5101.contrasts[sel]).toBeGreaterThanOrEqual(4.5);
        }
        await page.getByTestId('description-publish-sequence-0-lookup-close').click();

        // Publisher Series (non-duplicate multi-row): #502 (active -> resting, legacy Publisher: subtitle)
        // and #501 (resting -> hovered+active, linked Publisher: subtitle + inline link).
        await psInput.fill('классика');
        const psRow502 = page.getByTestId('description-publish-sequence-0-lookup-item-502');
        const psRow501 = page.getByTestId('description-publish-sequence-0-lookup-item-501');
        await expect(psRow502).toBeVisible({ timeout: 4000 });
        await expect(psRow501).toBeVisible({ timeout: 4000 });
        await expect(psRow502).toHaveAttribute('aria-selected', 'true');
        await expect(psRow501).toHaveAttribute('aria-selected', 'false');

        const psActive502 = await measureRowContrasts(
          'description-publish-sequence-0-lookup-dropdown',
          'description-publish-sequence-0-lookup-item-502',
          ['.mfbe-ml-item-subtitle'],
        );
        expect(psActive502.contrasts['.mfbe-ml-item-subtitle']).toBeGreaterThanOrEqual(4.5);
        const psResting501 = await measureRowContrasts(
          'description-publish-sequence-0-lookup-dropdown',
          'description-publish-sequence-0-lookup-item-501',
          ['.mfbe-ml-item-subtitle', '.mfbe-ml-inline-link'],
        );
        expect(psResting501.contrasts['.mfbe-ml-item-subtitle']).toBeGreaterThanOrEqual(4.5);
        expect(psResting501.contrasts['.mfbe-ml-inline-link']).toBeGreaterThanOrEqual(4.5);

        await psRow501.hover();
        await expect(psRow501).toHaveAttribute('aria-selected', 'true');
        await expect(psRow502).toHaveAttribute('aria-selected', 'false');
        const psHovered501 = await measureRowContrasts(
          'description-publish-sequence-0-lookup-dropdown',
          'description-publish-sequence-0-lookup-item-501',
          ['.mfbe-ml-item-subtitle', '.mfbe-ml-inline-link'],
        );
        expect(psHovered501.contrasts['.mfbe-ml-item-subtitle']).toBeGreaterThanOrEqual(4.5);
        expect(psHovered501.contrasts['.mfbe-ml-inline-link']).toBeGreaterThanOrEqual(4.5);
        const psResting502 = await measureRowContrasts(
          'description-publish-sequence-0-lookup-dropdown',
          'description-publish-sequence-0-lookup-item-502',
          ['.mfbe-ml-item-subtitle'],
        );
        expect(psResting502.contrasts['.mfbe-ml-item-subtitle']).toBeGreaterThanOrEqual(4.5);
        await page.getByTestId('description-publish-sequence-0-lookup-close').click();

        // Publisher Series (non-duplicate with 0 books inline hint + Publisher: linked note): #5104 active & hovered.
        await psInput.fill('РедкаяСерия');
        const psRow5104 = page.getByTestId('description-publish-sequence-0-lookup-item-5104');
        await expect(psRow5104).toBeVisible({ timeout: 4000 });
        const ps5104Selectors = [
          '.mfbe-ml-item-inline-hint',
          '.mfbe-ml-item-subtitle',
          '.mfbe-ml-inline-note',
          '.mfbe-ml-inline-link',
        ];
        const psActive5104 = await measureRowContrasts(
          'description-publish-sequence-0-lookup-dropdown',
          'description-publish-sequence-0-lookup-item-5104',
          ps5104Selectors,
        );
        expect(psActive5104.hasHorizontalOverflow).toBe(false);
        for (const sel of ps5104Selectors) {
          expect(psActive5104.contrasts[sel]).toBeGreaterThanOrEqual(4.5);
        }
        await psRow5104.hover();
        const psHovered5104 = await measureRowContrasts(
          'description-publish-sequence-0-lookup-dropdown',
          'description-publish-sequence-0-lookup-item-5104',
          ps5104Selectors,
        );
        for (const sel of ps5104Selectors) {
          expect(psHovered5104.contrasts[sel]).toBeGreaterThanOrEqual(4.5);
        }
        await page.getByTestId('description-publish-sequence-0-lookup-close').click();
      };

      await checkThemeContrastAndLayout('light');
      await checkThemeContrastAndLayout('dark');

      // 5. Legacy Lookup v2 server fallback (omitting all Feature 032 fields).
      mock.setLegacyV2Mode(true);
      await seqInput.fill('СерияЛистание');
      await expect(page.getByTestId('description-sequence-0-lookup-page')).toHaveText('Page 1', {
        timeout: 4000,
      });
      await seqInput.fill('Войны клонов');
      await expect(page.getByTestId('description-sequence-0-lookup-item-hint-3103')).toHaveText(
        ' (Subseries in Звездные войны: становление Империи)',
        { timeout: 4000 },
      );
      await page.getByTestId('description-sequence-0-lookup-close').click();
    } finally {
      await core
        .rpc('settings.set', { patch: { view: { theme: 'system', uiLanguage: 'en' } } })
        .catch(() => {});
      await mock.stop();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
