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

  it('uses roving tabindex across panes and supports arrow/page/home/end navigation and detail scrolling', async () => {
    await changeLanguage('en');
    render(createElement(HelpDialog, { initialContext: 'ocr', onClose: () => {} }));

    await waitFor(() => {
      expect(screen.getByTestId('help-category-manual-ocr')).toBeInTheDocument();
      expect(screen.getByTestId('help-topic-title')).toBeInTheDocument();
    });

    // Roving tabindex: exactly one tabbable item in categories, one in topics, detail itself tabbable.
    const catButtons = Array.from(
      screen.getByTestId('help-category-list').querySelectorAll('button'),
    );
    expect(catButtons.filter((btn) => btn.tabIndex === 0)).toHaveLength(1);
    expect(screen.getByTestId('help-category-all').tabIndex).toBe(0);

    const topicButtons = Array.from(
      screen.getByTestId('help-topic-list').querySelectorAll('button'),
    );
    expect(topicButtons.length).toBeGreaterThan(5);
    expect(topicButtons.filter((btn) => btn.tabIndex === 0)).toHaveLength(1);

    const detail = screen.getByTestId('help-topic-detail');
    expect(detail.tabIndex).toBe(0);

    // Search input ArrowDown moves focus into the topics pane.
    const searchInput = screen.getByTestId('help-search-input');
    searchInput.focus();
    fireEvent.keyDown(searchInput, { key: 'ArrowDown' });
    expect(document.activeElement?.getAttribute('data-testid')).toMatch(/^help-topic-item-/);

    // Categories pane: ArrowDown / End / Home / ArrowRight.
    const allCatBtn = screen.getByTestId('help-category-all');
    allCatBtn.focus();
    fireEvent.keyDown(allCatBtn, { key: 'ArrowDown' });
    expect(catButtons[1]).toHaveAttribute('aria-pressed', 'true');
    expect(document.activeElement).toBe(catButtons[1]);

    fireEvent.keyDown(catButtons[1]!, { key: 'End' });
    const lastCat = catButtons[catButtons.length - 1]!;
    expect(lastCat).toHaveAttribute('aria-pressed', 'true');
    expect(document.activeElement).toBe(lastCat);

    fireEvent.keyDown(lastCat, { key: 'Home' });
    expect(allCatBtn).toHaveAttribute('aria-pressed', 'true');
    expect(document.activeElement).toBe(allCatBtn);

    fireEvent.keyDown(allCatBtn, { key: 'ArrowRight' });
    expect(document.activeElement?.getAttribute('data-testid')).toMatch(/^help-topic-item-/);

    // Topics pane: ArrowDown, PageDown, End, Home, ArrowLeft, ArrowRight.
    const firstActiveTopic = document.activeElement as HTMLButtonElement;
    fireEvent.keyDown(firstActiveTopic, { key: 'Home' });
    const freshTopics = Array.from(
      screen.getByTestId('help-topic-list').querySelectorAll('button'),
    );
    expect(freshTopics[0]).toHaveAttribute('aria-pressed', 'true');
    expect(document.activeElement).toBe(freshTopics[0]);

    fireEvent.keyDown(freshTopics[0]!, { key: 'ArrowDown' });
    expect(freshTopics[1]).toHaveAttribute('aria-pressed', 'true');
    expect(document.activeElement).toBe(freshTopics[1]);

    fireEvent.keyDown(freshTopics[1]!, { key: 'PageDown' });
    expect(freshTopics[6]).toHaveAttribute('aria-pressed', 'true');
    expect(document.activeElement).toBe(freshTopics[6]);

    fireEvent.keyDown(freshTopics[6]!, { key: 'PageUp' });
    expect(freshTopics[1]).toHaveAttribute('aria-pressed', 'true');

    fireEvent.keyDown(freshTopics[1]!, { key: 'End' });
    const lastTopic = freshTopics[freshTopics.length - 1]!;
    expect(lastTopic).toHaveAttribute('aria-pressed', 'true');

    fireEvent.keyDown(lastTopic, { key: 'ArrowLeft' });
    expect(document.activeElement).toBe(allCatBtn);

    fireEvent.keyDown(allCatBtn, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(lastTopic);

    // ArrowRight from topics moves focus into the detail pane.
    fireEvent.keyDown(lastTopic, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(detail);

    // Detail pane scrolling via keyboard keys (jsdom geometry stubbed).
    Object.defineProperty(detail, 'scrollHeight', { value: 1200, configurable: true });
    Object.defineProperty(detail, 'clientHeight', { value: 400, configurable: true });
    detail.scrollTop = 0;

    fireEvent.keyDown(detail, { key: 'ArrowDown' });
    expect(detail.scrollTop).toBe(48);

    fireEvent.keyDown(detail, { key: 'PageDown' });
    expect(detail.scrollTop).toBe(48 + 340);

    fireEvent.keyDown(detail, { key: ' ' });
    expect(detail.scrollTop).toBe(48 + 340 + 340);

    fireEvent.keyDown(detail, { key: ' ', shiftKey: true });
    expect(detail.scrollTop).toBe(48 + 340);

    fireEvent.keyDown(detail, { key: 'End' });
    expect(detail.scrollTop).toBe(800);

    fireEvent.keyDown(detail, { key: 'Home' });
    expect(detail.scrollTop).toBe(0);

    fireEvent.keyDown(detail, { key: 'End' });
    expect(detail.scrollTop).toBe(800);

    // ArrowLeft from detail returns focus to active topic, and switching topic resets scrollTop.
    fireEvent.keyDown(detail, { key: 'ArrowLeft' });
    expect(document.activeElement).toBe(lastTopic);
    fireEvent.keyDown(lastTopic, { key: 'Home' });
    await waitFor(() => {
      expect(detail.scrollTop).toBe(0);
    });

    // Related topic buttons also use roving tabindex and arrow navigation.
    await waitFor(() => {
      expect(screen.getByTestId('help-section-related')).toBeInTheDocument();
    });
    const relatedBtns = Array.from(
      screen.getByTestId('help-section-related').querySelectorAll('button'),
    );
    expect(relatedBtns.filter((btn) => btn.tabIndex === 0)).toHaveLength(1);
    if (relatedBtns.length >= 2) {
      relatedBtns[0]!.focus();
      fireEvent.keyDown(relatedBtns[0]!, { key: 'ArrowRight' });
      expect(document.activeElement).toBe(relatedBtns[1]);
      expect(relatedBtns[1]!.tabIndex).toBe(0);
      expect(relatedBtns[0]!.tabIndex).toBe(-1);
    }
  });
});
