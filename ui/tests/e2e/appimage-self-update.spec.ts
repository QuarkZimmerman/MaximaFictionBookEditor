/**
 * Feature 029 (T055; US6, FR-012 to FR-015): Headless Playwright E2E test for explicit Linux
 * AppImage self-update against a local loopback HTTP release server.
 *
 * Verifies:
 * 1. Zero download requests occur before clicking Update Now.
 * 2. Unsaved-changes Cancel aborts cleanly BEFORE any AppImage download begins.
 * 3. Checksum mismatch (1147) shows localized error + Open Release Page fallback and leaves
 *    the existing AppImage file untouched with zero leftover `.tmp` files.
 * 4. Read-only AppImage shows the read-only explanation dialog with Open Release Page / Later.
 * 5. Valid AppImage update downloads SHA256SUMS + `.AppImage`, verifies SHA-256, replaces the
 *    target file atomically with mode `0755`, and invokes `app.restart({ reopen })` recorded in
 *    `test.restartRequests`.
 */

import { createHash } from 'node:crypto';
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { expect, test, waitForStartupDocument } from './fixtures/core';

interface MockReleaseServer {
  baseUrl: string;
  requests: string[];
  close(): Promise<void>;
}

async function startMockReleaseServer(
  routes: Record<string, { status: number; body: Buffer | string; contentType?: string }>,
): Promise<MockReleaseServer> {
  const requests: string[] = [];
  const server: Server = createServer((req, res) => {
    const urlPath = req.url ?? '/';
    requests.push(urlPath);
    const hit = routes[urlPath];
    if (!hit) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('not found');
      return;
    }
    const buf = typeof hit.body === 'string' ? Buffer.from(hit.body, 'utf8') : hit.body;
    res.writeHead(hit.status, {
      'Content-Type': hit.contentType ?? 'application/octet-stream',
      'Content-Length': String(buf.length),
    });
    res.end(buf);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test.describe('Feature 029 US6 — Linux AppImage Self-Update', () => {
  test.beforeEach(async ({ core }) => {
    test.skip(!core.hasCore, 'needs mfbe-core (MFBE_CORE_BIN)');
  });

  test('explicit user-confirmed update, unsaved-changes guard, checksum safety, read-only notice, and atomic replace + restart', async ({
    core,
    page,
  }) => {
    test.setTimeout(90_000);
    const tmp = mkdtempSync(path.join(tmpdir(), 'mfbe-029-appimage-e2e-'));
    const mockAppImage = path.join(tmp, 'MaximaFictionBookEditor-x86_64.AppImage');
    const savedBook = path.join(tmp, 'reopen-book.fb2');
    const originalBytes = Buffer.from('OLD-APPIMAGE-BINARY-V0.0.18');
    const newBytes = Buffer.alloc(128 * 1024, 0x42);
    const newSha = createHash('sha256').update(newBytes).digest('hex');
    const assetName = 'MaximaFictionBookEditor-99.0.0-x86_64.AppImage';

    writeFileSync(mockAppImage, originalBytes, { mode: 0o755 });
    writeFileSync(
      savedBook,
      `<?xml version="1.0" encoding="utf-8"?>
<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0">
  <description>
    <title-info>
      <genre>prose_classic</genre>
      <author><first-name>Test</first-name><last-name>Author</last-name></author>
      <book-title>Reopen Test</book-title>
      <lang>en</lang>
    </title-info>
    <document-info>
      <author><nickname>tester</nickname></author>
      <date value="2026-12-26">2026-12-26</date>
      <id>appimage-reopen-test-1</id>
      <version>1.0</version>
    </document-info>
  </description>
  <body>
    <section><p>Initial paragraph.</p></section>
  </body>
</FictionBook>
`,
      'utf8',
    );

    const server = await startMockReleaseServer({
      '/SHA256SUMS': {
        status: 200,
        body: `${newSha}  ${assetName}\n`,
        contentType: 'text/plain; charset=utf-8',
      },
      '/good.AppImage': { status: 200, body: newBytes },
      '/corrupt.AppImage': { status: 200, body: Buffer.from('CORRUPT-PAYLOAD') },
    });

    const releaseUrl =
      'https://github.com/QuarkZimmerman/MaximaFictionBookEditor/releases/tag/v99.0.0';

    try {
      await core.rpc('test.setAppImageConfig', {
        active: true,
        path: mockAppImage,
        writable: true,
        arch: 'x86_64',
        allowLoopbackHttp: true,
      });

      await core.openApp(page);
      await waitForStartupDocument(page);

      // Open our valid saved FB2 document so we can verify `reopen` on restart AND unsaved-changes guard.
      await core.enqueueDialog('dialog.openFile', { paths: [savedBook] });
      await page.getByTestId('menu-file').click();
      await page.getByTestId('menu-file-open').click();
      await expect(page.getByTestId('body-view')).toContainText('Initial paragraph.', {
        timeout: 15_000,
      });

      // Dirty the document by typing in the Body editor.
      const bodyView = page.getByTestId('body-view').locator('[contenteditable="true"]').first();
      await bodyView.click();
      await page.keyboard.type('Unsaved edit before update ');
      await expect(page.getByTestId('body-view')).toContainText('Unsaved edit before update');

      // 1. Check for new version -> 3-button AppImage prompt, 0 downloads before click!
      await core.rpc('test.enqueueRelease', {
        result: {
          tag: 'v99.0.0',
          version: '99.0.0',
          url: releaseUrl,
          appImageAsset: {
            name: assetName,
            url: `${server.baseUrl}/good.AppImage`,
            size: newBytes.length,
            arch: 'x86_64',
          },
          sha256SumsUrl: `${server.baseUrl}/SHA256SUMS`,
        },
      });
      await page.getByTestId('menu-help').click();
      await page.getByTestId('menu-help-checkVersion').click();
      const prompt = page.getByTestId('dialog-version-new-appimage');
      await expect(prompt).toBeVisible({ timeout: 15_000 });
      expect(server.requests).toEqual([]);

      // Click Update Now -> unsaved-changes prompt -> click Cancel -> 0 downloads!
      await page.getByTestId('dialog-version-new-appimage-button-yes').click();
      const savePrompt = page.getByTestId('save-changes-prompt');
      await expect(savePrompt).toBeVisible({ timeout: 10_000 });
      await page.getByTestId('save-changes-prompt-button-cancel').click();
      await expect(savePrompt).toBeHidden();
      expect(server.requests).toEqual([]);

      // Save the book cleanly so subsequent update checks proceed past the unsaved-changes guard.
      await page.getByTestId('menu-file').click();
      await page.getByTestId('menu-file-save').click();
      await expect
        .poll(() => readFileSync(savedBook, 'utf8'), { timeout: 10_000 })
        .toContain('Unsaved edit before update');

      // 2. Checksum mismatch -> error dialog + original AppImage untouched + 0 leftover `.tmp` files!
      await core.rpc('test.enqueueRelease', {
        result: {
          tag: 'v99.0.0',
          version: '99.0.0',
          url: releaseUrl,
          appImageAsset: {
            name: assetName,
            url: `${server.baseUrl}/corrupt.AppImage`,
            size: 15,
            arch: 'x86_64',
          },
          sha256SumsUrl: `${server.baseUrl}/SHA256SUMS`,
        },
      });
      await page.getByTestId('menu-help').click();
      await page.getByTestId('menu-help-checkVersion').click();
      await expect(prompt).toBeVisible({ timeout: 15_000 });
      await page.getByTestId('dialog-version-new-appimage-button-yes').click();

      const failDlg = page.getByTestId('dialog-version-update-failed');
      await expect(failDlg).toBeVisible({ timeout: 15_000 });
      await expect(failDlg).toContainText('SHA-256');
      await page.getByTestId('dialog-version-update-failed-button-no').click();
      await expect(failDlg).toBeHidden();
      expect(readFileSync(mockAppImage)).toEqual(originalBytes);
      expect(readdirSync(tmp).filter((f) => f.endsWith('.tmp'))).toEqual([]);

      // 3. Read-only AppImage -> shows read-only notice (no download attempted).
      await core.rpc('test.setAppImageConfig', {
        active: true,
        path: mockAppImage,
        writable: false,
        arch: 'x86_64',
        allowLoopbackHttp: true,
      });
      const reqCountBeforeRo = server.requests.length;
      await core.rpc('test.enqueueRelease', {
        result: {
          tag: 'v99.0.0',
          version: '99.0.0',
          url: releaseUrl,
          appImageAsset: {
            name: assetName,
            url: `${server.baseUrl}/good.AppImage`,
            size: newBytes.length,
            arch: 'x86_64',
          },
          sha256SumsUrl: `${server.baseUrl}/SHA256SUMS`,
        },
      });
      await page.getByTestId('menu-help').click();
      await page.getByTestId('menu-help-checkVersion').click();
      const roDlg = page.getByTestId('dialog-version-new-readonly');
      await expect(roDlg).toBeVisible({ timeout: 15_000 });
      await page.getByTestId('dialog-version-new-readonly-button-no').click();
      await expect(roDlg).toBeHidden();
      expect(server.requests.length).toBe(reqCountBeforeRo);

      // 4. Writable AppImage + valid SHA-256 -> atomic replace + 0755 + app.restart({ reopen })!
      await core.rpc('test.setAppImageConfig', {
        active: true,
        path: mockAppImage,
        writable: true,
        arch: 'x86_64',
        allowLoopbackHttp: true,
      });
      await core.rpc('test.enqueueRelease', {
        result: {
          tag: 'v99.0.0',
          version: '99.0.0',
          url: releaseUrl,
          appImageAsset: {
            name: assetName,
            url: `${server.baseUrl}/good.AppImage`,
            size: newBytes.length,
            arch: 'x86_64',
          },
          sha256SumsUrl: `${server.baseUrl}/SHA256SUMS`,
        },
      });
      await page.getByTestId('menu-help').click();
      await page.getByTestId('menu-help-checkVersion').click();
      await expect(prompt).toBeVisible({ timeout: 15_000 });
      await page.getByTestId('dialog-version-new-appimage-button-yes').click();

      // Wait for atomic replacement and recorded restart request with savedBook as `reopen`.
      await expect
        .poll(
          async () => {
            const restarts = await core.rpc<{ reopen?: string; argv: string[] }[]>(
              'test.restartRequests',
            );
            return restarts.length;
          },
          { timeout: 20_000 },
        )
        .toBeGreaterThanOrEqual(1);

      const restarts = await core.rpc<{ reopen?: string; argv: string[] }>('test.restartRequests');
      const list = Array.isArray(restarts) ? restarts : [];
      expect(list[list.length - 1]?.reopen).toBe(savedBook);
      expect(readFileSync(mockAppImage)).toEqual(newBytes);
      expect(statSync(mockAppImage).mode & 0o777).toBe(0o755);
      expect(readdirSync(tmp).filter((f) => f.endsWith('.tmp'))).toEqual([]);
    } finally {
      await core.rpc('test.setAppImageConfig', { active: false }).catch(() => {});
      await server.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
