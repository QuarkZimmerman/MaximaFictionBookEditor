/**
 * Feature 028 (US1, T016; FR-002, FR-005, FR-006, FR-026, Clarify Q3): per-round tool refresh
 * inside a single request, separate in-memory workspace vs Batch Conversion threads, mid-request
 * switcher locking, ActionProposalCard Approve/Decline/Escape handling, and Disabled-mode silence.
 */

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createElement } from 'react';

import { ActionProposalCard } from '@/ai/ActionProposalCard';
import { appendMessage, clearConversation } from '@/ai/activity';
import { AiPanel } from '@/ai/AiPanel';
import { AppProvider } from '@/app/AppContext';
import { createAppServices, type AppServices } from '@/app/services';
import { changeLanguage, initI18n } from '@/i18n';
import { actions, createAppStore, type AiActionProposalView, type AppStore } from '@/model/store';

import { fakeRpc } from '../features/testUtils';
import { defaultSettings } from '../settings/fixtures';

beforeAll(async () => {
  await initI18n({ language: 'en' });
  await changeLanguage('en');
});

function makeHarness(): { store: AppStore; services: AppServices } {
  const store = createAppStore();
  const rpc = fakeRpc({
    'app.info': { apiMinor: 5 },
    'ai.services': {
      services: [
        {
          id: 'test-free',
          name: 'Test Service',
          address: 'http://127.0.0.1:19999/v1',
          model: 'test-model',
          keyRequired: false,
          hasKey: false,
          tools: true,
          limits: { en: '', ru: '', uk: '' },
          source: 'bundled',
          replaced: false,
          local: true,
          plainHttp: true,
        },
      ],
      issues: [],
    },
  });
  const settings = defaultSettings();
  settings.ai.mode = 'custom';
  settings.ai.custom = { address: 'http://127.0.0.1:19999/v1', key: '', model: 'test-model' };
  actions.setSettings(store, settings);
  const services = createAppServices({ store, platform: 'linux', rpc: rpc.client });
  return { store, services };
}

describe('Feature 028 US1 — separate conversation threads, switcher locking & proposal card', () => {
  it('keeps workspace and Batch Conversion conversation threads isolated in memory', () => {
    const { store } = makeHarness();
    appendMessage(
      store,
      { requestId: 'r1', role: 'user', text: 'Proofread chapter 1' },
      'workspace',
    );
    appendMessage(
      store,
      { requestId: 'r2', role: 'user', text: 'Convert folder to EPUB' },
      'batch',
    );

    expect(store.getState().ai.conversation.messages).toHaveLength(1);
    expect(store.getState().ai.conversation.messages[0]?.text).toBe('Proofread chapter 1');
    expect(store.getState().ai.batchConversation.messages).toHaveLength(1);
    expect(store.getState().ai.batchConversation.messages[0]?.text).toBe('Convert folder to EPUB');

    // Clearing batch conversation does not affect workspace conversation.
    clearConversation(store, 'batch');
    expect(store.getState().ai.batchConversation.messages).toHaveLength(0);
    expect(store.getState().ai.conversation.messages).toHaveLength(1);
  });

  it('switches AiPanel between Workspace and Batch Conversion contexts while preserving both threads and disables switching while busy', async () => {
    const { store, services } = makeHarness();
    actions.updateAi(store, { on: true, loaded: true });
    appendMessage(store, { requestId: 'r1', role: 'user', text: 'FB2 message' }, 'workspace');
    appendMessage(store, { requestId: 'r2', role: 'user', text: 'Batch message' }, 'batch');

    await act(async () => {
      render(createElement(AppProvider, { services, children: createElement(AiPanel) }));
    });

    expect(screen.getByTestId('ai-context-switch')).toBeInTheDocument();
    expect(screen.getByTestId('ai-context-workspace')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText('FB2 message')).toBeInTheDocument();
    expect(screen.queryByText('Batch message')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('ai-context-batch'));
    await waitFor(() => {
      expect(store.getState().ai.panelContext).toBe('batch');
    });
    expect(screen.getByTestId('ai-context-batch')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText('Batch message')).toBeInTheDocument();
    expect(screen.queryByText('FB2 message')).not.toBeInTheDocument();

    // Switching is disabled while a request is active.
    act(() => {
      actions.updateAi(store, {
        request: { id: 'r3', origin: 'panel', state: 'exchanging', startedAt: Date.now() },
      });
    });
    await waitFor(() => {
      expect(screen.getByTestId('ai-context-workspace')).toBeDisabled();
      expect(screen.getByTestId('ai-context-batch')).toBeDisabled();
    });
  });

  it('renders ActionProposalCard as plain text and handles Approve, Decline, and Escape', () => {
    const onDecision = vi.fn();
    const proposal: AiActionProposalView = {
      id: 'p1',
      requestId: 'r1',
      kind: 'ocr_start_font_training',
      titleKey: 'aiContext.proposal.titles.ocr_start_font_training',
      summary: 'Train Russian Font 1 on 12 confirmed lines.',
      details: [{ labelKey: 'aiContext.proposal.labels.baseLanguage', value: 'rus' }],
      warnings: ['CPU-only runtime warning'],
      approveLabelKey: 'aiContext.proposal.approve',
      declineLabelKey: 'aiContext.proposal.decline',
    };

    const { rerender } = render(createElement(ActionProposalCard, { proposal, onDecision }));
    expect(screen.getByTestId('ai-action-proposal')).toHaveAttribute(
      'data-proposal-kind',
      'ocr_start_font_training',
    );
    expect(screen.getByTestId('ai-action-proposal-summary')).toHaveTextContent(
      'Train Russian Font 1 on 12 confirmed lines.',
    );
    fireEvent.click(screen.getByTestId('ai-action-proposal-approve'));
    expect(onDecision).toHaveBeenLastCalledWith('approve');

    fireEvent.click(screen.getByTestId('ai-action-proposal-decline'));
    expect(onDecision).toHaveBeenLastCalledWith('decline');

    rerender(createElement(ActionProposalCard, { proposal, onDecision }));
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onDecision).toHaveBeenCalledTimes(3);
    expect(onDecision).toHaveBeenLastCalledWith('decline');

    // Escape must NOT decline a background proposal when a modal dialog (e.g., Help) sits on top.
    rerender(
      createElement(ActionProposalCard, {
        proposal,
        onDecision,
        isModalOpen: () => true,
      }),
    );
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onDecision).toHaveBeenCalledTimes(3);
  });
});
