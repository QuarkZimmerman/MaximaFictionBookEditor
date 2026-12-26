/**
 * Small form controls shared by the Settings pages: a group box (the original dialogs'
 * GROUPBOX), a labelled row, a checkbox field and a number field with range feedback.
 */

import { useId, type ReactNode } from 'react';

import { tip } from '@/app/tooltips';
import { parseAccelerator } from '@/i18n';

export function GroupBox({
  title,
  children,
  testId,
  className,
}: {
  title: string;
  children: ReactNode;
  testId?: string;
  className?: string;
}) {
  return (
    <fieldset
      className={`mfbe-settings-group${className ? ` ${className}` : ''}`}
      data-testid={testId}
    >
      <legend>{title}</legend>
      {children}
    </fieldset>
  );
}

export function FieldRow({
  label,
  htmlFor,
  children,
  className,
  tooltip,
}: {
  label: string;
  htmlFor?: string;
  children: ReactNode;
  className?: string;
  /** Feature 010 (US4, D12): the label shows its control's tooltip too. */
  tooltip?: string;
}) {
  return (
    <div className={`mfbe-settings-row${className ? ` ${className}` : ''}`}>
      <label className="mfbe-settings-label" htmlFor={htmlFor} {...tip(tooltip)}>
        {parseAccelerator(label).text}
      </label>
      {children}
    </div>
  );
}

export function CheckField({
  label,
  checked,
  onChange,
  disabled,
  testId,
  tooltip,
}: {
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  testId?: string;
  /** Feature 010 (US4, D11): what the setting does. */
  tooltip: string;
}) {
  const id = useId();
  return (
    <label className="mfbe-check-field mfbe-settings-check" htmlFor={id} {...tip(tooltip)}>
      <input
        id={id}
        {...tip(tooltip)}
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
        data-testid={testId}
      />
      <span>{parseAccelerator(label).text}</span>
    </label>
  );
}

export function NumberField({
  id,
  value,
  min,
  max,
  onChange,
  testId,
  disabled,
  allowEmpty,
  tooltip,
}: {
  id?: string;
  /** Feature 010 (US4, D11): what the number sets, with its range. */
  tooltip: string;
  /** Current text of the field (kept as typed so an invalid value can be reported). */
  value: string;
  min: number;
  max: number;
  onChange: (text: string) => void;
  testId?: string;
  disabled?: boolean;
  /** An empty field means "default" instead of an error. */
  allowEmpty?: boolean;
}) {
  const number = Number(value);
  const invalid =
    allowEmpty && value.trim() === ''
      ? false
      : !/^\d+$/.test(value.trim()) || number < min || number > max;
  return (
    <input
      id={id}
      {...tip(tooltip)}
      className={`mfbe-inputdialog-input mfbe-number-input${invalid ? ' mfbe-settings-invalid' : ''}`}
      type="number"
      inputMode="numeric"
      min={min}
      max={max}
      step={1}
      value={value}
      disabled={disabled}
      aria-invalid={invalid || undefined}
      onChange={(event) => onChange(event.target.value)}
      data-testid={testId}
    />
  );
}

import { EditableCombobox, type ComboboxOptionGroup } from './EditableCombobox';

/**
 * Editable suggestion combobox used by Settings font pickers (replaces native `<datalist>` which
 * collapses to a single-item bubble in Chromium once a suggested value is selected).
 */
export function SuggestInput({
  id,
  value,
  suggestions,
  extraGroups,
  recommendedGroupLabel,
  placeholder,
  onChange,
  onOpen,
  testId,
  tooltip,
  toggleTooltip,
  clearTooltip,
  allowClear = false,
  emptyLabel,
}: {
  id?: string;
  /** Feature 010 (US4, D11): what the field sets. */
  tooltip: string;
  toggleTooltip?: string;
  clearTooltip?: string;
  allowClear?: boolean;
  emptyLabel?: string;
  value: string;
  suggestions: readonly string[];
  extraGroups?: readonly ComboboxOptionGroup[];
  recommendedGroupLabel?: string;
  placeholder?: string;
  onChange: (value: string) => void;
  onOpen?: () => void;
  testId?: string;
  /** Retained optional prop for backward compatibility with callers. */
  listId?: string;
}) {
  const groups: ComboboxOptionGroup[] = [
    {
      label: extraGroups && extraGroups.length > 0 ? recommendedGroupLabel : undefined,
      options: suggestions,
    },
    ...(extraGroups ?? []),
  ];
  return (
    <EditableCombobox
      id={id}
      value={value}
      onChange={onChange}
      onOpen={onOpen}
      groups={groups}
      placeholder={placeholder}
      tooltip={tooltip}
      toggleTooltip={toggleTooltip ?? tooltip}
      clearTooltip={clearTooltip}
      allowClear={allowClear}
      emptyLabel={emptyLabel}
      testId={testId}
    />
  );
}

/** Colour picker plus the `#rrggbb` text so the value can be typed and tested. */
export function ColorField({
  id,
  value,
  onChange,
  testId,
  tooltip,
}: {
  id?: string;
  value: string;
  onChange: (value: string) => void;
  testId?: string;
  /** Feature 010 (US4, D11): what the colour sets, on the picker and on its text. */
  tooltip: string;
}) {
  const valid = /^#[0-9a-f]{6}$/i.test(value);
  return (
    <span className="mfbe-settings-color">
      <input
        {...tip(tooltip)}
        type="color"
        value={valid ? value.toLowerCase() : '#000000'}
        onChange={(event) => onChange(event.target.value)}
        aria-label={value}
        data-testid={testId ? `${testId}-picker` : undefined}
      />
      <input
        id={id}
        {...tip(tooltip)}
        className={`mfbe-inputdialog-input mfbe-settings-color-text${valid ? '' : ' mfbe-settings-invalid'}`}
        type="text"
        value={value}
        maxLength={7}
        spellCheck={false}
        aria-invalid={!valid || undefined}
        onChange={(event) => onChange(event.target.value)}
        data-testid={testId}
      />
    </span>
  );
}
