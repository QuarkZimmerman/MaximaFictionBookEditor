/**
 * Accessible, theme-aware editable combobox replacing native `<datalist>` in Settings
 * (feature 029, US2 / FR-001..FR-004).
 *
 * Unlike Chromium's `<datalist>`, clicking the dropdown button (or pressing Alt+Down / F4) always
 * opens the complete unfiltered option list even when a value such as `Segoe UI` is already
 * selected. Typing filters live case-insensitively while allowing arbitrary custom values.
 */

import { useEffect, useId, useMemo, useRef, useState } from 'react';

import { tip } from '@/app/tooltips';

export interface ComboboxOptionItem {
  value: string;
  label?: string;
  note?: string;
}

export interface ComboboxOptionGroup {
  label?: string;
  options: readonly (string | ComboboxOptionItem)[];
}

export interface EditableComboboxProps {
  id?: string;
  value: string;
  onChange: (value: string) => void;
  groups: readonly ComboboxOptionGroup[];
  placeholder?: string;
  disabled?: boolean;
  tooltip: string;
  toggleTooltip: string;
  clearTooltip?: string;
  allowClear?: boolean;
  emptyLabel?: string;
  testId?: string;
  onOpen?: () => void;
}

interface FlatOption {
  value: string;
  label: string;
  note?: string;
  groupIndex: number;
  groupLabel?: string;
  isFirstInGroup: boolean;
}

function normalizeItem(item: string | ComboboxOptionItem): {
  value: string;
  label: string;
  note?: string;
} {
  if (typeof item === 'string') {
    return { value: item, label: item };
  }
  const label = item.label && item.label.length > 0 ? item.label : item.value;
  const note = item.note && item.note.length > 0 ? item.note : undefined;
  return { value: item.value, label, note };
}

