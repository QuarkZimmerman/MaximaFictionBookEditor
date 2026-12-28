/**
 * Reusable Page Scope modal dialog for Manual OCR Editor scoped operations
 * (feature 025, T039; FR-013a, FR-016, FR-017, FR-019, FR-020, FR-020a, FR-022).
 *
 * Lives exclusively inside the lazy `ocr-editor` chunk (`src/views/ocr/`). Supports Current page,
 * Selected pages (enabled when > 1 page selected), All pages, Page range M..N, Odd pages (all or
 * in M..N), and Even pages (all or in M..N), plus optional action-specific checkboxes and radio
 * groups (e.g., Overwrite existing recognition, Mark headers/footers Ignored, Replace vs Add).
 */

import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { tip } from '@/app/tooltips';
import { Dialog, type DialogButton } from '@/dialogs/Dialog';
import type { OcrPageScope, OcrPageScopeKind } from '@/features/ocr/workspace/ocrTemplatesHelper';

import './ocrWorkspace.css';

export interface OcrScopeCheckboxSpec {
  id: string;
  label: string;
  defaultChecked: boolean;
  testId?: string;
  tipText?: string;
}

export interface OcrScopeRadioOption {
  value: string;
  label: string;
  testId?: string;
  tipText?: string;
}

export interface OcrScopeRadioGroupSpec {
  id: string;
  label?: string;
  defaultValue: string;
  options: readonly OcrScopeRadioOption[];
}

export interface OcrScopeLanguageOption {
  code: string;
  label: string;
}

export interface OcrScopeLanguageChecklistSpec {
  label: string;
  options: readonly OcrScopeLanguageOption[];
  selectedCodes: readonly string[];
  emptyErrorText: string;
  tipText?: string;
}

export interface OcrScopeDialogOptions {
  caption?: string;
  confirmLabel?: string;
  totalPages: number;
  /** 1-based index of the currently active logical page. */
  activePageNumber: number;
  selectedPageCount: number;
  defaultKind?: OcrPageScopeKind;
  defaultFromPage?: number;
  defaultToPage?: number;
  checkboxes?: readonly OcrScopeCheckboxSpec[];
  radioGroup?: OcrScopeRadioGroupSpec;
  languageChecklist?: OcrScopeLanguageChecklistSpec;
  testId?: string;
}

export interface OcrScopeDialogResult {
  scope: OcrPageScope;
  checkboxes: Record<string, boolean>;
  radioValue: string | null;
  selectedLanguages?: string[];
}

export interface OcrScopeDialogProps extends OcrScopeDialogOptions {
  onResolve: (result: OcrScopeDialogResult | null) => void;
}

