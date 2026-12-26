/**
 * Feature 029 (T031; US4): Verifies bullet-specific unsupported-character guidance in
 * `OcrFontTrainingDialog` (explaining that stock tessdata_best lacks bullet glyphs and leading
 * bullets are detected automatically during OCR), while non-bullet warnings omit the bullet hint.
 */

import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeAll, describe, expect, it } from 'vitest';

import { createOcrUiState } from '@/features/ocr/ocrSessionModel';
import {
  applyOcrCatalogReport,
  createOcrFontTrainingWorkspaceActions,
} from '@/features/ocr/workspace/ocrWorkspaceCommands';
import { changeLanguage, initI18n } from '@/i18n';
import { actions } from '@/model/store';
import type {
  OcrCatalogReport,
  OcrProjectDocument,
  OcrProjectTrainedFont,
  OcrTrainingSampleLine,
} from '@/rpc/types';
import { OcrFontTrainingDialog } from '@/views/ocr/OcrFontTrainingDialog';

import { fakeDialogs, fakeDocument, fakeRpc, makeContext } from '../features/testUtils';
import { defaultSettings } from '../settings/fixtures';

beforeAll(async () => {
  await initI18n({ language: 'en' });
  await changeLanguage('en');
});

function makeCatalog(): OcrCatalogReport {
  return {
    packs: [
      {
        code: 'rus',
        fb2Lang: 'ru',
        script: 'cyrillic',
        layer: 'user',
        path: '/user/ocr/rus.traineddata',
        sizeBytes: 14 * 1024 * 1024,
        overridesBundled: true,
        bundled: true,
        modelPrecision: 'best',
        trainable: true,
      },
    ],
    knownPacks: [
      { code: 'eng', fb2Lang: 'en', script: 'latin' },
      { code: 'rus', fb2Lang: 'ru', script: 'cyrillic' },
    ],
    osdAvailable: true,
    osdLayer: 'bundled',
    activeFolder: '/user/ocr',
    customFolder: '',
    customFolderIssue: null,
    passedOver: [],
  };
}

function makeSample(id: string, text: string): OcrTrainingSampleLine {
  return {
    id,
    pageId: 'p1',
    areaId: 'a1',
    rect: { x: 0.1, y: 0.1, w: 0.8, h: 0.05 },
    imageEntry: `fonts/pf_1/lines/${id}.png`,
    text,
    rawOcrText: text,
    status: 'confirmed',
    manualCrop: false,
  };
}

async function mountWithValidation(unsupportedChars: string[], lineText: string) {
  const rpc = fakeRpc({
    'ocrProject.syncState': { ok: true },
    'ocr.report': () => makeCatalog(),
    'ocrProject.validateTraining': () => ({
      ok: true,
      baseLanguage: 'rus',
      baseStatus: 'trainable',
      confirmedCount: 1,
      usableConfirmedCount: 0,
      skippedConfirmedCount: 1,
      unsupportedChars,
      unsupportedLines: [{ id: 'ln_1', chars: unsupportedChars }],
    }),
  });

  const dialogs = fakeDialogs(['yes']);
  const ctx = await makeContext({ rpc: rpc.client, dialogs });
  actions.setSettings(ctx.store, defaultSettings());
  applyOcrCatalogReport(ctx.store, makeCatalog());

  const font: OcrProjectTrainedFont = {
    id: 'pf_1',
    name: 'Russian Font 1',
    baseLanguage: 'rus',
    modelEntry: '',
    hasModel: false,
    iteration: 0,
    baselineCer: -1,
    trainedCer: -1,
    samples: [makeSample('ln_1', lineText)],
    history: [],
  };
  const project: OcrProjectDocument = {
    schemaVersion: 4,
    sourceFileName: 'bullets.pdf',
    sourcePageCount: 1,
    pages: [
      {
        id: 'p1',
        sourcePage: 1,
        split: { kind: 'none', ratio: 0.5 },
        transform: { rotationCw: 0, skewDeg: 0, crop: { left: 0, top: 0, right: 0, bottom: 0 } },
        cleanup: {
          backgroundNorm: false,
          despeckle: false,
          brightness: 0,
          contrast: 0,
          invert: false,
        },
        ignored: false,
        hasEmbeddedText: false,
        areas: [
          {
            id: 'a1',
            type: 'text',
            rect: { x: 0.1, y: 0.1, w: 0.8, h: 0.4 },
            order: 1,
            language: 'rus',
            sectionTitle: false,
            semanticRole: 'body',
            roleUserEdited: false,
            applyPageCleanup: true,
            recognition: null,
          },
        ],
      },
    ],
    cover: null,
    descriptionXml: '',
    trainedFonts: [font],
    defaultTrainedFontId: '',
  };

  const ocrState = createOcrUiState({
    sessionId: 'ocr_bullet_test',
    docId: 'doc-1',
    project,
    projectPath: '/books/bullets.fb2ocr',
    fb2TreeWasVisible: true,
  });
  ocrState.selectedAreaId = 'a1';
  ctx.store.setState({
    editorMode: 'ocr',
    activeView: 'page',
    ocrState,
    document: fakeDocument(),
    modified: false,
  });

  render(
    <OcrFontTrainingDialog
      ctx={ctx}
      workspace={createOcrFontTrainingWorkspaceActions(ctx)}
      initialPageId="p1"
      initialAreaId="a1"
      onClose={() => undefined}
    />,
  );
}

describe('OcrFontTrainingDialog bullet guidance (Feature 029 T031)', () => {
  it('shows bullet-specific explanation when • is reported unsupported by tessdata_best', async () => {
    const user = userEvent.setup();
    await mountWithValidation(['•'], '• Первый пункт списка');

    await user.click(screen.getByTestId('ocr-training-validate-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('ocr-training-unsupported-warning')).toBeVisible();
    });
    const bulletHint = screen.getByTestId('ocr-training-bullet-hint');
    expect(bulletHint).toBeVisible();
    expect(bulletHint.textContent).toMatch(/tessdata_best/i);
    expect(bulletHint.textContent).toMatch(/automatically/i);
    expect(screen.getByTestId('ocr-training-line-unsupported-ln_1').textContent).toMatch(
      /tessdata_best/i,
    );
  });

  it('omits bullet hint when only non-bullet characters (e.g. Latin I) are unsupported', async () => {
    const user = userEvent.setup();
    await mountWithValidation(['I'], 'Глава I');

    await user.click(screen.getByTestId('ocr-training-validate-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('ocr-training-unsupported-warning')).toBeVisible();
    });
    expect(screen.queryByTestId('ocr-training-bullet-hint')).toBeNull();
  });
});
