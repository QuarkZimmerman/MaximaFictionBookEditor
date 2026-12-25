/**
 * Dedicated **OCR Action Bar** replacing standard FB2 toolbars while `editorMode === 'ocr'`
 * (feature 025; FR-007, FR-011..FR-014).
 *
 * Strictly holds project/page/layout/OCR **operations** ordered left-to-right by workflow stage
 * (`Save` -> `Page` -> `Layout` -> `Recognition` -> `Generate FB2...`). View controls (paging,
 * zoom, verification pane toggle), canvas pointer modes, and contextual area properties live
 * inside `OcrPageView` so modes, viewport controls, and operations are visually unmistakable.
 */

import { useTranslation } from 'react-i18next';

import { useAppServices, useCommandContext } from '@/app/services';
import { tip } from '@/app/tooltips';
import {
  activeOcrPage,
  hasActiveOcrCleanup,
  hasAnyOcrAreas,
  hasRecognizableOcrAreas,
} from '@/features/ocr/ocrSessionModel';
import {
  formatLanguageSpecDisplay,
  resolveProjectDefaultLanguageSpec,
} from '@/features/ocr/workspace/ocrFontTrainingHelpers';
import { setPageSkewDeg } from '@/features/ocr/workspace/ocrWorkspaceCommands';
import { isRunLocked, useAppState } from '@/model/store';

import {
  OcrIconAddPages,
  OcrIconAutoLayout,
  OcrIconCleanup,
  OcrIconClear,
  OcrIconDeskew,
  OcrIconGenerate,
  OcrIconRecognize,
  OcrIconRotateCcw,
  OcrIconRotateCw,
  OcrIconSave,
  OcrIconSplit,
  OcrIconTemplates,
} from './OcrToolbarIcons';
import './ocrWorkspace.css';

