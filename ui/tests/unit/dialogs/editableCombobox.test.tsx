import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { EditableCombobox } from '@/dialogs/settings/EditableCombobox';
import {
  deduplicateInstalledFonts,
  queryInstalledFontFamilies,
  resetLocalFontsCacheForTest,
} from '@/dialogs/settings/localFonts';

const BODY_FONTS = ['Georgia', 'Segoe UI', 'Liberation Serif', 'Roboto'];

describe('EditableCombobox & localFonts (Feature 029 US2)', () => {
  afterEach(() => {
    cleanup();
    resetLocalFontsCacheForTest();
    delete (window as unknown as { queryLocalFonts?: unknown }).queryLocalFonts;
  });

  it('opens the complete unfiltered option list even when Segoe UI is already selected', () => {
    const onChange = vi.fn();
    render(
      <EditableCombobox
        id="font-input"
        value="Segoe UI"
        onChange={onChange}
        groups={[
          { label: 'Recommended fonts', options: BODY_FONTS },
          { label: 'Installed fonts', options: ['Fira Sans', 'Ubuntu'] },
        ]}
        tooltip="Body font"
        toggleTooltip="Open fonts"
        clearTooltip="Clear font"
        allowClear
        testId="body-font"
      />,
    );

    const input = screen.getByTestId('body-font') as HTMLInputElement;
    expect(input.value).toBe('Segoe UI');
    expect(screen.queryByTestId('body-font-listbox')).not.toBeInTheDocument();

    // Clicking the dropdown toggle MUST display all 6 options without clearing Segoe UI.
    fireEvent.click(screen.getByTestId('body-font-toggle'));
    const listbox = screen.getByTestId('body-font-listbox');
    expect(listbox).toBeInTheDocument();
    const options = screen.getAllByRole('option');
    expect(options).toHaveLength(6);
    expect(options.map((el) => el.textContent)).toEqual([
      'Georgia',
      'Segoe UI',
      'Liberation Serif',
      'Roboto',
      'Fira Sans',
      'Ubuntu',
    ]);
    expect(screen.getByTestId('body-font-group-0')).toHaveTextContent('Recommended fonts');
    expect(screen.getByTestId('body-font-group-1')).toHaveTextContent('Installed fonts');

    // Selecting another option commits it and closes the popup.
    fireEvent.click(options[0]!);
    expect(onChange).toHaveBeenCalledWith('Georgia');
    expect(screen.queryByTestId('body-font-listbox')).not.toBeInTheDocument();
  });

  it('supports Alt+Down / F4, live case-insensitive filtering, keyboard selection, custom stacks, and clear', () => {
    let current = 'Segoe UI';
    const onChange = vi.fn((next: string) => {
      current = next;
    });
    const { rerender } = render(
      <EditableCombobox
        value={current}
        onChange={onChange}
        groups={[{ options: BODY_FONTS }]}
        tooltip="Body font"
        toggleTooltip="Open fonts"
        clearTooltip="Clear font"
        allowClear
        testId="font"
      />,
    );

    const input = screen.getByTestId('font');
    fireEvent.keyDown(input, { key: 'ArrowDown', altKey: true });
    expect(screen.getAllByRole('option')).toHaveLength(4);

    // Typing while open filters case-insensitively.
    fireEvent.change(input, { target: { value: 'ser' } });
    rerender(
      <EditableCombobox
        value={current}
        onChange={onChange}
        groups={[{ options: BODY_FONTS }]}
        tooltip="Body font"
        toggleTooltip="Open fonts"
        clearTooltip="Clear font"
        allowClear
        testId="font"
      />,
    );
    expect(screen.getAllByRole('option').map((el) => el.textContent)).toEqual(['Liberation Serif']);

    // Enter selects the filtered option.
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(current).toBe('Liberation Serif');
    expect(screen.queryByTestId('font-listbox')).not.toBeInTheDocument();

    // Custom multi-family CSS font stack is preserved verbatim.
    fireEvent.change(input, { target: { value: '"My Book Serif", Georgia, serif' } });
    expect(current).toBe('"My Book Serif", Georgia, serif');

    // Clear resets cleanly to empty string (default font).
    rerender(
      <EditableCombobox
        value={current}
        onChange={onChange}
        groups={[{ options: BODY_FONTS }]}
        tooltip="Body font"
        toggleTooltip="Open fonts"
        clearTooltip="Clear font"
        allowClear
        testId="font"
      />,
    );
    fireEvent.click(screen.getByTestId('font-clear'));
    expect(current).toBe('');
  });

  it('Escape closes an open dropdown without losing the typed value and stops propagation', () => {
    const dialogEsc = vi.fn();
    render(
      <div onKeyDown={dialogEsc}>
        <EditableCombobox
          value="Segoe UI"
          onChange={vi.fn()}
          groups={[{ options: BODY_FONTS }]}
          tooltip="Font"
          toggleTooltip="Open"
          testId="esc-font"
        />
      </div>,
    );

    const input = screen.getByTestId('esc-font');
    fireEvent.keyDown(input, { key: 'F4' });
    expect(screen.getByTestId('esc-font-listbox')).toBeInTheDocument();
    dialogEsc.mockClear();
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.queryByTestId('esc-font-listbox')).not.toBeInTheDocument();
    expect(dialogEsc).not.toHaveBeenCalled();
  });

  it('clears filterText on outside-click and toggle close so reopening displays all options (T065)', () => {
    let current = 'Segoe UI';
    const onChange = vi.fn((next: string) => {
      current = next;
    });
    const { rerender } = render(
      <div>
        <button type="button" data-testid="outside-btn">
          Outside
        </button>
        <EditableCombobox
          value={current}
          onChange={onChange}
          groups={[{ options: BODY_FONTS }]}
          tooltip="Body font"
          toggleTooltip="Open fonts"
          testId="reopen-font"
        />
      </div>,
    );

    const input = screen.getByTestId('reopen-font');
    const toggle = screen.getByTestId('reopen-font-toggle');
    fireEvent.click(toggle);
    fireEvent.change(input, { target: { value: 'Rob' } });
    rerender(
      <div>
        <button type="button" data-testid="outside-btn">
          Outside
        </button>
        <EditableCombobox
          value={current}
          onChange={onChange}
          groups={[{ options: BODY_FONTS }]}
          tooltip="Body font"
          toggleTooltip="Open fonts"
          testId="reopen-font"
        />
      </div>,
    );
    expect(screen.getAllByRole('option').map((el) => el.textContent)).toEqual(['Roboto']);

    // Close by clicking outside, then reopen via Alt+ArrowDown -> must NOT stay filtered to "Rob".
    fireEvent.mouseDown(screen.getByTestId('outside-btn'));
    expect(screen.queryByTestId('reopen-font-listbox')).not.toBeInTheDocument();
    fireEvent.keyDown(input, { key: 'ArrowDown', altKey: true });
    expect(screen.getAllByRole('option')).toHaveLength(BODY_FONTS.length);

    // Filter again, close via toggle button, reopen via F4 -> must show all options again.
    fireEvent.change(input, { target: { value: 'Geo' } });
    rerender(
      <div>
        <button type="button" data-testid="outside-btn">
          Outside
        </button>
        <EditableCombobox
          value={current}
          onChange={onChange}
          groups={[{ options: BODY_FONTS }]}
          tooltip="Body font"
          toggleTooltip="Open fonts"
          testId="reopen-font"
        />
      </div>,
    );
    expect(screen.getAllByRole('option')).toHaveLength(1);
    fireEvent.click(toggle);
    expect(screen.queryByTestId('reopen-font-listbox')).not.toBeInTheDocument();
    fireEvent.keyDown(input, { key: 'F4' });
    expect(screen.getAllByRole('option')).toHaveLength(BODY_FONTS.length);

    // T073: Blur / Tab out of the combobox closes the popup and resets filterText.
    fireEvent.change(input, { target: { value: 'Rob' } });
    rerender(
      <div>
        <button type="button" data-testid="outside-btn">
          Outside
        </button>
        <EditableCombobox
          value={current}
          onChange={onChange}
          groups={[{ options: BODY_FONTS }]}
          tooltip="Body font"
          toggleTooltip="Open fonts"
          testId="reopen-font"
        />
      </div>,
    );
    expect(screen.getAllByRole('option')).toHaveLength(1);
    fireEvent.blur(input, { relatedTarget: screen.getByTestId('outside-btn') });
    expect(screen.queryByTestId('reopen-font-listbox')).not.toBeInTheDocument();
    fireEvent.click(toggle);
    expect(screen.getAllByRole('option')).toHaveLength(BODY_FONTS.length);
  });

  it('deduplicates multi-weight local fonts and falls back silently when queryLocalFonts is absent or rejected', async () => {
    // Absent API -> silent empty fallback.
    expect(await queryInstalledFontFamilies()).toEqual([]);

    // Rejected API -> silent empty fallback.
    resetLocalFontsCacheForTest();
    (window as unknown as { queryLocalFonts?: unknown }).queryLocalFonts = vi
      .fn()
      .mockRejectedValue(new Error('NotAllowedError'));
    expect(await queryInstalledFontFamilies()).toEqual([]);

    // Multi-weight & case-duplicate faces -> sorted, unique, cached.
    resetLocalFontsCacheForTest();
    const mockQuery = vi
      .fn()
      .mockResolvedValue([
        { family: 'Ubuntu' },
        { family: 'ubuntu' },
        { family: 'Georgia' },
        { family: 'Fira Sans' },
        { family: 'Fira Sans' },
        { family: '   ' },
      ]);
    (window as unknown as { queryLocalFonts?: unknown }).queryLocalFonts = mockQuery;

    const first = await queryInstalledFontFamilies();
    const second = await queryInstalledFontFamilies();
    expect(mockQuery).toHaveBeenCalledTimes(1);
    expect(first).toEqual(['Fira Sans', 'Georgia', 'Ubuntu']);
    expect(second).toBe(first);

    expect(deduplicateInstalledFonts(['Georgia', 'Segoe UI'], first)).toEqual([
      'Fira Sans',
      'Ubuntu',
    ]);
  });
});
