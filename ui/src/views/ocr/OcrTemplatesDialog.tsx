/**
 * Persistent cross-project **Templates Manager** dialog for Manual OCR Editor mode
 * (feature 025, T058; FR-015, FR-016).
 *
 * Lives exclusively inside the lazy `ocr-editor` chunk (`src/views/ocr/`). Lists saved templates
 * from `ocrTemplates.list`, renders a live miniature SVG/CSS layout preview of the selected
 * template, supports Save Current Page as Template, scoped Apply (Replace / Add), Rename, Delete,
 * Load onto Current Page, and direct numeric/property editing of every template area.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { tip } from '@/app/tooltips';
import { Dialog, type DialogButton } from '@/dialogs/Dialog';
import type { Dialogs } from '@/dialogs/types';
import { clampRect, MIN_AREA_SIZE } from '@/features/ocr/workspace/ocrAreaGeometry';
import type { OcrPageScope, TemplateApplyMode } from '@/features/ocr/workspace/ocrTemplatesHelper';
import { RpcError, type RpcClient } from '@/rpc/client';
import type {
  OcrAreaTemplate,
  OcrLanguagePack,
  OcrLogicalPage,
  OcrPageAreaType,
  OcrTemplateArea,
} from '@/rpc/types';

import { showOcrScopeDialog } from './ocrDialogLaunchers';
import './ocrWorkspace.css';

const AREA_TYPES: readonly OcrPageAreaType[] = ['text', 'notes', 'image', 'ignored'];

export interface OcrTemplatesDialogProps {
  rpc: RpcClient;
  dialogs: Dialogs;
  installedPacks: readonly OcrLanguagePack[];
  activePage: OcrLogicalPage | null;
  activePageNumber: number;
  totalPages: number;
  selectedPageCount: number;
  onSaveCurrentPage: () => Promise<OcrAreaTemplate | null>;
  onApplyTemplate: (
    template: OcrAreaTemplate,
    scope: OcrPageScope,
    mode: TemplateApplyMode,
  ) => void;
  onLoadToCurrentPage: (template: OcrAreaTemplate) => void;
  onClose: () => void;
}

function formatError(error: unknown): string {
  if (error instanceof RpcError) {
    const data = error.data as { detail?: unknown; reason?: unknown } | undefined;
    if (typeof data?.detail === 'string' && data.detail) return data.detail;
    if (typeof data?.reason === 'string' && data.reason) return data.reason;
    return error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

function roundPct(normalized: number): number {
  return Math.round(normalized * 1000) / 10;
}

function cloneTemplateAreas(areas: readonly OcrTemplateArea[]): OcrTemplateArea[] {
  return areas.map((a) => ({
    ...a,
    rect: { ...a.rect },
  }));
}

export function OcrTemplatesDialog({
  rpc,
  dialogs,
  installedPacks,
  activePage,
  activePageNumber,
  totalPages,
  selectedPageCount,
  onSaveCurrentPage,
  onApplyTemplate,
  onLoadToCurrentPage,
  onClose,
}: OcrTemplatesDialogProps) {
  const { t } = useTranslation();
  const [templates, setTemplates] = useState<OcrAreaTemplate[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [draftAreas, setDraftAreas] = useState<OcrTemplateArea[]>([]);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  const selectedTemplate = useMemo(
    () => templates.find((tpl) => tpl.id === selectedId) ?? null,
    [selectedId, templates],
  );

  const selectTemplate = useCallback((tpl: OcrAreaTemplate | null) => {
    setSelectedId(tpl?.id ?? null);
    setDraftAreas(tpl ? cloneTemplateAreas(tpl.areas) : []);
    setDirty(false);
    setErrorText(null);
  }, []);

  const refreshList = useCallback(
    async (preferId?: string | null) => {
      setBusy(true);
      try {
        const res = await rpc.call('ocrTemplates.list', {});
        const nextList = res.templates ?? [];
        setTemplates(nextList);
        const targetId = preferId ?? selectedId;
        const chosen = nextList.find((item) => item.id === targetId) ?? nextList[0] ?? null;
        selectTemplate(chosen);
      } catch (error) {
        setErrorText(t('ocrEditor.errors.templateError', { reason: formatError(error) }));
      } finally {
        setBusy(false);
      }
    },
    [rpc, selectTemplate, selectedId, t],
  );

  useEffect(() => {
    let active = true;
    rpc
      .call('ocrTemplates.list', {})
      .then((res) => {
        if (!active) return;
        const nextList = res.templates ?? [];
        setTemplates(nextList);
        const chosen = nextList[0] ?? null;
        setSelectedId(chosen?.id ?? null);
        setDraftAreas(chosen ? cloneTemplateAreas(chosen.areas) : []);
        setDirty(false);
        setErrorText(null);
      })
      .catch((error) => {
        if (!active) return;
        setErrorText(t('ocrEditor.errors.templateError', { reason: formatError(error) }));
      });
    return () => {
      active = false;
    };
  }, [rpc, t]);

  const handleSaveCurrent = async () => {
    setErrorText(null);
    const saved = await onSaveCurrentPage();
    if (saved) {
      await refreshList(saved.id);
    }
  };

  const handleRename = async () => {
    if (!selectedTemplate) return;
    setErrorText(null);
    const answer = await dialogs.showInput({
      caption: t('ocrEditor.templatesDialog.rename'),
      prompt: t('ocrEditor.templatesDialog.saveCurrentPrompt'),
      defaultValue: selectedTemplate.name,
      buttons: 'okCancel',
      validate: (value) =>
        value.trim().length === 0 ? t('ocrEditor.templatesDialog.nameRequired') : null,
      testId: 'ocr-template-rename-input',
    });
    if (answer.button !== 'ok') return;
    const trimmed = answer.value.trim();
    if (!trimmed || trimmed === selectedTemplate.name) return;
    setBusy(true);
    try {
      const res = await rpc.call('ocrTemplates.rename', {
        id: selectedTemplate.id,
        name: trimmed,
      });
      setTemplates(res.templates);
      const updated = res.templates.find((item) => item.id === selectedTemplate.id) ?? null;
      selectTemplate(updated);
    } catch (error) {
      setErrorText(t('ocrEditor.errors.templateError', { reason: formatError(error) }));
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async () => {
    if (!selectedTemplate) return;
    setErrorText(null);
    setBusy(true);
    try {
      const res = await rpc.call('ocrTemplates.delete', { id: selectedTemplate.id });
      setTemplates(res.templates);
      selectTemplate(res.templates[0] ?? null);
    } catch (error) {
      setErrorText(t('ocrEditor.errors.templateError', { reason: formatError(error) }));
    } finally {
      setBusy(false);
    }
  };

  const persistDraftChanges = async (): Promise<OcrAreaTemplate | null> => {
    if (!selectedTemplate || draftAreas.length === 0) return null;
    setErrorText(null);
    const normalizedAreas: OcrTemplateArea[] = draftAreas.map((area) => {
      const isTextual = area.type === 'text' || area.type === 'notes';
      return {
        type: area.type,
        rect: clampRect(area.rect),
        language: isTextual ? area.language.trim() || 'auto' : '',
        sectionTitle: area.type === 'text' ? Boolean(area.sectionTitle) : false,
        applyPageCleanup: area.type === 'image' ? Boolean(area.applyPageCleanup) : false,
      };
    });
    const payload: OcrAreaTemplate = {
      ...selectedTemplate,
      areas: normalizedAreas,
      updatedAt: new Date().toISOString(),
    };
    setBusy(true);
    try {
      const res = await rpc.call('ocrTemplates.save', { template: payload });
      setTemplates(res.templates);
      const saved = res.template;
      selectTemplate(saved);
      return saved;
    } catch (error) {
      setErrorText(t('ocrEditor.errors.templateError', { reason: formatError(error) }));
      return null;
    } finally {
      setBusy(false);
    }
  };

  const handleApply = async () => {
    if (!selectedTemplate || draftAreas.length === 0) return;
    const effectiveTemplate: OcrAreaTemplate = dirty
      ? { ...selectedTemplate, areas: draftAreas.map((a) => ({ ...a, rect: clampRect(a.rect) })) }
      : selectedTemplate;
    const scopeResult = await showOcrScopeDialog(dialogs, {
      caption: t('ocrEditor.templatesDialog.apply'),
      totalPages,
      activePageNumber,
      selectedPageCount,
      defaultKind: selectedPageCount > 1 ? 'selected' : 'all',
      radioGroup: {
        id: 'templateMode',
        defaultValue: 'replace',
        options: [
          {
            value: 'replace',
            label: t('ocrEditor.templatesDialog.applyModeReplace'),
            testId: 'ocr-tpl-apply-mode-replace',
          },
          {
            value: 'add',
            label: t('ocrEditor.templatesDialog.applyModeAdd'),
            testId: 'ocr-tpl-apply-mode-add',
          },
        ],
      },
    });
    if (!scopeResult) return;
    const mode: TemplateApplyMode = scopeResult.radioValue === 'add' ? 'add' : 'replace';
    onApplyTemplate(effectiveTemplate, scopeResult.scope, mode);
    onClose();
  };

  const handleLoadToPage = () => {
    if (!selectedTemplate || draftAreas.length === 0) return;
    const effectiveTemplate: OcrAreaTemplate = dirty
      ? { ...selectedTemplate, areas: draftAreas.map((a) => ({ ...a, rect: clampRect(a.rect) })) }
      : selectedTemplate;
    onLoadToCurrentPage(effectiveTemplate);
    onClose();
  };

  const updateDraftArea = (index: number, patch: Partial<OcrTemplateArea>) => {
    setDraftAreas((prev) =>
      prev.map((item, idx) => {
        if (idx !== index) return item;
        const nextType = patch.type ?? item.type;
        const isTextual = nextType === 'text' || nextType === 'notes';
        return {
          ...item,
          ...patch,
          type: nextType,
          language: isTextual ? (patch.language ?? item.language) || 'auto' : '',
          sectionTitle: nextType === 'text' ? (patch.sectionTitle ?? item.sectionTitle) : false,
          applyPageCleanup:
            nextType === 'image' ? (patch.applyPageCleanup ?? item.applyPageCleanup) : false,
        };
      }),
    );
    setDirty(true);
  };

  const updateDraftPercent = (index: number, axis: 'x' | 'y' | 'w' | 'h', rawValue: string) => {
    const parsed = Number.parseFloat(rawValue);
    if (!Number.isFinite(parsed)) return;
    const normalized = Math.max(0, Math.min(1, parsed / 100));
    setDraftAreas((prev) =>
      prev.map((item, idx) => {
        if (idx !== index) return item;
        const nextRect = { ...item.rect };
        if (axis === 'x') {
          nextRect.x = Math.min(normalized, Math.max(0, 1 - nextRect.w));
        } else if (axis === 'y') {
          nextRect.y = Math.min(normalized, Math.max(0, 1 - nextRect.h));
        } else if (axis === 'w') {
          nextRect.w = Math.max(MIN_AREA_SIZE, Math.min(1 - nextRect.x, normalized));
        } else {
          nextRect.h = Math.max(MIN_AREA_SIZE, Math.min(1 - nextRect.y, normalized));
        }
        return { ...item, rect: clampRect(nextRect) };
      }),
    );
    setDirty(true);
  };

  const handleAddArea = () => {
    setDraftAreas((prev) => [
      ...prev,
      {
        type: 'text',
        rect: { x: 0.1, y: 0.1, w: 0.8, h: 0.2 },
        language: 'auto',
        sectionTitle: false,
        applyPageCleanup: false,
      },
    ]);
    setDirty(true);
  };

  const handleRemoveArea = (index: number) => {
    setDraftAreas((prev) => (prev.length <= 1 ? prev : prev.filter((_, idx) => idx !== index)));
    setDirty(true);
  };

  const buttons: DialogButton[] = [
    {
      id: 'close',
      testId: 'ocr-templates-close',
      label: t('ocrEditor.templatesDialog.close'),
      title: t('ocrEditor.templatesDialog.close'),
      onClick: onClose,
    },
  ];

  // Number non-ignored areas 1..K for the miniature layout preview.
  let previewOrder = 0;

  return (
    <Dialog
      title={t('ocrEditor.templatesDialog.caption')}
      buttons={buttons}
      defaultButtonId="close"
      cancelButtonId="close"
      testId="ocr-templates-dialog"
      closeLabel={t('dialog.buttons.close')}
      className="mfbe-ocr-templates-dialog"
    >
      {errorText ? (
        <div className="mfbe-ocr-inline-error" role="alert" data-testid="ocr-templates-error">
          {errorText}
        </div>
      ) : null}

      <div className="mfbe-ocr-templates-layout">
        {/* Left column: Template library list & CRUD actions */}
        <div className="mfbe-ocr-templates-list-col">
          <div className="mfbe-ocr-templates-list-actions">
            <button
              type="button"
              className="mfbe-ocr-tb-btn"
              data-testid="ocr-template-save-current"
              disabled={busy || !activePage || activePage.areas.length === 0}
              {...tip(t('tip.ocrEditor.templates'))}
              onClick={() => void handleSaveCurrent()}
            >
              {t('ocrEditor.templatesDialog.saveCurrentCaption')}
            </button>
          </div>

          <div
            className="mfbe-ocr-templates-listbox"
            role="listbox"
            aria-label={t('ocrEditor.templatesDialog.caption')}
            data-testid="ocr-templates-list"
          >
            {templates.length === 0 ? (
              <p className="mfbe-ocr-muted-hint" data-testid="ocr-templates-empty">
                {t('ocrEditor.templatesDialog.empty')}
              </p>
            ) : (
              templates.map((tpl) => {
                const isSelected = tpl.id === selectedId;
                return (
                  <div
                    key={tpl.id}
                    role="option"
                    aria-selected={isSelected}
                    tabIndex={0}
                    {...tip(t('tip.ocrEditor.templates'))}
                    className={`mfbe-ocr-template-row${isSelected ? ' mfbe-ocr-template-row-selected' : ''}`}
                    data-testid={`ocr-template-item-${tpl.id}`}
                    data-template-name={tpl.name}
                    onClick={() => selectTemplate(tpl)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        selectTemplate(tpl);
                      }
                    }}
                  >
                    <span className="mfbe-ocr-template-name">{tpl.name}</span>
                    <span className="mfbe-ocr-template-meta">
                      {t('ocrEditor.templatesDialog.areasSummary', { count: tpl.areas.length })}
                    </span>
                  </div>
                );
              })
            )}
          </div>

          <div className="mfbe-ocr-templates-list-actions">
            <button
              type="button"
              className="mfbe-ocr-tb-btn"
              data-testid="ocr-template-rename"
              disabled={busy || !selectedTemplate}
              {...tip(t('tip.ocrEditor.templateName'))}
              onClick={() => void handleRename()}
            >
              {t('ocrEditor.templatesDialog.rename')}
            </button>
            <button
              type="button"
              className="mfbe-ocr-tb-btn"
              data-testid="ocr-template-delete"
              disabled={busy || !selectedTemplate}
              {...tip(t('ocrEditor.templatesDialog.delete'))}
              onClick={() => void handleDelete()}
            >
              {t('ocrEditor.templatesDialog.delete')}
            </button>
          </div>
        </div>

        {/* Right column: Miniature visual preview, Apply/Load actions & direct area editor */}
        <div className="mfbe-ocr-templates-detail-col">
          {selectedTemplate ? (
            <>
              <div className="mfbe-ocr-templates-top-row">
                <div
                  className="mfbe-ocr-template-preview"
                  data-testid="ocr-template-preview"
                  aria-hidden="true"
                >
                  {draftAreas.map((area, idx) => {
                    const orderNum = area.type === 'ignored' ? 0 : ++previewOrder;
                    return (
                      <div
                        key={idx}
                        className={`mfbe-ocr-template-preview-box mfbe-ocr-area-${area.type}`}
                        style={{
                          left: `${area.rect.x * 100}%`,
                          top: `${area.rect.y * 100}%`,
                          width: `${area.rect.w * 100}%`,
                          height: `${area.rect.h * 100}%`,
                        }}
                      >
                        {orderNum > 0 ? (
                          <span className="mfbe-ocr-template-preview-num">{orderNum}</span>
                        ) : null}
                      </div>
                    );
                  })}
                </div>

                <div className="mfbe-ocr-templates-action-col">
                  <button
                    type="button"
                    className="mfbe-ocr-tb-btn mfbe-ocr-tb-btn-primary"
                    data-testid="ocr-template-apply"
                    disabled={busy || draftAreas.length === 0 || totalPages === 0}
                    {...tip(t('tip.ocrEditor.templates'))}
                    onClick={() => void handleApply()}
                  >
                    {t('ocrEditor.templatesDialog.apply')}
                  </button>
                  <button
                    type="button"
                    className="mfbe-ocr-tb-btn"
                    data-testid="ocr-template-load-current"
                    disabled={busy || !activePage || draftAreas.length === 0}
                    {...tip(t('tip.ocrEditor.templates'))}
                    onClick={handleLoadToPage}
                  >
                    {t('ocrEditor.templatesDialog.loadToPage')}
                  </button>
                  <button
                    type="button"
                    className="mfbe-ocr-tb-btn"
                    data-testid="ocr-tpl-save-changes"
                    disabled={busy || !dirty || draftAreas.length === 0}
                    {...tip(t('tip.ocrEditor.templates'))}
                    onClick={() => void persistDraftChanges()}
                  >
                    {t('ocrEditor.templatesDialog.saveChanges')}
                  </button>
                </div>
              </div>

              <div className="mfbe-ocr-tpl-table-wrap" data-testid="ocr-template-areas-editor">
                <table className="mfbe-ocr-tpl-table">
                  <thead>
                    <tr>
                      <th>{t('ocrEditor.templatesDialog.colType')}</th>
                      <th>{t('ocrEditor.templatesDialog.colLang')}</th>
                      <th>{t('ocrEditor.templatesDialog.colTitle')}</th>
                      <th>{t('ocrEditor.toolbar.cleanup')}</th>
                      <th>{t('ocrEditor.templatesDialog.colX')}</th>
                      <th>{t('ocrEditor.templatesDialog.colY')}</th>
                      <th>{t('ocrEditor.templatesDialog.colW')}</th>
                      <th>{t('ocrEditor.templatesDialog.colH')}</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {draftAreas.map((area, idx) => {
                      const isTextual = area.type === 'text' || area.type === 'notes';
                      const langMissing =
                        isTextual &&
                        area.language !== '' &&
                        area.language !== 'auto' &&
                        !installedPacks.some((p) => p.code === area.language);
                      return (
                        <tr key={idx} data-testid={`ocr-tpl-area-row-${idx}`}>
                          <td>
                            <select
                              className="mfbe-ocr-tb-select"
                              value={area.type}
                              data-testid={`ocr-tpl-area-type-${idx}`}
                              {...tip(t('tip.ocrEditor.templateField'))}
                              onChange={(event) =>
                                updateDraftArea(idx, {
                                  type: event.target.value as OcrPageAreaType,
                                })
                              }
                            >
                              {AREA_TYPES.map((typeOption) => (
                                <option key={typeOption} value={typeOption}>
                                  {t(`ocrEditor.area.types.${typeOption}`)}
                                </option>
                              ))}
                            </select>
                          </td>
                          <td>
                            <select
                              className="mfbe-ocr-tb-select"
                              disabled={!isTextual}
                              value={isTextual ? area.language || 'auto' : 'auto'}
                              data-testid={`ocr-tpl-area-lang-${idx}`}
                              {...tip(t('tip.ocrEditor.templateField'))}
                              onChange={(event) =>
                                updateDraftArea(idx, { language: event.target.value })
                              }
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
                              {langMissing ? (
                                <option value={area.language}>
                                  {t('ocrEditor.area.languageMissing', { code: area.language })}
                                </option>
                              ) : null}
                            </select>
                          </td>
                          <td className="mfbe-ocr-tpl-cell-center">
                            <input
                              type="checkbox"
                              disabled={area.type !== 'text'}
                              checked={area.type === 'text' && area.sectionTitle}
                              data-testid={`ocr-tpl-area-title-${idx}`}
                              {...tip(t('tip.ocrEditor.sectionTitle'))}
                              onChange={(event) =>
                                updateDraftArea(idx, { sectionTitle: event.target.checked })
                              }
                            />
                          </td>
                          <td className="mfbe-ocr-tpl-cell-center">
                            <input
                              type="checkbox"
                              disabled={area.type !== 'image'}
                              checked={area.type === 'image' && area.applyPageCleanup}
                              data-testid={`ocr-tpl-area-cleanup-${idx}`}
                              {...tip(t('tip.ocrEditor.cleanupToggle'))}
                              onChange={(event) =>
                                updateDraftArea(idx, { applyPageCleanup: event.target.checked })
                              }
                            />
                          </td>
                          <td>
                            <input
                              type="number"
                              className="mfbe-ocr-pct-input"
                              min={0}
                              max={99.5}
                              step={0.5}
                              value={roundPct(area.rect.x)}
                              data-testid={`ocr-tpl-area-x-${idx}`}
                              {...tip(t('tip.ocrEditor.templateField'))}
                              onChange={(event) => updateDraftPercent(idx, 'x', event.target.value)}
                            />
                          </td>
                          <td>
                            <input
                              type="number"
                              className="mfbe-ocr-pct-input"
                              min={0}
                              max={99.5}
                              step={0.5}
                              value={roundPct(area.rect.y)}
                              data-testid={`ocr-tpl-area-y-${idx}`}
                              {...tip(t('tip.ocrEditor.templateField'))}
                              onChange={(event) => updateDraftPercent(idx, 'y', event.target.value)}
                            />
                          </td>
                          <td>
                            <input
                              type="number"
                              className="mfbe-ocr-pct-input"
                              min={0.5}
                              max={100}
                              step={0.5}
                              value={roundPct(area.rect.w)}
                              data-testid={`ocr-tpl-area-w-${idx}`}
                              {...tip(t('tip.ocrEditor.templateField'))}
                              onChange={(event) => updateDraftPercent(idx, 'w', event.target.value)}
                            />
                          </td>
                          <td>
                            <input
                              type="number"
                              className="mfbe-ocr-pct-input"
                              min={0.5}
                              max={100}
                              step={0.5}
                              value={roundPct(area.rect.h)}
                              data-testid={`ocr-tpl-area-h-${idx}`}
                              {...tip(t('tip.ocrEditor.templateField'))}
                              onChange={(event) => updateDraftPercent(idx, 'h', event.target.value)}
                            />
                          </td>
                          <td>
                            <button
                              type="button"
                              className="mfbe-ocr-tb-btn mfbe-ocr-tb-btn-compact"
                              disabled={draftAreas.length <= 1}
                              data-testid={`ocr-tpl-area-remove-${idx}`}
                              {...tip(t('ocrEditor.templatesDialog.removeArea'))}
                              onClick={() => handleRemoveArea(idx)}
                            >
                              {t('ocrEditor.templatesDialog.removeArea')}
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              <div className="mfbe-ocr-tpl-footer-bar">
                <button
                  type="button"
                  className="mfbe-ocr-tb-btn"
                  data-testid="ocr-tpl-add-area"
                  disabled={busy}
                  {...tip(t('tip.ocrEditor.templateField'))}
                  onClick={handleAddArea}
                >
                  {t('ocrEditor.templatesDialog.addArea')}
                </button>
              </div>
            </>
          ) : (
            <p className="mfbe-ocr-muted-hint">{t('ocrEditor.templatesDialog.empty')}</p>
          )}
        </div>
      </div>
    </Dialog>
  );
}