export function OcrScopeDialog({
  caption,
  confirmLabel,
  totalPages,
  activePageNumber,
  selectedPageCount,
  defaultKind,
  defaultFromPage,
  defaultToPage,
  checkboxes = [],
  radioGroup,
  languageChecklist,
  testId = 'ocr-scope-dialog',
  onResolve,
}: OcrScopeDialogProps) {
  const { t } = useTranslation();
  const safeTotal = Math.max(1, totalPages);
  const safeActive = Math.max(1, Math.min(safeTotal, activePageNumber));
  const hasMultiSelection = selectedPageCount > 1;

  const initialKind: OcrPageScopeKind =
    defaultKind && (defaultKind !== 'selected' || hasMultiSelection)
      ? defaultKind
      : hasMultiSelection
        ? 'selected'
        : 'current';

  const [kind, setKind] = useState<OcrPageScopeKind>(initialKind);
  const [fromText, setFromText] = useState(() =>
    String(defaultFromPage !== undefined ? Math.max(1, Math.min(safeTotal, defaultFromPage)) : 1),
  );
  const [toText, setToText] = useState(() =>
    String(
      defaultToPage !== undefined ? Math.max(1, Math.min(safeTotal, defaultToPage)) : safeTotal,
    ),
  );
  const [checkedMap, setCheckedMap] = useState<Record<string, boolean>>(() => {
    const init: Record<string, boolean> = {};
    for (const cb of checkboxes) init[cb.id] = cb.defaultChecked;
    return init;
  });
  const [radioValue, setRadioValue] = useState<string | null>(radioGroup?.defaultValue ?? null);
  const [selectedLangs, setSelectedLangs] = useState<string[]>(() =>
    languageChecklist ? [...languageChecklist.selectedCodes] : [],
  );

  const needsRange = kind === 'range' || kind === 'odd' || kind === 'even';
  const hasLanguageChecklist = Boolean(languageChecklist && languageChecklist.options.length > 0);
  const languagesValid = !hasLanguageChecklist || selectedLangs.length > 0;

  const parsedRange = useMemo(() => {
    const from = Number.parseInt(fromText.trim(), 10);
    const to = Number.parseInt(toText.trim(), 10);
    const valid =
      Number.isInteger(from) &&
      Number.isInteger(to) &&
      from >= 1 &&
      to >= 1 &&
      from <= safeTotal &&
      to <= safeTotal &&
      from <= to;
    return { from, to, valid };
  }, [fromText, safeTotal, toText]);

  const canApply = totalPages > 0 && (!needsRange || parsedRange.valid) && languagesValid;

  const handleConfirm = () => {
    if (!canApply) return;
    const scope: OcrPageScope = needsRange
      ? { kind, fromPage: parsedRange.from, toPage: parsedRange.to }
      : { kind };
    onResolve({
      scope,
      checkboxes: { ...checkedMap },
      radioValue,
      ...(hasLanguageChecklist ? { selectedLanguages: selectedLangs } : {}),
    });
  };

  const buttons: DialogButton[] = [
    {
      id: 'apply',
      testId: 'ocr-scope-apply',
      label: confirmLabel ?? t('ocrEditor.scopeDialog.apply'),
      title: t('tip.ocrEditor.scopeOption'),
      disabled: !canApply,
      onClick: handleConfirm,
    },
    {
      id: 'cancel',
      testId: 'ocr-scope-cancel',
      label: t('ocrEditor.scopeDialog.cancel'),
      title: t('ocrEditor.scopeDialog.cancel'),
      onClick: () => onResolve(null),
    },
  ];

  return (
    <Dialog
      title={caption ?? t('ocrEditor.scopeDialog.caption')}
      buttons={buttons}
      defaultButtonId="apply"
      cancelButtonId="cancel"
      testId={testId}
      closeLabel={t('dialog.buttons.close')}
      className="mfbe-ocr-modal-dialog"
    >
      <div className="mfbe-ocr-dialog-section">
        <label className="mfbe-ocr-radio-row" {...tip(t('tip.ocrEditor.scopeOption'))}>
          <input
            type="radio"
            name="ocr-scope-kind"
            value="current"
            checked={kind === 'current'}
            data-testid="ocr-scope-current"
            {...tip(t('tip.ocrEditor.scopeOption'))}
            onChange={() => setKind('current')}
          />
          <span>{t('ocrEditor.scopeDialog.current', { page: safeActive })}</span>
        </label>

        <label
          className={`mfbe-ocr-radio-row${!hasMultiSelection ? ' mfbe-ocr-row-disabled' : ''}`}
          {...tip(t('tip.ocrEditor.scopeOption'))}
        >
          <input
            type="radio"
            name="ocr-scope-kind"
            value="selected"
            checked={kind === 'selected'}
            disabled={!hasMultiSelection}
            data-testid="ocr-scope-selected"
            {...tip(t('tip.ocrEditor.scopeOption'))}
            onChange={() => setKind('selected')}
          />
          <span>{t('ocrEditor.scopeDialog.selected', { count: selectedPageCount })}</span>
        </label>

        <label className="mfbe-ocr-radio-row" {...tip(t('tip.ocrEditor.scopeOption'))}>
          <input
            type="radio"
            name="ocr-scope-kind"
            value="all"
            checked={kind === 'all'}
            data-testid="ocr-scope-all"
            {...tip(t('tip.ocrEditor.scopeOption'))}
            onChange={() => setKind('all')}
          />
          <span>{t('ocrEditor.scopeDialog.all', { total: totalPages })}</span>
        </label>

        <label className="mfbe-ocr-radio-row" {...tip(t('tip.ocrEditor.scopeOption'))}>
          <input
            type="radio"
            name="ocr-scope-kind"
            value="range"
            checked={kind === 'range'}
            data-testid="ocr-scope-range"
            {...tip(t('tip.ocrEditor.scopeOption'))}
            onChange={() => setKind('range')}
          />
          <span>{t('ocrEditor.scopeDialog.range')}</span>
        </label>

        <label className="mfbe-ocr-radio-row" {...tip(t('tip.ocrEditor.scopeParity'))}>
          <input
            type="radio"
            name="ocr-scope-kind"
            value="odd"
            checked={kind === 'odd'}
            data-testid="ocr-scope-odd"
            {...tip(t('tip.ocrEditor.scopeParity'))}
            onChange={() => setKind('odd')}
          />
          <span>{t('ocrEditor.scopeDialog.parityOdd')}</span>
        </label>

        <label className="mfbe-ocr-radio-row" {...tip(t('tip.ocrEditor.scopeParity'))}>
          <input
            type="radio"
            name="ocr-scope-kind"
            value="even"
            checked={kind === 'even'}
            data-testid="ocr-scope-even"
            {...tip(t('tip.ocrEditor.scopeParity'))}
            onChange={() => setKind('even')}
          />
          <span>{t('ocrEditor.scopeDialog.parityEven')}</span>
        </label>

        <div className="mfbe-ocr-range-inputs" data-testid="ocr-scope-range-inputs">
          <label className="mfbe-ocr-range-field" {...tip(t('tip.ocrEditor.scopeFrom'))}>
            <span>{t('ocrEditor.scopeDialog.from')}</span>
            <input
              type="number"
              className="mfbe-ocr-num-input"
              min={1}
              max={safeTotal}
              disabled={!needsRange}
              value={fromText}
              data-testid="ocr-scope-from"
              {...tip(t('tip.ocrEditor.scopeFrom'))}
              onChange={(event) => setFromText(event.target.value)}
            />
          </label>
          <label className="mfbe-ocr-range-field" {...tip(t('tip.ocrEditor.scopeTo'))}>
            <span>{t('ocrEditor.scopeDialog.to')}</span>
            <input
              type="number"
              className="mfbe-ocr-num-input"
              min={1}
              max={safeTotal}
              disabled={!needsRange}
              value={toText}
              data-testid="ocr-scope-to"
              {...tip(t('tip.ocrEditor.scopeTo'))}
              onChange={(event) => setToText(event.target.value)}
            />
          </label>
        </div>
      </div>

      {radioGroup ? (
        <div className="mfbe-ocr-dialog-section mfbe-ocr-dialog-divider">
          {radioGroup.label ? (
            <div className="mfbe-ocr-section-label">{radioGroup.label}</div>
          ) : null}
          {radioGroup.options.map((opt) => (
            <label
              key={opt.value}
              className="mfbe-ocr-radio-row"
              {...tip(opt.tipText ?? t('tip.ocrEditor.scopeOption'))}
            >
              <input
                type="radio"
                name={`ocr-scope-extra-${radioGroup.id}`}
                value={opt.value}
                checked={radioValue === opt.value}
                data-testid={opt.testId ?? `ocr-scope-opt-${opt.value}`}
                {...tip(opt.tipText ?? t('tip.ocrEditor.scopeOption'))}
                onChange={() => setRadioValue(opt.value)}
              />
              <span>{opt.label}</span>
            </label>
          ))}
        </div>
      ) : null}

      {checkboxes.length > 0 ? (
        <div className="mfbe-ocr-dialog-section mfbe-ocr-dialog-divider">
          {checkboxes.map((cb) => (
            <label
              key={cb.id}
              className="mfbe-ocr-checkbox-row"
              {...tip(cb.tipText ?? t('tip.ocrEditor.scopeCheckbox'))}
            >
              <input
                type="checkbox"
                checked={Boolean(checkedMap[cb.id])}
                data-testid={cb.testId ?? `ocr-scope-cb-${cb.id}`}
                {...tip(cb.tipText ?? t('tip.ocrEditor.scopeCheckbox'))}
                onChange={(event) =>
                  setCheckedMap((prev) => ({ ...prev, [cb.id]: event.target.checked }))
                }
              />
              <span>{cb.label}</span>
            </label>
          ))}
        </div>
      ) : null}

      {hasLanguageChecklist && languageChecklist ? (
        <div
          className="mfbe-ocr-dialog-section mfbe-ocr-dialog-divider"
          data-testid="ocr-scope-languages"
        >
          <div className="mfbe-ocr-section-label">{languageChecklist.label}</div>
          <div className="mfbe-ocr-scope-langs-grid">
            {languageChecklist.options.map((opt) => {
              const checked = selectedLangs.includes(opt.code);
              return (
                <label
                  key={opt.code}
                  className="mfbe-ocr-checkbox-row"
                  {...tip(languageChecklist.tipText ?? t('tip.settings.ocr.language'))}
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    data-testid={`ocr-scope-lang-${opt.code}`}
                    {...tip(languageChecklist.tipText ?? t('tip.settings.ocr.language'))}
                    onChange={(event) => {
                      const nextChecked = event.target.checked;
                      setSelectedLangs((prev) =>
                        nextChecked
                          ? [...prev.filter((c) => c !== opt.code), opt.code]
                          : prev.filter((c) => c !== opt.code),
                      );
                    }}
                  />
                  <span>{opt.label}</span>
                </label>
              );
            })}
          </div>
          {!languagesValid ? (
            <div className="mfbe-ocr-scope-langs-error" data-testid="ocr-scope-languages-error">
              {languageChecklist.emptyErrorText}
            </div>
          ) : null}
        </div>
      ) : null}
    </Dialog>
  );
}
