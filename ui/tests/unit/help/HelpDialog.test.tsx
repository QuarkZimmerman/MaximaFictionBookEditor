/**
 * Feature 028 (US2, T025; FR-009, FR-012): component tests for the offline built-in `HelpDialog`
 * covering category switching, keyword search, structured section rendering, clickable related
 * topic navigation, EN/RU/UK localized display, zero raw HTML injection, and operation while AI
 * is `Disabled`.
 */

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createElement } from 'react';

import { HelpDialog } from '@/features/help/viewer/HelpDialog';
import { renderSafeInlineText } from '@/features/help/viewer/renderInlineText';
import { changeLanguage, initI18n } from '@/i18n';

beforeAll(async () => {
  await initI18n({ language: 'en' });
});

describe('Feature 028 US2 — offline HelpDialog viewer', () => {
  afterEach(async () => {
    await changeLanguage('en');
  });

  it('renders categories, searches topics, displays structured sections, and jumps via related topic links', async () => {
    await changeLanguage('en');
    const onClose = vi.fn();
    render(createElement(HelpDialog, { initialContext: 'ocr', onClose }));

    await waitFor(() => {
      expect(screen.getByTestId('help-category-manual-ocr')).toBeInTheDocument();
      expect(screen.getByTestId('help-topic-title')).toBeInTheDocument();
    });

    // Filter by category.
    fireEvent.click(screen.getByTestId('help-category-batch-converter'));
    await waitFor(() => {
      expect(screen.getByTestId('help-topic-item-batch-converter-overview')).toBeInTheDocument();
    });

    // Search by keyword across categories.
    fireEvent.click(screen.getByTestId('help-category-all'));
    fireEvent.change(screen.getByTestId('help-search-input'), {
      target: { value: 'scan cleanup' },
    });
    await waitFor(() => {
      expect(screen.getByTestId('help-topic-item-manual-ocr-scan-cleanup')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByTestId('help-topic-item-manual-ocr-scan-cleanup'));

    await waitFor(() => {
      expect(screen.getByTestId('help-section-what-it-is')).toBeInTheDocument();
      expect(screen.getByTestId('help-section-how-to-use')).toBeInTheDocument();
      expect(screen.getByTestId('help-section-related')).toBeInTheDocument();
    });

    // Clicking a related topic link jumps to that topic cleanly.
    const relatedBtn = screen.getByTestId('help-related-ocr-font-training-workflow');
    fireEvent.click(relatedBtn);
    await waitFor(() => {
      expect(screen.getByTestId('help-topic-item-ocr-font-training-workflow')).toHaveAttribute(
        'aria-pressed',
        'true',
      );
    });
  });

  it('displays localized Russian and Ukrainian topics cleanly', async () => {
    for (const lang of ['ru', 'uk'] as const) {
      await act(async () => {
        await changeLanguage(lang);
      });
      const { unmount } = render(
        createElement(HelpDialog, {
          initialTopicId: 'overview-and-modes',
          initialContext: 'global',
          onClose: () => {},
        }),
      );
      await waitFor(() => {
        const title = screen.getByTestId('help-topic-title').textContent ?? '';
        expect(/[А-Яа-яЁёІіЇїЄєҐґ]/.test(title)).toBe(true);
      });
      unmount();
    }
  });

  it('renders inline code and bold safely without creating HTML elements from angle brackets', () => {
    const { container } = render(
      createElement(
        'div',
        null,
        renderSafeInlineText('Use `<p>` with **bold** and <img src=x onerror=alert(1)> safely.'),
      ),
    );
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('code')?.textContent).toBe('<p>');
    expect(container.querySelector('strong')?.textContent).toBe('bold');
    expect(container.textContent).toContain('<img src=x onerror=alert(1)>');
  });
});
