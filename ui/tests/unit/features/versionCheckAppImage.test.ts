/**
 * Feature 029 (T054; US6, FR-012 to FR-015): Unit tests for Linux AppImage self-update in
 * `versionCheck.ts`:
 * - Writable AppImage shows 3-button prompt (Update Now / Open Release Page / Later) on BOTH
 *   manual Help > Check for new version AND scheduled startup checks.
 * - Read-only AppImage explains why in-place update is unavailable and offers Open Release Page.
 * - Non-AppImage install falls back to classic 2-button prompt.
 * - Unsaved-changes Cancel aborts BEFORE calling `app.updateAppImage`.
 * - Successful update invokes `app.restart({ reopen })` with saved FB2 or OCR project path.
 * - Failed update (e.g. 1147 checksum mismatch) shows localized error + Open Release Page fallback.
 * - Cancelled update (1090) closes silently with zero error dialog.
 */

import { describe, expect, it, vi } from 'vitest';

import { DialogService } from '@/dialogs/DialogService';
import {
  checkForNewVersion,
  runScheduledCheck,
  type QuietSources,
} from '@/features/help/versionCheck';
import { actions } from '@/model/store';
import { RpcErrorCode, type AppImageStatus, type ReleaseInfo } from '@/rpc/types';

import { fakeRpc, makeContext, rpcError } from './testUtils';
import { defaultSettings } from '../settings/fixtures';

const NOW = new Date('2026-12-26T12:00:00.000Z');

const APPIMAGE_RELEASE: ReleaseInfo = {
  tag: 'v0.0.19',
  version: '0.0.19',
  url: 'https://github.com/QuarkZimmerman/MaximaFictionBookEditor/releases/tag/v0.0.19',
  appImageAsset: {
    name: 'MaximaFictionBookEditor-0.0.19-x86_64.AppImage',
    url: 'https://github.com/QuarkZimmerman/MaximaFictionBookEditor/releases/download/v0.0.19/MaximaFictionBookEditor-0.0.19-x86_64.AppImage',
    size: 195_000_000,
    arch: 'x86_64',
  },
  sha256SumsUrl:
    'https://github.com/QuarkZimmerman/MaximaFictionBookEditor/releases/download/v0.0.19/SHA256SUMS',
};

async function makeHarness(options: {
  appImage: AppImageStatus;
  release?: ReleaseInfo;
  updateHandler?: (params: unknown) => unknown;
  restartError?: Error;
}) {
  const settings = defaultSettings();
  settings.other.versionCheck = 'everyStart';
  const rpc = fakeRpc({
    'app.latestRelease': options.release ?? APPIMAGE_RELEASE,
    'app.info': {
      version: '0.0.18',
      build: 'test',
      platform: 'linux',
      uiLanguage: 'en',
      dataDir: '/tmp/data',
      logDir: '/tmp/log',
      resourceLayers: [],
      apiVersion: 1,
      apiMinor: 26,
      appImage: options.appImage,
    },
    'app.openUrl': {},
    'app.restart': options.restartError ?? {},
    'app.updateAppImage':
      options.updateHandler ??
      (() => ({
        updated: true,
        version: '0.0.19',
        sha256: 'a'.repeat(64),
        bytesWritten: 1024,
      })),
    'doc.position': {},
    'settings.set': () => ({ settings, restartRequired: false }),
  });

  const ctx = await makeContext({ rpc: rpc.client, version: '0.0.18' });
  actions.setConnection(ctx.store, 'connected');
  actions.setSettings(ctx.store, settings);

  const sources: QuietSources = {
    dialogs: new DialogService(),
    rpc: { fileDialogOpen: false, onFileDialog: () => () => {} },
    store: ctx.store,
  };
  return { ctx, rpc, sources };
}

