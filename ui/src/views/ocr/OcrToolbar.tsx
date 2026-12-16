/**
 * Dedicated **OCR toolbar** replacing standard FB2 toolbars while `editorMode === 'ocr'`
 * (feature 025, T028 & T035; FR-007, FR-011..FR-014).
 *
 * Lives exclusively inside the lazy `ocr-editor` chunk (`src/views/ocr/`). Provides page
 * navigation, zoom, area/cut tool selection, live selected-area inspector (Type, installed OCR
 * Language refreshed live on `settings.changed`, Section Title, Reading Order Up/Down, Cover,
 * Apply Cleanup), preprocessing shortcuts, and primary Generate FB2 button.
 */

import { useTranslation } from 'react-i18next';

import { useAppServices, useCommandContext } from '@/app/services';
import { tip } from '@/app/tooltips';
import { activeOcrPage, selectedOcrArea, type OcrTool } from '@/features/ocr/ocrSessionModel';
import {
  reorderArea,
  setActiveTool,
  setAreaLanguage,
  setAreaType,
  setPageSkewDeg,
  setZoom,
  stepPage,
  toggleAreaApplyCleanup,
  toggleAreaSectionTitle,
  toggleCoverForSelection,
  toggleFullPageCoverCleanup,
  toggleVerificationDock,
  useInstalledOcrPacks,
  zoomBy,
} from '@/features/ocr/workspace/ocrWorkspaceCommands';
import { isRunLocked, useAppState } from '@/model/store';
import type { OcrPageAreaType } from '@/rpc/types';

import './ocrWorkspace.css';

interface ToolButtonDef {
  tool: OcrTool;
  testId: string;
  labelKey: string;
  tipKey: string;
}

const TOOL_BUTTONS: readonly ToolButtonDef[] = [
  {
    tool: 'select',
    testId: 'ocr-tb-tool-select',
    labelKey: 'ocrEditor.toolbar.select',
    tipKey: 'tip.ocrEditor.toolSelect',
  },
  {
    tool: 'drawText',
    testId: 'ocr-tb-tool-text',
    labelKey: 'ocrEditor.toolbar.text',
    tipKey: 'tip.ocrEditor.toolDrawText',
  },
  {
    tool: 'drawNotes',
    testId: 'ocr-tb-tool-notes',
    labelKey: 'ocrEditor.toolbar.notes',
    tipKey: 'tip.ocrEditor.toolDrawNotes',
  },
  {
    tool: 'drawImage',
    testId: 'ocr-tb-tool-image',
    labelKey: 'ocrEditor.toolbar.image',
    tipKey: 'tip.ocrEditor.toolDrawImage',
  },
  {
    tool: 'drawIgnored',
    testId: 'ocr-tb-tool-ignored',
    labelKey: 'ocrEditor.toolbar.ignored',
    tipKey: 'tip.ocrEditor.toolDrawIgnored',
  },
  {
    tool: 'cutVertical',
    testId: 'ocr-tb-tool-cut-v',
    labelKey: 'ocrEditor.toolbar.cutV',
    tipKey: 'tip.ocrEditor.toolCutVertical',
  },
  {
    tool: 'cutHorizontal',
    testId: 'ocr-tb-tool-cut-h',
    labelKey: 'ocrEditor.toolbar.cutH',
    tipKey: 'tip.ocrEditor.toolCutHorizontal',
  },
];

