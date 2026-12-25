/**
 * Feature 028 (`FR-005`, Clarify Q2 & Q3): reusable in-chat confirmation proposal card for heavy,
 * global, destructive, or disk-affecting AI operations (CPU Font Training, multi-page OCR, Global
 * accuracy rules, deleting a referenced trained font, assembling FB2, and executing Batch
 * Conversion).
 *
 * All model-supplied and derived texts render strictly as React text nodes (`white-space: pre-wrap`,
 * never HTML or Markdown). Lives inside the lazy `ai-assistant` chunk.
 */

import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';

import { tip } from '@/app/tooltips';
import type { AiActionProposalDecision, AiActionProposalView } from '@/model/store';

export interface ActionProposalCardProps {
  proposal: AiActionProposalView;
  onDecision: (decision: AiActionProposalDecision) => void;
  /** Returns true when a modal dialog sits above the panel and owns the Escape key. */
  isModalOpen?: () => boolean;
}

export function ActionProposalCard({ proposal, onDecision, isModalOpen }: ActionProposalCardProps) {
  const { t } = useTranslation();

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (isModalOpen?.() || document.querySelector('[aria-modal="true"]')) return;
      event.preventDefault();
      onDecision('decline');
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isModalOpen, onDecision]);

  return (
    <section
      className="mfbe-ai-action-proposal"
      data-testid="ai-action-proposal"
      data-proposal-id={proposal.id}
      data-proposal-kind={proposal.kind}
      role="region"
      aria-label={t(proposal.titleKey)}
    >
      <div className="mfbe-ai-action-proposal-title" data-testid="ai-action-proposal-title">
        {t(proposal.titleKey)}
      </div>
      <div className="mfbe-ai-action-proposal-summary" data-testid="ai-action-proposal-summary">
        {proposal.summary}
      </div>

      {proposal.details.length > 0 ? (
        <dl className="mfbe-ai-action-proposal-details" data-testid="ai-action-proposal-details">
          {proposal.details.map((row, index) => (
            <div key={`${row.labelKey}-${index}`} className="mfbe-ai-action-proposal-row">
              <dt>{t(row.labelKey)}</dt>
              <dd>{row.value}</dd>
            </div>
          ))}
        </dl>
      ) : null}

      {proposal.warnings.length > 0 ? (
        <ul className="mfbe-ai-action-proposal-warnings" data-testid="ai-action-proposal-warnings">
          {proposal.warnings.map((warning, index) => (
            <li key={index}>{warning}</li>
          ))}
        </ul>
      ) : null}

      <div className="mfbe-ai-action-proposal-actions">
        <button
          {...tip(t('tip.ai.proposalApprove'))}
          type="button"
          className="mfbe-button mfbe-button-default"
          data-testid="ai-action-proposal-approve"
          onClick={() => onDecision('approve')}
        >
          {t(proposal.approveLabelKey)}
        </button>
        <button
          {...tip(t('tip.ai.proposalDecline'))}
          type="button"
          className="mfbe-button"
          data-testid="ai-action-proposal-decline"
          onClick={() => onDecision('decline')}
        >
          {t(proposal.declineLabelKey)}
        </button>
      </div>
    </section>
  );
}