describe('Feature 029 US6 — Linux AppImage self-update in versionCheck.ts', () => {
  it('shows 3-button prompt on writable AppImage for both manual and scheduled checks; Later triggers zero downloads', async () => {
    const { ctx, rpc, sources } = await makeHarness({
      appImage: { active: true, writable: true, arch: 'x86_64' },
    });

    ctx.dialogs.messageAnswers.push('cancel');
    await checkForNewVersion(ctx);
    expect(ctx.dialogs.shown[0]?.testId).toBe('dialog-version-new-appimage');
    expect(ctx.dialogs.shown[0]?.buttons).toBe('yesNoCancel');
    expect(rpc.calls.some((c) => c.method === 'app.updateAppImage')).toBe(false);

    ctx.dialogs.messageAnswers.push('no');
    const scheduled = await runScheduledCheck(ctx, sources, () => NOW);
    expect(scheduled).toBe('newer');
    expect(ctx.dialogs.shown[1]?.testId).toBe('dialog-version-new-appimage');
    expect(rpc.calls.some((c) => c.method === 'app.openUrl')).toBe(true);
    expect(rpc.calls.some((c) => c.method === 'app.updateAppImage')).toBe(false);
  });

  it('shows read-only explanation on non-writable AppImage and opens release page on confirm', async () => {
    const { ctx, rpc } = await makeHarness({
      appImage: { active: true, writable: false, arch: 'x86_64', reason: 'readOnly' },
    });
    ctx.dialogs.messageAnswers.push('yes');
    await checkForNewVersion(ctx);
    expect(ctx.dialogs.shown[0]?.testId).toBe('dialog-version-new-readonly');
    expect(rpc.calls.some((c) => c.method === 'app.updateAppImage')).toBe(false);
    expect(rpc.calls.some((c) => c.method === 'app.openUrl')).toBe(true);
  });

  it('falls back to classic 2-button prompt on non-AppImage installs', async () => {
    const { ctx, rpc } = await makeHarness({
      appImage: { active: false, writable: false, arch: 'x86_64', reason: 'notAppImage' },
    });
    ctx.dialogs.messageAnswers.push('no');
    await checkForNewVersion(ctx);
    expect(ctx.dialogs.shown[0]?.testId).toBe('dialog-version-new');
    expect(ctx.dialogs.shown[0]?.buttons).toBe('yesNo');
    expect(rpc.calls.some((c) => c.method === 'app.updateAppImage')).toBe(false);
  });

  it('unsaved-changes Cancel aborts BEFORE calling app.updateAppImage', async () => {
    const { ctx, rpc } = await makeHarness({
      appImage: { active: true, writable: true, arch: 'x86_64' },
    });
    ctx.store.setState({ modified: true, path: '/books/draft.fb2' });

    // Answer 1: "Update Now" ('yes'), Answer 2: Save-changes prompt -> 'cancel'.
    ctx.dialogs.messageAnswers.push('yes', 'cancel');
    await checkForNewVersion(ctx);
    expect(ctx.dialogs.shown.map((m) => m.testId)).toEqual([
      'dialog-version-new-appimage',
      'save-changes-prompt',
    ]);
    expect(rpc.calls.some((c) => c.method === 'app.updateAppImage')).toBe(false);
  });

  it('downloads and restarts with reopen path for saved FB2 documents and tolerates 1070 via reload', async () => {
    const { ctx, rpc } = await makeHarness({
      appImage: { active: true, writable: true, arch: 'x86_64' },
      restartError: rpcError(RpcErrorCode.restartUnavailable, 'no shell'),
    });
    ctx.store.setState({ modified: false, path: '/books/novel.fb2' });
    const reloadPage = vi.fn();

    ctx.dialogs.messageAnswers.push('yes');
    await checkForNewVersion(ctx, { reloadPage });

    const updateCall = rpc.calls.find((c) => c.method === 'app.updateAppImage');
    expect(updateCall?.params).toEqual({
      assetUrl: APPIMAGE_RELEASE.appImageAsset!.url,
      assetName: APPIMAGE_RELEASE.appImageAsset!.name,
      sha256SumsUrl: APPIMAGE_RELEASE.sha256SumsUrl,
      version: '0.0.19',
    });
    const restartCall = rpc.calls.find((c) => c.method === 'app.restart');
    expect(restartCall?.params).toEqual({ reopen: '/books/novel.fb2' });
    expect(reloadPage).toHaveBeenCalledTimes(1);
    expect(reloadPage.mock.calls[0]?.[0]).toContain('open=%2Fbooks%2Fnovel.fb2');
  });

  it('shows localized error + Open Release Page fallback on checksum mismatch (1147) and stays silent on cancel (1090)', async () => {
    const failHarness = await makeHarness({
      appImage: { active: true, writable: true, arch: 'x86_64' },
      updateHandler: () => {
        throw rpcError(RpcErrorCode.updateChecksumMismatch, 'mismatch');
      },
    });
    // Answer 1: Update Now ('yes'), Answer 2: Error fallback -> Open Release Page ('yes').
    failHarness.ctx.dialogs.messageAnswers.push('yes', 'yes');
    await checkForNewVersion(failHarness.ctx);
    expect(failHarness.ctx.dialogs.shown.map((m) => m.testId)).toEqual([
      'dialog-version-new-appimage',
      'dialog-version-update-failed',
    ]);
    expect(failHarness.ctx.dialogs.shown[1]?.text).toContain('SHA-256');
    expect(failHarness.rpc.calls.some((c) => c.method === 'app.openUrl')).toBe(true);
    expect(failHarness.rpc.calls.some((c) => c.method === 'app.restart')).toBe(false);

    const cancelHarness = await makeHarness({
      appImage: { active: true, writable: true, arch: 'x86_64' },
      updateHandler: () => {
        throw rpcError(RpcErrorCode.cancelled, 'cancelled');
      },
    });
    cancelHarness.ctx.dialogs.messageAnswers.push('yes');
    await checkForNewVersion(cancelHarness.ctx);
    expect(cancelHarness.ctx.dialogs.shown.map((m) => m.testId)).toEqual([
      'dialog-version-new-appimage',
    ]);
    expect(cancelHarness.rpc.calls.some((c) => c.method === 'app.restart')).toBe(false);
  });
});