export function OcrToolbar() {
  const { t } = useTranslation();
  const services = useAppServices();
  const ctx = useCommandContext();
  const ocrState = useAppState((s) => s.ocrState, services.store);
  const runLocked = useAppState(isRunLocked, services.store);
  const installedPacks = useInstalledOcrPacks(services.rpc, services.store);

  if (!ocrState) return null;

  const pages = ocrState.project.pages;
  const page = activeOcrPage(ocrState);
  const pageIdx = page
    ? Math.max(
        0,
        pages.findIndex((p) => p.id === page.id),
      )
    : -1;
  const area = selectedOcrArea(ocrState);
  const cover = ocrState.project.cover;
  const nonIgnoredCount = page ? page.areas.filter((a) => a.type !== 'ignored').length : 0;

  const isTextual = area?.type === 'text' || area?.type === 'notes';
  const isImage = area?.type === 'image';
  const isFullPageCover = Boolean(page && cover?.kind === 'page' && cover.pageId === page.id);
  const isSelectedCover = Boolean(
    page &&
    (isImage
      ? cover?.kind === 'area' && cover.pageId === page.id && cover.areaId === area?.id
      : isFullPageCover),
  );
  const showCleanupToggle = Boolean(isImage || isFullPageCover);
  const cleanupChecked = isImage
    ? Boolean(area?.applyPageCleanup)
    : Boolean(cover?.applyPageCleanup);

  const areaLangMissing =
    isTextual &&
    area &&
    area.language !== '' &&
    area.language !== 'auto' &&
    !installedPacks.some((pack) => pack.code === area.language);

  return (
    <div
      className="mfbe-toolbar mfbe-ocr-toolbar"
      role="toolbar"
      aria-label={t('ocrEditor.modeLabel')}
      data-testid="ocr-toolbar"
    >
      {/* Save & Page navigation */}
      <div className="mfbe-ocr-tb-group">
        <button
          type="button"
          className="mfbe-ocr-tb-btn"
          data-testid="ocr-tb-save"
          disabled={runLocked || !services.commands.isEnabled('file.save', ctx)}
          {...tip(t('tip.ocrEditor.save'))}
          onClick={() => void services.commands.execute('file.save', ctx)}
        >
          {t('ocrEditor.toolbar.save')}
        </button>
        <button
          type="button"
          className="mfbe-ocr-tb-btn"
          data-testid="ocr-tb-prev-page"
          disabled={runLocked || pageIdx <= 0}
          {...tip(t('tip.ocrEditor.prevPage'))}
          onClick={() => stepPage(services.store, -1)}
        >
          {t('ocrEditor.toolbar.prevPage')}
        </button>
        <span className="mfbe-ocr-tb-readout" data-testid="ocr-tb-page-of">
          {t('ocrEditor.toolbar.pageOf', {
            current: pages.length > 0 ? pageIdx + 1 : 0,
            total: pages.length,
          })}
        </span>
        <button
          type="button"
          className="mfbe-ocr-tb-btn"
          data-testid="ocr-tb-next-page"
          disabled={runLocked || pageIdx < 0 || pageIdx >= pages.length - 1}
          {...tip(t('tip.ocrEditor.nextPage'))}
          onClick={() => stepPage(services.store, 1)}
        >
          {t('ocrEditor.toolbar.nextPage')}
        </button>
      </div>

      <span className="mfbe-toolbar-separator" role="separator" aria-orientation="vertical" />

      {/* Zoom controls */}
      <div className="mfbe-ocr-tb-group">
        <button
          type="button"
          className="mfbe-ocr-tb-btn mfbe-ocr-tb-btn-compact"
          data-testid="ocr-tb-zoom-out"
          disabled={runLocked || !page}
          {...tip(t('tip.ocrEditor.zoomOut'))}
          onClick={() => zoomBy(services.store, -15)}
        >
          {t('ocrEditor.toolbar.zoomOut')}
        </button>
        <span className="mfbe-ocr-tb-readout" data-testid="ocr-tb-zoom-percent">
          {`${ocrState.zoomPercent}%`}
        </span>
        <button
          type="button"
          className="mfbe-ocr-tb-btn mfbe-ocr-tb-btn-compact"
          data-testid="ocr-tb-zoom-in"
          disabled={runLocked || !page}
          {...tip(t('tip.ocrEditor.zoomIn'))}
          onClick={() => zoomBy(services.store, 15)}
        >
          {t('ocrEditor.toolbar.zoomIn')}
        </button>
        <button
          type="button"
          className={`mfbe-ocr-tb-btn${ocrState.zoomMode === 'fitWidth' ? ' mfbe-ocr-tb-btn-active' : ''}`}
          aria-pressed={ocrState.zoomMode === 'fitWidth'}
          data-testid="ocr-tb-fit-width"
          disabled={runLocked || !page}
          {...tip(t('tip.ocrEditor.fitWidth'))}
          onClick={() => setZoom(services.store, 'fitWidth')}
        >
          {t('ocrEditor.toolbar.fitWidth')}
        </button>
        <button
          type="button"
          className={`mfbe-ocr-tb-btn${ocrState.zoomMode === 'fitPage' ? ' mfbe-ocr-tb-btn-active' : ''}`}
          aria-pressed={ocrState.zoomMode === 'fitPage'}
          data-testid="ocr-tb-fit-page"
          disabled={runLocked || !page}
          {...tip(t('tip.ocrEditor.fitPage'))}
          onClick={() => setZoom(services.store, 'fitPage')}
        >
          {t('ocrEditor.toolbar.fitPage')}
        </button>
        <button
          type="button"
          className={`mfbe-ocr-tb-btn${ocrState.zoomMode === 'custom' && ocrState.zoomPercent === 100 ? ' mfbe-ocr-tb-btn-active' : ''}`}
          aria-pressed={ocrState.zoomMode === 'custom' && ocrState.zoomPercent === 100}
          data-testid="ocr-tb-actual-size"
          disabled={runLocked || !page}
          {...tip(t('tip.ocrEditor.actualSize'))}
          onClick={() => setZoom(services.store, 'custom', 100)}
        >
          {t('ocrEditor.toolbar.actualSize')}
        </button>
      </div>

      <span className="mfbe-toolbar-separator" role="separator" aria-orientation="vertical" />

      {/* Area & Cut tools */}
      <div className="mfbe-ocr-tb-group">
        {TOOL_BUTTONS.map((btn) => {
          const active = ocrState.activeTool === btn.tool;
          return (
            <button
              key={btn.tool}
              type="button"
              className={`mfbe-ocr-tb-btn${active ? ' mfbe-ocr-tb-btn-active' : ''}`}
              aria-pressed={active}
              data-testid={btn.testId}
              disabled={runLocked || !page}
              {...tip(t(btn.tipKey))}
              onClick={() => setActiveTool(services.store, btn.tool)}
            >
              {t(btn.labelKey)}
            </button>
          );
        })}
      </div>

      <span className="mfbe-toolbar-separator" role="separator" aria-orientation="vertical" />

      {/* Selected Area inspector */}
      <div className="mfbe-ocr-tb-group" data-testid="ocr-tb-area-inspector">
        <label className="mfbe-ocr-tb-field">
          <span className="mfbe-ocr-tb-label">{t('ocrEditor.toolbar.areaTypeLabel')}</span>
          <select
            className="mfbe-ocr-tb-select"
            data-testid="ocr-tb-area-type"
            disabled={runLocked || !page || !area}
            value={area?.type ?? 'text'}
            {...tip(t('tip.ocrEditor.areaType'))}
            onChange={(event) => {
              if (page && area) {
                setAreaType(ctx, page.id, area.id, event.target.value as OcrPageAreaType);
              }
            }}
          >
            <option value="text">{t('ocrEditor.area.types.text')}</option>
            <option value="notes">{t('ocrEditor.area.types.notes')}</option>
            <option value="image">{t('ocrEditor.area.types.image')}</option>
            <option value="ignored">{t('ocrEditor.area.types.ignored')}</option>
          </select>
        </label>

        <label className="mfbe-ocr-tb-field">
          <span className="mfbe-ocr-tb-label">{t('ocrEditor.toolbar.languageLabel')}</span>
          <select
            className="mfbe-ocr-tb-select"
            data-testid="ocr-tb-area-lang"
            disabled={runLocked || !page || !isTextual}
            value={isTextual && area ? area.language || 'auto' : 'auto'}
            {...tip(t('tip.ocrEditor.areaLanguage'))}
            onChange={(event) => {
              if (page && area) {
                setAreaLanguage(ctx, page.id, area.id, event.target.value);
              }
            }}
          >
            <option value="auto">{t('ocrEditor.area.languageAuto')}</option>
            {installedPacks.map((pack) => {
              const name = t(`ocr.languages.${pack.code}`, {
                defaultValue: pack.code.toUpperCase(),
              });
              return (
                <option key={pack.code} value={pack.code}>
                  {`${name} (${pack.code})`}
                </option>
              );
            })}
            {areaLangMissing && area ? (
              <option value={area.language}>
                {t('ocrEditor.area.languageMissing', { code: area.language })}
              </option>
            ) : null}
          </select>
        </label>

        <button
          type="button"
          className={`mfbe-ocr-tb-btn${area?.type === 'text' && area.sectionTitle ? ' mfbe-ocr-tb-btn-active' : ''}`}
          aria-pressed={area?.type === 'text' ? area.sectionTitle : false}
          data-testid="ocr-tb-section-title"
          disabled={runLocked || !page || area?.type !== 'text'}
          {...tip(t('tip.ocrEditor.sectionTitle'))}
          onClick={() => {
            if (page && area) toggleAreaSectionTitle(ctx, page.id, area.id);
          }}
        >
          {t('ocrEditor.toolbar.sectionTitle')}
        </button>

        <button
          type="button"
          className="mfbe-ocr-tb-btn"
          data-testid="ocr-tb-order-up"
          disabled={runLocked || !page || !area || area.type === 'ignored' || area.order <= 1}
          {...tip(t('tip.ocrEditor.orderUp'))}
          onClick={() => {
            if (page && area) reorderArea(ctx, page.id, area.id, 'up');
          }}
        >
          {t('ocrEditor.toolbar.orderUp')}
        </button>

        <button
          type="button"
          className="mfbe-ocr-tb-btn"
          data-testid="ocr-tb-order-down"
          disabled={
            runLocked || !page || !area || area.type === 'ignored' || area.order >= nonIgnoredCount
          }
          {...tip(t('tip.ocrEditor.orderDown'))}
          onClick={() => {
            if (page && area) reorderArea(ctx, page.id, area.id, 'down');
          }}
        >
          {t('ocrEditor.toolbar.orderDown')}
        </button>

        <button
          type="button"
          className={`mfbe-ocr-tb-btn${isSelectedCover ? ' mfbe-ocr-tb-btn-active' : ''}`}
          aria-pressed={isSelectedCover}
          data-testid="ocr-tb-cover"
          disabled={runLocked || !page}
          {...tip(t('tip.ocrEditor.unsetCover'))}
          onClick={() => void toggleCoverForSelection(ctx)}
        >
          {`\u2605 ${t('ocrEditor.area.coverBadge')}`}
        </button>

        {showCleanupToggle ? (
          <button
            type="button"
            className={`mfbe-ocr-tb-btn${cleanupChecked ? ' mfbe-ocr-tb-btn-active' : ''}`}
            aria-pressed={cleanupChecked}
            data-testid="ocr-tb-area-cleanup"
            disabled={runLocked || !page}
            {...tip(
              t(
                isImage
                  ? 'ocrEditor.area.context.toggleApplyCleanup'
                  : 'ocrEditor.pages.context.toggleCoverCleanup',
              ),
            )}
            onClick={() => {
              if (!page) return;
              if (isImage && area) void toggleAreaApplyCleanup(ctx, page.id, area.id);
              else if (isFullPageCover) void toggleFullPageCoverCleanup(ctx, page.id);
            }}
          >
            {t('ocrEditor.toolbar.cleanup')}
          </button>
        ) : null}
      </div>

      <span className="mfbe-toolbar-separator" role="separator" aria-orientation="vertical" />

      {/* Preprocessing & Quick Actions */}
      <div className="mfbe-ocr-tb-group">
        <button
          type="button"
          className="mfbe-ocr-tb-btn"
          data-testid="ocr-tb-rotate-ccw"
          disabled={runLocked || !page}
          {...tip(t('tip.ocrEditor.rotateCcw'))}
          onClick={() => void services.commands.execute('ocr.rotateCcw', ctx)}
        >
          {t('ocrEditor.toolbar.rotateCcw')}
        </button>
        <button
          type="button"
          className="mfbe-ocr-tb-btn"
          data-testid="ocr-tb-rotate-cw"
          disabled={runLocked || !page}
          {...tip(t('tip.ocrEditor.rotateCw'))}
          onClick={() => void services.commands.execute('ocr.rotateCw', ctx)}
        >
          {t('ocrEditor.toolbar.rotateCw')}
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
          {t('ocrEditor.toolbar.deskew')}
        </button>
        <button
          type="button"
          className="mfbe-ocr-tb-btn"
          data-testid="ocr-tb-split"
          disabled={runLocked || !page}
          {...tip(t('tip.ocrEditor.split'))}
          onClick={() => void services.commands.execute('ocr.splitPage', ctx)}
        >
          {t('ocrEditor.toolbar.split')}
        </button>
        <button
          type="button"
          className="mfbe-ocr-tb-btn"
          data-testid="ocr-tb-analyze"
          disabled={runLocked || !page}
          {...tip(t('tip.ocrEditor.analyze'))}
          onClick={() => void services.commands.execute('ocr.analyzeLayout', ctx)}
        >
          {t('ocrEditor.toolbar.analyze')}
        </button>
        <button
          type="button"
          className="mfbe-ocr-tb-btn"
          data-testid="ocr-tb-templates"
          disabled={runLocked || !page}
          {...tip(t('tip.ocrEditor.templates'))}
          onClick={() => void services.commands.execute('ocr.manageTemplates', ctx)}
        >
          {t('ocrEditor.toolbar.templates')}
        </button>
        <button
          type="button"
          className="mfbe-ocr-tb-btn"
          data-testid="ocr-tb-clear"
          disabled={runLocked || !page}
          {...tip(t('tip.ocrEditor.clear'))}
          onClick={() => void services.commands.execute('ocr.clearAreas', ctx)}
        >
          {t('ocrEditor.toolbar.clear')}
        </button>
        <button
          type="button"
          className="mfbe-ocr-tb-btn"
          data-testid="ocr-tb-recognize"
          disabled={runLocked || !page}
          {...tip(t('tip.ocrEditor.recognize'))}
          onClick={() => void services.commands.execute('ocr.recognizeScope', ctx)}
        >
          {t('ocrEditor.toolbar.recognize')}
        </button>
        <button
          type="button"
          className="mfbe-ocr-tb-btn"
          data-testid="ocr-tb-cleanup"
          disabled={runLocked || !page}
          {...tip(t('tip.ocrEditor.cleanup'))}
          onClick={() => void services.commands.execute('ocr.scanCleanup', ctx)}
        >
          {t('ocrEditor.toolbar.cleanup')}
        </button>
        <button
          type="button"
          className={`mfbe-ocr-tb-btn${ocrState.verificationDock !== 'hidden' ? ' mfbe-ocr-tb-btn-active' : ''}`}
          aria-pressed={ocrState.verificationDock !== 'hidden'}
          data-testid="ocr-tb-verification-pane"
          disabled={runLocked}
          {...tip(t('tip.ocrEditor.showPane'))}
          onClick={() => toggleVerificationDock(services.store)}
        >
          {t('ocrEditor.verification.title')}
        </button>
        <button
          type="button"
          className="mfbe-ocr-tb-btn mfbe-ocr-tb-btn-primary"
          data-testid="ocr-tb-generate-fb2"
          disabled={runLocked || pages.length === 0}
          {...tip(t('tip.ocrEditor.generate'))}
          onClick={() => void services.commands.execute('ocr.generateFb2', ctx)}
        >
          {t('ocrEditor.toolbar.generate')}
        </button>
      </div>
    </div>
  );
}

export default OcrToolbar;