export function OcrToolbar() {
  const { t } = useTranslation();
  const services = useAppServices();
  const ctx = useCommandContext();
  const ocrState = useAppState((s) => s.ocrState, services.store);
  // Subscribe to document-level `modified` so Description edits also refresh the Save button state.
  useAppState((s) => s.modified, services.store);
  const runLocked = useAppState(isRunLocked, services.store);

  if (!ocrState) return null;

  const pages = ocrState.project.pages;
  const page = activeOcrPage(ocrState);
  const anyAreas = hasAnyOcrAreas(ocrState);
  const recognizableAreas = hasRecognizableOcrAreas(ocrState);
  const pageCleanupActive = hasActiveOcrCleanup(page?.cleanup);
  const projectDefaultSpec = resolveProjectDefaultLanguageSpec(ocrState.project);
  const hasExplicitDefaultLang = Boolean(ocrState.project.defaultLanguage?.trim());
  const projectDefaultLabel = projectDefaultSpec
    ? hasExplicitDefaultLang
      ? formatLanguageSpecDisplay(ocrState.project, projectDefaultSpec).label
      : t('ocrTraining.area.languageAutoDefaultFont', {
          name: formatLanguageSpecDisplay(ocrState.project, projectDefaultSpec).label,
        })
    : t('ocrEditor.area.languageAuto');

  const clearTip = anyAreas
    ? t('tip.ocrEditor.clear')
    : `${t('tip.ocrEditor.clear')} ${t('ocrEditor.unavailable.noAreasToClear')}`;
  const recognizeTip = recognizableAreas
    ? t('tip.ocrEditor.recognize')
    : `${t('tip.ocrEditor.recognize')} ${t('ocrEditor.unavailable.noRecognizableAreas')}`;
  const cleanupTip = pageCleanupActive
    ? t('tip.ocrEditor.cleanupActive')
    : t('tip.ocrEditor.cleanup');

  return (
    <div
      className="mfbe-toolbar mfbe-ocr-toolbar"
      role="toolbar"
      aria-label={t('ocrEditor.modeLabel')}
      data-testid="ocr-toolbar"
    >
      {/* Project Save & Add Pages */}
      <div className="mfbe-ocr-tb-stage">
        <div className="mfbe-ocr-tb-group">
          <button
            type="button"
            className="mfbe-ocr-tb-btn"
            data-testid="ocr-tb-save"
            disabled={runLocked || !services.commands.isEnabled('file.save', ctx)}
            {...tip(t('tip.ocrEditor.save'))}
            onClick={() => void services.commands.execute('file.save', ctx)}
          >
            <OcrIconSave />
            <span>{t('ocrEditor.toolbar.save')}</span>
          </button>
          <button
            type="button"
            className="mfbe-ocr-tb-btn"
            data-testid="ocr-tb-add-pages"
            disabled={runLocked || !services.commands.isEnabled('ocr.addPages', ctx)}
            {...tip(t('tip.ocrEditor.addPages'))}
            onClick={() => void services.commands.execute('ocr.addPages', ctx)}
          >
            <OcrIconAddPages />
            <span>{t('ocrEditor.toolbar.addPages')}</span>
          </button>
        </div>
      </div>

      <span className="mfbe-toolbar-separator" role="separator" aria-orientation="vertical" />

      {/* Stage 1: Page preprocessing */}
      <div className="mfbe-ocr-tb-stage">
        <span className="mfbe-ocr-stage-caption">{t('ocrEditor.toolbar.groupPage')}</span>
        <div className="mfbe-ocr-tb-group">
          <button
            type="button"
            className="mfbe-ocr-tb-btn"
            data-testid="ocr-tb-rotate-ccw"
            disabled={runLocked || !page}
            {...tip(t('tip.ocrEditor.rotateCcw'))}
            onClick={() => void services.commands.execute('ocr.rotateCcw', ctx)}
          >
            <OcrIconRotateCcw />
            <span>{t('ocrEditor.toolbar.rotateCcw')}</span>
          </button>
          <button
            type="button"
            className="mfbe-ocr-tb-btn"
            data-testid="ocr-tb-rotate-cw"
            disabled={runLocked || !page}
            {...tip(t('tip.ocrEditor.rotateCw'))}
            onClick={() => void services.commands.execute('ocr.rotateCw', ctx)}
          >
            <OcrIconRotateCw />
            <span>{t('ocrEditor.toolbar.rotateCw')}</span>
          </button>
          <label className="mfbe-ocr-tb-field" {...tip(t('tip.ocrEditor.straightenAngle'))}>
            <span className="mfbe-ocr-tb-label">{t('ocrEditor.toolbar.straightenLabel')}</span>
            <input
              type="number"
              className="mfbe-ocr-tb-angle-input"
              min={-15}
              max={15}
              step={0.5}
              disabled={runLocked || !page}
              value={page ? page.transform.skewDeg : 0}
              data-testid="ocr-straighten-input"
              {...tip(t('tip.ocrEditor.straightenAngle'))}
              onChange={(event) => {
                if (!page) return;
                const next = Number.parseFloat(event.target.value);
                if (Number.isFinite(next)) {
                  setPageSkewDeg(ctx, page.id, next, false);
                }
              }}
              onBlur={(event) => {
                if (!page) return;
                const next = Number.parseFloat(event.target.value);
                if (Number.isFinite(next)) {
                  setPageSkewDeg(ctx, page.id, next, true);
                }
              }}
            />
          </label>
          <button
            type="button"
            className="mfbe-ocr-tb-btn"
            data-testid="ocr-tb-deskew"
            disabled={runLocked || !page}
            {...tip(t('tip.ocrEditor.deskew'))}
            onClick={() => void services.commands.execute('ocr.autoDeskew', ctx)}
          >
            <OcrIconDeskew />
            <span>{t('ocrEditor.toolbar.deskewOp')}</span>
          </button>
          <button
            type="button"
            className="mfbe-ocr-tb-btn"
            data-testid="ocr-tb-split"
            disabled={runLocked || !page}
            {...tip(t('tip.ocrEditor.split'))}
            onClick={() => void services.commands.execute('ocr.splitPage', ctx)}
          >
            <OcrIconSplit />
            <span>{t('ocrEditor.toolbar.splitOp')}</span>
          </button>
          <button
            type="button"
            className={`mfbe-ocr-tb-btn${pageCleanupActive ? ' mfbe-ocr-tb-btn-active' : ''}`}
            data-testid="ocr-tb-cleanup"
            data-cleanup-active={pageCleanupActive ? 'true' : 'false'}
            disabled={runLocked || !page}
            {...tip(cleanupTip)}
            onClick={() => void services.commands.execute('ocr.scanCleanup', ctx)}
          >
            <OcrIconCleanup />
            <span>{t('ocrEditor.toolbar.cleanupOp')}</span>
            {pageCleanupActive ? <span className="mfbe-ocr-status-dot" aria-hidden="true" /> : null}
          </button>
        </div>
      </div>

      <span className="mfbe-toolbar-separator" role="separator" aria-orientation="vertical" />

      {/* Stage 2: Layout zoning */}
      <div className="mfbe-ocr-tb-stage">
        <span className="mfbe-ocr-stage-caption">{t('ocrEditor.toolbar.groupLayout')}</span>
        <div className="mfbe-ocr-tb-group">
          <button
            type="button"
            className="mfbe-ocr-tb-btn"
            data-testid="ocr-tb-analyze"
            disabled={runLocked || !page}
            {...tip(t('tip.ocrEditor.analyze'))}
            onClick={() => void services.commands.execute('ocr.analyzeLayout', ctx)}
          >
            <OcrIconAutoLayout />
            <span>{t('ocrEditor.toolbar.analyzeOp')}</span>
          </button>
          <button
            type="button"
            className="mfbe-ocr-tb-btn"
            data-testid="ocr-tb-templates"
            disabled={runLocked || !page}
            {...tip(t('tip.ocrEditor.templates'))}
            onClick={() => void services.commands.execute('ocr.manageTemplates', ctx)}
          >
            <OcrIconTemplates />
            <span>{t('ocrEditor.toolbar.templatesOp')}</span>
          </button>
          <button
            type="button"
            className="mfbe-ocr-tb-btn"
            data-testid="ocr-tb-clear"
            disabled={runLocked || !page || !anyAreas}
            {...tip(clearTip)}
            onClick={() => void services.commands.execute('ocr.clearAreas', ctx)}
          >
            <OcrIconClear />
            <span>{t('ocrEditor.toolbar.clearOp')}</span>
          </button>
        </div>
      </div>

      <span className="mfbe-toolbar-separator" role="separator" aria-orientation="vertical" />

      {/* Stage 3: Recognition */}
      <div className="mfbe-ocr-tb-stage">
        <span className="mfbe-ocr-stage-caption">{t('ocrEditor.toolbar.groupRecognition')}</span>
        <div className="mfbe-ocr-tb-group">
          <button
            type="button"
            className={`mfbe-ocr-tb-btn${projectDefaultSpec ? ' mfbe-ocr-tb-btn-active' : ''}`}
            data-testid="ocr-tb-project-languages"
            data-project-default-lang={projectDefaultSpec || 'auto'}
            disabled={runLocked}
            {...tip(t('tip.ocrTraining.projectLanguages'))}
            onClick={() => void services.commands.execute('ocr.projectLanguages', ctx)}
          >
            <span>{t('ocrTraining.multiLang.toolbarButton', { value: projectDefaultLabel })}</span>
            {projectDefaultSpec ? (
              <span className="mfbe-ocr-status-dot" aria-hidden="true" />
            ) : null}
          </button>
          <button
            type="button"
            className="mfbe-ocr-tb-btn"
            data-testid="ocr-tb-recognize"
            disabled={runLocked || !page || !recognizableAreas}
            {...tip(recognizeTip)}
            onClick={() => void services.commands.execute('ocr.recognizeScope', ctx)}
          >
            <OcrIconRecognize />
            <span>{t('ocrEditor.toolbar.recognizeOp')}</span>
          </button>
        </div>
      </div>

      {/* Stage 4: Right-aligned Primary Export CTA */}
      <div className="mfbe-ocr-tb-primary-wrap">
        <button
          type="button"
          className="mfbe-ocr-tb-btn mfbe-ocr-tb-btn-primary"
          data-testid="ocr-tb-generate-fb2"
          disabled={runLocked || pages.length === 0}
          {...tip(t('tip.ocrEditor.generate'))}
          onClick={() => void services.commands.execute('ocr.generateFb2', ctx)}
        >
          <OcrIconGenerate />
          <span>{t('ocrEditor.toolbar.generateOp')}</span>
        </button>
      </div>
    </div>
  );
}

export default OcrToolbar;