export function EditableCombobox({
  id,
  value,
  onChange,
  groups,
  placeholder,
  disabled = false,
  tooltip,
  toggleTooltip,
  clearTooltip,
  allowClear = false,
  emptyLabel,
  testId,
  onOpen,
}: EditableComboboxProps) {
  const autoId = useId();
  const listId = `${id ?? autoId}-listbox`;
  const [open, setOpen] = useState(false);
  const [filterText, setFilterText] = useState('');
  const [activeIndex, setActiveIndex] = useState(-1);

  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const isOpen = open && !disabled;

  const flatOptions = useMemo<FlatOption[]>(() => {
    const query = filterText.trim().toLowerCase();
    const result: FlatOption[] = [];
    groups.forEach((group, groupIndex) => {
      let addedInGroup = 0;
      for (const raw of group.options) {
        const item = normalizeItem(raw);
        if (
          query.length > 0 &&
          !item.value.toLowerCase().includes(query) &&
          !item.label.toLowerCase().includes(query)
        ) {
          continue;
        }
        result.push({
          value: item.value,
          label: item.label,
          note: item.note,
          groupIndex,
          groupLabel: group.label,
          isFirstInGroup: addedInGroup === 0,
        });
        addedInGroup++;
      }
    });
    return result;
  }, [filterText, groups]);

  const closePopup = () => {
    setOpen(false);
    setFilterText('');
    setActiveIndex(-1);
  };

  useEffect(() => {
    if (!isOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        closePopup();
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    return () => document.removeEventListener('mousedown', onPointerDown);
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen || activeIndex < 0) return;
    const itemEl = listRef.current?.querySelector<HTMLElement>(
      `[data-option-index="${activeIndex}"]`,
    );
    if (typeof itemEl?.scrollIntoView === 'function') {
      itemEl.scrollIntoView({ block: 'nearest' });
    }
  }, [activeIndex, isOpen]);

  const openUnfiltered = () => {
    if (disabled) return;
    setFilterText('');
    onOpen?.();
    const allOptions = groups.flatMap((group) => group.options);
    const matchedIdx = allOptions.findIndex(
      (opt) =>
        (typeof opt === 'string' ? opt : opt.value).toLowerCase() === value.trim().toLowerCase(),
    );
    setActiveIndex(matchedIdx >= 0 ? matchedIdx : 0);
    setOpen(true);
  };

  const commitOption = (nextValue: string) => {
    onChange(nextValue);
    closePopup();
  };

  const hasClearButton = allowClear && !disabled && value.length > 0;
  const activeOptionId =
    isOpen && activeIndex >= 0 && activeIndex < flatOptions.length
      ? `${listId}-opt-${activeIndex}`
      : undefined;

  return (
    <div
      ref={rootRef}
      className={`mfbe-settings-combobox${isOpen ? ' is-open' : ''}${disabled ? ' is-disabled' : ''}`}
      data-testid={testId ? `${testId}-combobox` : undefined}
      onBlurCapture={(event) => {
        const nextTarget = event.relatedTarget as Node | null;
        if (open && (!nextTarget || !rootRef.current?.contains(nextTarget))) {
          closePopup();
        }
      }}
    >
      <input
        ref={inputRef}
        id={id}
        {...tip(tooltip)}
        className="mfbe-inputdialog-input mfbe-settings-combobox-input"
        type="text"
        role="combobox"
        aria-expanded={isOpen}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={activeOptionId}
        value={value}
        disabled={disabled}
        placeholder={placeholder}
        autoComplete="off"
        spellCheck={false}
        data-testid={testId}
        onChange={(event) => {
          const next = event.target.value;
          onChange(next);
          if (open) {
            setFilterText(next);
            setActiveIndex(0);
          }
        }}
        onKeyDown={(event) => {
          if ((event.key === 'ArrowDown' && event.altKey) || event.key === 'F4') {
            event.preventDefault();
            if (isOpen) {
              closePopup();
            } else {
              openUnfiltered();
            }
            return;
          }
          if (isOpen && event.key === 'ArrowDown') {
            event.preventDefault();
            if (flatOptions.length > 0) {
              setActiveIndex((idx) => (idx < 0 ? 0 : Math.min(idx + 1, flatOptions.length - 1)));
            }
            return;
          }
          if (isOpen && event.key === 'ArrowUp') {
            event.preventDefault();
            if (flatOptions.length > 0) {
              setActiveIndex((idx) => (idx <= 0 ? 0 : idx - 1));
            }
            return;
          }
          if (isOpen && event.key === 'Enter') {
            if (activeIndex >= 0 && activeIndex < flatOptions.length) {
              event.preventDefault();
              event.stopPropagation();
              commitOption(flatOptions[activeIndex]!.value);
            } else {
              closePopup();
            }
            return;
          }
          if (isOpen && event.key === 'Escape') {
            // Stop Escape from closing the enclosing Settings dialog while only dismissing the popup.
            event.preventDefault();
            event.stopPropagation();
            closePopup();
          }
        }}
      />
      {hasClearButton ? (
        <button
          type="button"
          className="mfbe-settings-combobox-clear"
          tabIndex={-1}
          aria-label={clearTooltip ?? placeholder ?? 'Clear'}
          {...tip(clearTooltip)}
          data-testid={testId ? `${testId}-clear` : undefined}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => {
            onChange('');
            setFilterText('');
            inputRef.current?.focus();
          }}
        >
          ×
        </button>
      ) : null}
      <button
        type="button"
        className="mfbe-settings-combobox-toggle"
        tabIndex={-1}
        disabled={disabled}
        aria-label={toggleTooltip}
        aria-expanded={isOpen}
        aria-controls={listId}
        {...tip(toggleTooltip)}
        data-testid={testId ? `${testId}-toggle` : undefined}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => {
          if (isOpen) {
            closePopup();
          } else {
            inputRef.current?.focus();
            openUnfiltered();
          }
        }}
      >
        <span className="mfbe-settings-combobox-arrow" aria-hidden="true" />
      </button>

      {isOpen ? (
        <div
          ref={listRef}
          id={listId}
          role="listbox"
          className="mfbe-settings-combobox-popup"
          data-testid={testId ? `${testId}-listbox` : undefined}
        >
          {flatOptions.length === 0 ? (
            <div
              className="mfbe-settings-combobox-empty"
              data-testid={testId ? `${testId}-empty` : undefined}
            >
              {emptyLabel ?? '—'}
            </div>
          ) : (
            flatOptions.map((opt, idx) => {
              const selected = opt.value.toLowerCase() === value.trim().toLowerCase();
              const active = idx === activeIndex;
              return (
                <div key={`${opt.groupIndex}:${opt.value}`}>
                  {opt.isFirstInGroup && opt.groupLabel ? (
                    <div
                      className="mfbe-settings-combobox-group"
                      role="presentation"
                      data-testid={testId ? `${testId}-group-${opt.groupIndex}` : undefined}
                    >
                      {opt.groupLabel}
                    </div>
                  ) : null}
                  <div
                    id={`${listId}-opt-${idx}`}
                    role="option"
                    aria-selected={selected}
                    data-option-index={idx}
                    data-option-value={opt.value}
                    data-testid={testId ? `${testId}-option-${idx}` : undefined}
                    title={opt.label}
                    className={`mfbe-settings-combobox-option${active ? ' is-active' : ''}${selected ? ' is-selected' : ''}`}
                    onMouseDown={(event) => event.preventDefault()}
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={() => {
                      commitOption(opt.value);
                      inputRef.current?.focus();
                    }}
                  >
                    <span className="mfbe-settings-combobox-option-label">{opt.label}</span>
                    {opt.note ? (
                      <span className="mfbe-settings-combobox-option-note">{opt.note}</span>
                    ) : null}
                  </div>
                </div>
              );
            })
          )}
        </div>
      ) : null}
    </div>
  );
}
