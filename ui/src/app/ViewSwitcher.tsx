/**
 * Description | Body | Source switcher (the original frame's view tabs). Each tab runs the
 * corresponding `view.*` command so the Source-view rules (parse before leaving) apply.
 */

import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { OCR_MODE_VIEWS } from '@/features/ocr/ocrModePolicy';
import { PACKAGE_MODE_VIEWS } from '@/features/package/packageModePolicy';
import { useAppState } from '@/model/store';
import type { ViewId } from '@/rpc/types';

import { useAppRevision, useAppServices, useCommandContext } from './services';
import { tip } from './tooltips';

// Feature 011 (US8): the Styles view after Source.
const VIEWS: readonly ViewId[] = ['description', 'body', 'source', 'styles'];

export function ViewSwitcher() {
  const { t } = useTranslation();
  const services = useAppServices();
  const ctx = useCommandContext();
  const editorMode = useAppState((s) => s.editorMode, services.store);
  const views =
    editorMode === 'ocr' ? OCR_MODE_VIEWS : editorMode === 'package' ? PACKAGE_MODE_VIEWS : VIEWS;
  const viewTip = (view: ViewId) => t(`tip.views.${view}`);
  useAppRevision();

  // Keyboard (T153, ARIA tabs): Left/Right/Home/End move to the neighbouring enabled tab and
  // switch to it (the view commands keep the Source-view "parse before leaving" rule).
  const onKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>, view: ViewId) => {
    const delta =
      event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : (0 as 0 | 1 | -1);
    if (delta === 0 && event.key !== 'Home' && event.key !== 'End') return;
    const enabled = views.filter((candidate) =>
      services.commands.isEnabled(`view.${candidate}`, ctx),
    );
    if (enabled.length === 0) return;
    event.preventDefault();
    const current = enabled.indexOf(view);
    const next =
      event.key === 'Home'
        ? enabled[0]!
        : event.key === 'End'
          ? enabled[enabled.length - 1]!
          : enabled[(current + delta + enabled.length) % enabled.length]!;
    if (next === view) return;
    event.currentTarget.parentElement
      ?.querySelector<HTMLButtonElement>(`[data-testid="view-${next}"]`)
      ?.focus();
    void services.commands.execute(`view.${next}`, ctx);
  };

  const ocrPaneOpen =
    editorMode === 'ocr' && services.commands.isChecked('ocr.toggleVerificationPane', ctx);
  const ocrPaneEnabled =
    editorMode === 'ocr' && services.commands.isEnabled('ocr.toggleVerificationPane', ctx);

  return (
    <div className="mfbe-view-switcher" data-testid="view-switcher">
      <div className="mfbe-view-tabs" role="tablist" aria-label={t('views.switcher')}>
        {views.map((view) => {
          // Feature 010 (FR-040): a view tab says what the view shows.
          const id = `view.${view}`;
          const active = services.commands.isChecked(id, ctx);
          const enabled = services.commands.isEnabled(id, ctx);
          return (
            <button
              key={view}
              type="button"
              role="tab"
              {...tip(viewTip(view))}
              aria-selected={active}
              aria-controls={`panel-${view}`}
              className={`mfbe-view-tab${active ? ' mfbe-view-tab-active' : ''}`}
              data-testid={`view-${view}`}
              disabled={!enabled}
              onClick={() => void services.commands.execute(id, ctx)}
              onKeyDown={(event) => onKeyDown(event, view)}
            >
              {t(`views.${view}.title`)}
            </button>
          );
        })}
      </div>

      {editorMode === 'ocr' ? (
        <button
          type="button"
          className={`mfbe-view-pane-toggle${ocrPaneOpen ? ' mfbe-view-pane-toggle-active' : ''}`}
          aria-pressed={ocrPaneOpen}
          disabled={!ocrPaneEnabled}
          data-testid="ocr-tb-verification-pane"
          {...tip(t('tip.ocrEditor.togglePane'))}
          onClick={() => void services.commands.execute('ocr.toggleVerificationPane', ctx)}
        >
          <svg
            className="mfbe-view-pane-icon"
            width={14}
            height={14}
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth={1.6}
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
            focusable="false"
          >
            <rect x="2" y="2.8" width="12" height="10.4" rx="1.2" />
            <path d="M9.5 2.8v10.4" />
          </svg>
          <span>{t('ocrEditor.verification.title')}</span>
        </button>
      ) : null}
    </div>
  );
}
