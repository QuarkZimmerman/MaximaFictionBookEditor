/**
 * Docked, collapsible **Verification Pane** for Manual OCR Editor mode
 * (feature 025, T040 & T041; FR-021, FR-023).
 *
 * Lives exclusively inside the lazy `ocr-editor` chunk (`src/views/ocr/`). Lists all `Text` and
 * `Notes` areas of the active page in ascending reading order with numbered headers, status and
 * missing-language-pack badges, page-level **Recognize All** (pending & stale non-edited),
 * single-area Recognize, conditional `[ Recognized | Embedded ]` preview + **Copy Embedded Text**
 * controls when the page contains a PDF text layer, live Hunspell spellcheck underlines with
 * right-click suggestions / Ignore all / Add to dictionary, bi-directional area focus sync with
 * `OcrPageView`, and cross-area/cross-page **Next uncertain word** stepping.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { PopupMenu, type PopupMenuItem } from '@/app/PopupMenu';
import { useAppServices, useCommandContext } from '@/app/services';
import { tip } from '@/app/tooltips';
import { addOcrAiAreaRef, requestOcrAiPrompt } from '@/features/ocr/ocrAiChannel';
import { ocrLanguageDisplayName } from '@/features/ocr/ocrLanguageDisplay';
import { activeOcrPage, countOcrUncertainWords } from '@/features/ocr/ocrSessionModel';
import { extractVerificationWordTarget } from '@/features/ocr/workspace/ocrAccuracyHelpers';
import { isPageFullCover } from '@/features/ocr/workspace/ocrAreaGeometry';
import {
  formatLanguageSpecDisplay,
  MULTI_LANGUAGE_PICKER_VALUE,
  parseLanguageTokens,
  projectFontLanguageCode,
  resolveAreaLanguageBadge,
  resolveProjectDefaultLanguageSpec,
} from '@/features/ocr/workspace/ocrFontTrainingHelpers';
import {
  addWordToProjectWordList,
  applyEmbeddedTextToArea,
  countPendingRecognitionAreas,
  editAreaRecognitionText,
  editAreaRecognitionWithStyles,
  effectiveAreaSemanticRole,
  getLastUncertainFocus,
  jumpToNextUncertainWord,
  OCR_SEMANTIC_ROLES,
  openFontTrainingCommand,
  openProjectAccuracyCommand,
  previewEmbeddedText,
  recognizeArea,
  recognizePendingOnPage,
  selectArea,
  selectAreaLanguageWithPrompt,
  setAreaSemanticRole,
  subscribeUncertainFocus,
  toggleVerificationDock,
  useOcrCatalog,
  type OcrUncertainFocusTarget,
} from '@/features/ocr/workspace/ocrWorkspaceCommands';
import { MAX_MENU_SUGGESTIONS } from '@/features/spell';
import type { WordToken } from '@/features/spell/tokenizer';
import { actions, isRunLocked, useAppState } from '@/model/store';
import type {
  KnownLanguagePack,
  OcrAreaRecognition,
  OcrAreaSemanticRole,
  OcrLanguagePack,
  OcrLogicalPage,
  OcrPageArea,
  OcrProjectDocument,
  OcrProjectTrainedFont,
} from '@/rpc/types';

import { OcrIconClose, OcrIconPanelBottom, OcrIconPanelRight } from './OcrToolbarIcons';
import {
  OcrVerificationRichEditor,
  type OcrRichEditorContextMenuInfo,
  type OcrVerificationRichEditorHandle,
} from './OcrVerificationRichEditor';
import { useOcrAreaSpellcheck } from './ocrVerificationSpellcheck';
import './ocrWorkspace.css';

function embeddedCacheKeyFor(sessionId: string, page: OcrLogicalPage, area: OcrPageArea): string {
  const r = area.rect;
  const tr = page.transform;
  const sp = page.split;
  return [
    sessionId,
    page.id,
    area.id,
    r.x.toFixed(4),
    r.y.toFixed(4),
    r.w.toFixed(4),
    r.h.toFixed(4),
    tr.rotationCw,
    tr.skewDeg.toFixed(2),
    tr.crop.left.toFixed(4),
    tr.crop.top.toFixed(4),
    tr.crop.right.toFixed(4),
    tr.crop.bottom.toFixed(4),
    sp.kind,
    sp.ratio.toFixed(4),
  ].join('|');
}

interface EmbeddedPreviewCache {
  key: string;
  available: boolean;
  recognition: OcrAreaRecognition | null;
}

interface TextContextMenuState {
  x: number;
  y: number;
  token: WordToken | null;
  selectionStart: number;
  selectionEnd: number;
}

interface VerificationLanguageOptions {
  autoLanguageLabel: string;
  selectableProjectFonts: readonly OcrProjectTrainedFont[];
  enabledInstalledPacks: readonly OcrLanguagePack[];
  disabledInstalledPacks: readonly OcrLanguagePack[];
  uninstalledKnownPacks: readonly (KnownLanguagePack & { displayName: string })[];
  knownOptionValues: ReadonlySet<string>;
}

interface VerificationCardProps {
  sessionId: string;
  project: OcrProjectDocument;
  page: OcrLogicalPage;
  area: OcrPageArea;
  isSelected: boolean;
  langIssue: 'missing' | 'disabled' | null;
  langOptions: VerificationLanguageOptions;
  runLocked: boolean;
  aiEnabled: boolean;
  registerCard: (areaId: string, el: HTMLDivElement | null) => void;
  registerEditor: (areaId: string, handle: OcrVerificationRichEditorHandle | null) => void;
}

function VerificationCard({
  sessionId,
  project,
  page,
  area,
  isSelected,
  langIssue,
  langOptions,
  runLocked,
  aiEnabled,
  registerCard,
  registerEditor,
}: VerificationCardProps) {
  const { t, i18n } = useTranslation();
  const services = useAppServices();
  const ctx = useCommandContext();
  const editorHandleRef = useRef<OcrVerificationRichEditorHandle | null>(null);

  const pageId = page.id;
  const hasEmbeddedText = page.hasEmbeddedText;
  const text = area.recognition?.text ?? '';
  const styles = useMemo(() => area.recognition?.styles ?? [], [area.recognition?.styles]);
  const uncertainWords = useMemo(
    () => area.recognition?.uncertainWords ?? [],
    [area.recognition?.uncertainWords],
  );
  const effectiveRole = effectiveAreaSemanticRole(area);
  const langBadge = resolveAreaLanguageBadge(t, project, area.language, langIssue, true);

  const [viewMode, setViewMode] = useState<'recognized' | 'embedded'>('recognized');
  const [embeddedCache, setEmbeddedCache] = useState<EmbeddedPreviewCache>({
    key: '',
    available: false,
    recognition: null,
  });
  const [contextMenu, setContextMenu] = useState<TextContextMenuState | null>(null);
  const [menuSuggestions, setMenuSuggestions] = useState<{
    check: string;
    langsKey: string;
    items: string[] | null;
  } | null>(null);

  const effectiveViewMode: 'recognized' | 'embedded' = hasEmbeddedText ? viewMode : 'recognized';
  const cacheKey = embeddedCacheKeyFor(sessionId, page, area);
  const cacheMatches = embeddedCache.key === cacheKey;

  useEffect(() => {
    if (effectiveViewMode !== 'embedded' || !hasEmbeddedText || cacheMatches) return;

    let cancelled = false;
    void previewEmbeddedText(ctx, pageId, area.id)
      .then((res) => {
        if (cancelled) return;
        setEmbeddedCache({
          key: cacheKey,
          available: res.available && res.recognition !== null,
          recognition: res.recognition,
        });
      })
      .catch(() => {
        if (cancelled) return;
        setEmbeddedCache({
          key: cacheKey,
          available: false,
          recognition: null,
        });
      });
    return () => {
      cancelled = true;
    };
  }, [area.id, cacheKey, cacheMatches, ctx, effectiveViewMode, hasEmbeddedText, pageId]);

  const spell = useOcrAreaSpellcheck(
    services.store,
    services.rpc,
    effectiveViewMode === 'recognized' ? text : '',
    langBadge.spellBaseLanguage,
    area.recognition?.detectedLang ?? '',
  );
  const spellLangsKey = spell.langs.join(',');

  const [pendingCaret, setPendingCaret] = useState<{ offset: number; seq: number } | null>(null);

  useEffect(() => {
    if (!pendingCaret) return;
    const raf = requestAnimationFrame(() => {
      editorHandleRef.current?.focus();
      editorHandleRef.current?.setSelectionOffsets(pendingCaret.offset, pendingCaret.offset);
    });
    return () => cancelAnimationFrame(raf);
  }, [pendingCaret]);

  const replaceRange = useCallback(
    (from: number, to: number, replacement: string, label?: string) => {
      const next = text.slice(0, from) + replacement + text.slice(to);
      editAreaRecognitionText(ctx, pageId, area.id, next, {
        coalesce: false,
        ...(label ? { label } : {}),
      });
      const caret = from + replacement.length;
      setPendingCaret((prev) => ({ offset: caret, seq: (prev?.seq ?? 0) + 1 }));
    },
    [area.id, ctx, pageId, text],
  );

  const handleRichContextMenu = useCallback(
    (info: OcrRichEditorContextMenuInfo) => {
      if (runLocked) return;
      selectArea(services.store, area.id);
      const token = spell.enabled ? info.misspelledToken : null;

      setContextMenu({
        x: Math.round(info.clientX),
        y: Math.round(info.clientY),
        token,
        selectionStart: info.selectionStart,
        selectionEnd: info.selectionEnd,
      });

      if (token && spell.feature) {
        const cached = spell.feature.checker.cachedSuggestions(token.check, spell.langs);
        if (cached) {
          setMenuSuggestions({ check: token.check, langsKey: spellLangsKey, items: cached });
        } else {
          setMenuSuggestions({ check: token.check, langsKey: spellLangsKey, items: null });
          void spell.feature.checker
            .suggest(token.check, MAX_MENU_SUGGESTIONS, spell.langs)
            .then((suggestions) => {
              setMenuSuggestions((prev) =>
                prev && prev.check === token.check && prev.langsKey === spellLangsKey
                  ? { ...prev, items: suggestions }
                  : prev,
              );
            });
        }
      } else {
        setMenuSuggestions(null);
      }
    },
    [area.id, runLocked, services.store, spell.enabled, spell.feature, spell.langs, spellLangsKey],
  );

  const contextMenuItems = useMemo<PopupMenuItem[]>(() => {
    if (!contextMenu) return [];
    const items: PopupMenuItem[] = [];
    const { token, selectionStart, selectionEnd } = contextMenu;
    const hasSelection = selectionEnd > selectionStart;

    if (token && spell.feature) {
      const suggestions =
        menuSuggestions &&
        menuSuggestions.check === token.check &&
        menuSuggestions.langsKey === spellLangsKey
          ? menuSuggestions.items
          : (spell.feature.checker.cachedSuggestions(token.check, spell.langs) ?? null);

      if (suggestions === null) {
        items.push({
          id: 'spelling-loading',
          label: t('spell.menu.loading'),
          enabled: false,
          run: () => undefined,
        });
      } else if (suggestions.length === 0) {
        items.push({
          id: 'spelling-none',
          label: t('spell.menu.noSuggestions'),
          enabled: false,
          run: () => undefined,
        });
      } else {
        suggestions.slice(0, MAX_MENU_SUGGESTIONS).forEach((suggestion, idx) => {
          items.push({
            id: `spelling-${idx}`,
            label: suggestion,
            enabled: !runLocked,
            run: () => replaceRange(token.from, token.to, suggestion, suggestion),
          });
        });
      }

      const feature = spell.feature;
      items.push(
        'separator',
        {
          id: 'spelling-ignore-all',
          label: t('spell.menu.ignoreAll'),
          enabled: !runLocked,
          run: () => feature.session.ignoreAll(token.check),
        },
        {
          id: 'spelling-add',
          label: t('dialog.spelling.addToDictionary'),
          enabled: !runLocked,
          run: () => {
            void feature.checker
              .addWord(token.check)
              .then(() =>
                actions.setStatusMessage(
                  services.store,
                  t('spell.status.wordAdded', { word: token.check }),
                ),
              )
              .catch(() => undefined);
          },
        },
        'separator',
      );
    }

    items.push(
      {
        id: 'cut',
        label: t('menu.edit.cut').replace(/&/g, ''),
        enabled: !runLocked && hasSelection,
        run: () => {
          const selected = text.slice(selectionStart, selectionEnd);
          if (selected && navigator.clipboard?.writeText) {
            void navigator.clipboard.writeText(selected).catch(() => undefined);
          }
          replaceRange(selectionStart, selectionEnd, '');
        },
      },
      {
        id: 'copy',
        label: t('menu.edit.copy').replace(/&/g, ''),
        enabled: hasSelection,
        run: () => {
          const selected = text.slice(selectionStart, selectionEnd);
          if (selected && navigator.clipboard?.writeText) {
            void navigator.clipboard.writeText(selected).catch(() => undefined);
          }
        },
      },
      {
        id: 'paste',
        label: t('menu.edit.paste').replace(/&/g, ''),
        enabled: !runLocked,
        run: () => {
          if (!navigator.clipboard?.readText) return;
          void navigator.clipboard
            .readText()
            .then((clip) => {
              if (clip) replaceRange(selectionStart, selectionEnd, clip);
            })
            .catch(() => undefined);
        },
      },
    );

    const accuracyTarget = extractVerificationWordTarget(text, selectionStart, selectionEnd, token);
    items.push(
      'separator',
      {
        id: 'add-word',
        testId: 'ocr-verify-ctx-add-word',
        label: t('ocrTraining.verification.addToBookWordList'),
        tooltip: t('tip.ocrTraining.verifyAddWord'),
        enabled: !runLocked && accuracyTarget.word.length > 0,
        run: () => {
          addWordToProjectWordList(ctx, accuracyTarget.word);
        },
      },
      {
        id: 'add-rule',
        testId: 'ocr-verify-ctx-add-rule',
        label: t('ocrTraining.verification.addSubstitutionRule'),
        tooltip: t('tip.ocrTraining.verifyAddRule'),
        enabled: !runLocked && accuracyTarget.findText.length > 0,
        run: () => {
          void openProjectAccuracyCommand(ctx, {
            initialTab: 'rules',
            prefillFind: accuracyTarget.findText,
          });
        },
      },
    );

    if (aiEnabled) {
      const hasRecognition = area.recognition !== null;
      const ref = { pageId, areaId: area.id };
      const selectedSnippet = hasSelection ? text.slice(selectionStart, selectionEnd) : '';
      const aiItems: PopupMenuItem[] = [];
      if (hasSelection && selectedSnippet.trim().length > 0) {
        aiItems.push({
          id: 'askSelection',
          label: t('ocrEditor.ai.contextMenu.askSelection'),
          enabled: !runLocked && hasRecognition,
          run: () =>
            requestOcrAiPrompt(ctx, services.commands, {
              target: ref,
              selectionExcerpt: selectedSnippet,
            }),
        });
      }
      aiItems.push(
        {
          id: 'askArea',
          label: t('ocrEditor.ai.contextMenu.askArea'),
          enabled: !runLocked && hasRecognition,
          run: () => requestOcrAiPrompt(ctx, services.commands, { target: ref }),
        },
        {
          id: 'referenceArea',
          label: t('ocrEditor.ai.contextMenu.referenceArea'),
          enabled: !runLocked,
          run: () => {
            addOcrAiAreaRef(services.store, ref);
            if (!services.store.getState().ai.visible) {
              void services.commands.execute('ai.toggle', ctx);
            }
          },
        },
        'separator',
        {
          id: 'proofreadArea',
          label: t('ocrEditor.ai.contextMenu.proofreadArea'),
          enabled: !runLocked && hasRecognition,
          run: () =>
            requestOcrAiPrompt(ctx, services.commands, {
              target: ref,
              instruction: t('ocrEditor.ai.prompts.proofreadArea', { areaId: area.id }),
              autoSend: true,
            }),
        },
        {
          id: 'fixUncertain',
          label: t('ocrEditor.ai.contextMenu.fixUncertain'),
          enabled: !runLocked && uncertainWords.length > 0,
          run: () =>
            requestOcrAiPrompt(ctx, services.commands, {
              target: ref,
              instruction: t('ocrEditor.ai.prompts.fixUncertain', { areaId: area.id }),
              autoSend: true,
            }),
        },
        {
          id: 'fixLineBreaks',
          label: t('ocrEditor.ai.contextMenu.fixLineBreaks'),
          enabled: !runLocked && hasRecognition,
          run: () =>
            requestOcrAiPrompt(ctx, services.commands, {
              target: ref,
              instruction: t('ocrEditor.ai.prompts.fixLineBreaks', { areaId: area.id }),
              autoSend: true,
            }),
        },
      );
      items.push('separator', {
        id: 'ai',
        label: t('ocrEditor.ai.contextMenu.submenu'),
        enabled: !runLocked,
        run: () => undefined,
        items: aiItems,
      });
    }

    return items;
  }, [
    aiEnabled,
    area.id,
    area.recognition,
    contextMenu,
    ctx,
    menuSuggestions,
    pageId,
    replaceRange,
    runLocked,
    services.commands,
    services.store,
    spell.feature,
    spell.langs,
    spellLangsKey,
    t,
    text,
    uncertainWords.length,
  ]);

  const handleCopyEmbedded = async () => {
    selectArea(services.store, area.id);
    const preloaded = cacheMatches && embeddedCache.available ? embeddedCache.recognition : null;
    const copied = await applyEmbeddedTextToArea(ctx, pageId, area.id, preloaded);
    if (copied) {
      setViewMode('recognized');
    }
  };

  const embeddedUnavailableKnown = cacheMatches && !embeddedCache.available;
  const embeddedText = cacheMatches ? (embeddedCache.recognition?.text ?? '') : '';

  return (
    <div
      ref={(el) => registerCard(area.id, el)}
      className={`mfbe-ocr-verify-card${isSelected ? ' mfbe-ocr-verify-card-selected' : ''}`}
      data-testid={`ocr-verify-card-${area.id}`}
      data-area-id={area.id}
      data-semantic-role={effectiveRole}
      data-selected={isSelected ? 'true' : 'false'}
      onMouseDown={() => selectArea(services.store, area.id)}
    >
      <div className="mfbe-ocr-verify-card-header">
        <div className="mfbe-ocr-verify-card-badges">
          <span className="mfbe-ocr-badge mfbe-ocr-badge-order">{area.order}</span>
          <span className="mfbe-ocr-badge mfbe-ocr-badge-type">
            {t(`ocrEditor.area.types.${area.type}`)}
          </span>
          {area.type === 'text' ? (
            <select
              className="mfbe-ocr-verify-role-select"
              data-testid={`ocr-verify-role-${area.id}`}
              aria-label={t('ocrEditor.toolbar.roleLabel')}
              disabled={runLocked}
              value={effectiveRole}
              {...tip(t('tip.ocrEditor.semanticRole'))}
              onMouseDown={(event) => event.stopPropagation()}
              onClick={(event) => event.stopPropagation()}
              onChange={(event) => {
                selectArea(services.store, area.id);
                setAreaSemanticRole(
                  ctx,
                  pageId,
                  area.id,
                  event.target.value as OcrAreaSemanticRole,
                );
              }}
            >
              {OCR_SEMANTIC_ROLES.map((role) => (
                <option key={role} value={role}>
                  {t(`ocrEditor.area.roles.${role}`)}
                </option>
              ))}
            </select>
          ) : null}
          <select
            className={`mfbe-ocr-verify-lang-select${langIssue ? ' mfbe-ocr-verify-lang-select-warn' : langBadge.isProjectFont ? ' mfbe-ocr-verify-lang-select-project-font' : ''}`}
            data-testid={`ocr-verify-lang-${area.id}`}
            data-project-font={langBadge.isProjectFont ? 'true' : undefined}
            data-lang-issue={langIssue ?? undefined}
            aria-label={t('ocrEditor.toolbar.languageLabel')}
            disabled={runLocked}
            value={area.language || 'auto'}
            {...tip(t('tip.ocrEditor.areaLanguage'))}
            onMouseDown={(event) => event.stopPropagation()}
            onClick={(event) => event.stopPropagation()}
            onChange={(event) => {
              selectArea(services.store, area.id);
              void selectAreaLanguageWithPrompt(ctx, pageId, area.id, event.target.value);
            }}
          >
            <option value="auto">{langOptions.autoLanguageLabel}</option>
            <option value={MULTI_LANGUAGE_PICKER_VALUE}>
              {t('ocrTraining.multiLang.pickerOption')}
            </option>
            {langOptions.selectableProjectFonts.length > 0 ? (
              <optgroup label={t('ocrTraining.picker.projectFontsGroup')}>
                {langOptions.selectableProjectFonts.map((font) => (
                  <option key={font.id} value={projectFontLanguageCode(font.id)}>
                    {t('ocrTraining.picker.projectFontOption', {
                      name: font.name,
                      base: font.baseLanguage,
                    })}
                  </option>
                ))}
              </optgroup>
            ) : null}
            {langOptions.enabledInstalledPacks.length > 0 ? (
              <optgroup label={t('ocrTraining.picker.installedGroup')}>
                {langOptions.enabledInstalledPacks.map((pack) => {
                  const name = ocrLanguageDisplayName(t, i18n, pack.code, pack.fb2Lang);
                  return (
                    <option key={pack.code} value={pack.code}>
                      {`${name} (${pack.code})`}
                    </option>
                  );
                })}
              </optgroup>
            ) : null}
            {langOptions.disabledInstalledPacks.length > 0 ? (
              <optgroup label={t('ocrTraining.picker.disabledGroup')}>
                {langOptions.disabledInstalledPacks.map((pack) => {
                  const name = ocrLanguageDisplayName(t, i18n, pack.code, pack.fb2Lang);
                  return (
                    <option key={pack.code} value={pack.code}>
                      {t('ocrTraining.picker.disabledOption', { name, code: pack.code })}
                    </option>
                  );
                })}
              </optgroup>
            ) : null}
            {langOptions.uninstalledKnownPacks.length > 0 ? (
              <optgroup label={t('ocrTraining.picker.notInstalledGroup')}>
                {langOptions.uninstalledKnownPacks.map((kp) => (
                  <option key={kp.code} value={kp.code}>
                    {`${kp.displayName} (${kp.code})`}
                  </option>
                ))}
              </optgroup>
            ) : null}
            {area.language &&
            area.language !== 'auto' &&
            !langOptions.knownOptionValues.has(area.language) ? (
              <option value={area.language}>{langBadge.label}</option>
            ) : null}
          </select>
          {area.recognition?.userEdited ? (
            <span
              className="mfbe-ocr-badge mfbe-ocr-badge-edited"
              data-testid={`ocr-verify-edited-${area.id}`}
            >
              {t('ocrEditor.area.editedBadge')}
            </span>
          ) : null}
          {area.recognition?.stale ? (
            <span
              className="mfbe-ocr-badge mfbe-ocr-badge-stale"
              data-testid={`ocr-verify-stale-${area.id}`}
            >
              {t('ocrEditor.area.staleBadge')}
            </span>
          ) : null}
          {uncertainWords.length > 0 ? (
            <span
              className="mfbe-ocr-badge mfbe-ocr-badge-warn"
              data-testid={`ocr-verify-uncertain-${area.id}`}
            >
              {t('ocrEditor.verification.uncertainCount', { count: uncertainWords.length })}
            </span>
          ) : null}
        </div>

        <div className="mfbe-ocr-verify-card-actions">
          <button
            type="button"
            className="mfbe-ocr-tb-btn mfbe-ocr-tb-btn-compact"
            disabled={runLocked}
            data-testid={`ocr-verify-recognize-${area.id}`}
            {...tip(t('tip.ocrEditor.recognizeSelectedArea'))}
            onClick={(event) => {
              event.stopPropagation();
              selectArea(services.store, area.id);
              setViewMode('recognized');
              void recognizeArea(ctx, pageId, area.id, { reRecognize: area.recognition !== null });
            }}
          >
            {t(
              area.recognition
                ? 'ocrEditor.area.context.reRecognize'
                : 'ocrEditor.verification.recognizeNow',
            )}
          </button>
          <button
            type="button"
            className="mfbe-ocr-tb-btn mfbe-ocr-tb-btn-compact"
            disabled={runLocked}
            data-testid={`ocr-verify-train-font-${area.id}`}
            {...tip(t('tip.ocrTraining.trainAreaFont'))}
            onClick={(event) => {
              event.stopPropagation();
              selectArea(services.store, area.id);
              void openFontTrainingCommand(ctx, {
                initialPageId: pageId,
                initialAreaId: area.id,
                mode: 'area',
              });
            }}
          >
            {t('ocrTraining.verification.trainFont')}
          </button>
          {aiEnabled ? (
            <button
              type="button"
              className="mfbe-ocr-tb-btn mfbe-ocr-tb-btn-compact"
              disabled={runLocked || !area.recognition}
              data-testid={`ocr-verify-ai-${area.id}`}
              {...tip(
                area.recognition ? t('tip.ocrEditor.askAiArea') : t('ocrEditor.ai.noActiveArea'),
              )}
              onClick={(event) => {
                event.stopPropagation();
                selectArea(services.store, area.id);
                requestOcrAiPrompt(ctx, services.commands, {
                  target: { pageId, areaId: area.id },
                });
              }}
            >
              {t('ocrEditor.ai.askButton')}
            </button>
          ) : null}
        </div>
      </div>

      {hasEmbeddedText ? (
        <div
          className="mfbe-ocr-verify-source-bar"
          data-testid={`ocr-verify-embedded-bar-${area.id}`}
        >
          <div
            className="mfbe-ocr-inline-tabs"
            role="tablist"
            aria-label={t('ocrEditor.verification.sourceSwitcherAria')}
          >
            <button
              type="button"
              role="tab"
              aria-selected={effectiveViewMode === 'recognized'}
              className={`mfbe-ocr-inline-tab${effectiveViewMode === 'recognized' ? ' mfbe-ocr-inline-tab-active' : ''}`}
              data-testid={`ocr-verify-tab-recognized-${area.id}`}
              {...tip(t('tip.ocrEditor.verificationTabRecognized'))}
              onClick={(event) => {
                event.stopPropagation();
                setViewMode('recognized');
              }}
            >
              {t('ocrEditor.verification.tabRecognized')}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={effectiveViewMode === 'embedded'}
              className={`mfbe-ocr-inline-tab${effectiveViewMode === 'embedded' ? ' mfbe-ocr-inline-tab-active' : ''}`}
              data-testid={`ocr-verify-tab-embedded-${area.id}`}
              {...tip(t('tip.ocrEditor.verificationTabEmbedded'))}
              onClick={(event) => {
                event.stopPropagation();
                setViewMode('embedded');
              }}
            >
              {t('ocrEditor.verification.tabEmbedded')}
            </button>
          </div>

          <button
            type="button"
            className="mfbe-ocr-tb-btn mfbe-ocr-tb-btn-compact"
            disabled={runLocked || embeddedUnavailableKnown}
            data-testid={`ocr-verify-extract-${area.id}`}
            {...tip(
              embeddedUnavailableKnown
                ? t('ocrEditor.verification.embeddedEmpty')
                : t('tip.ocrEditor.copyEmbeddedText'),
            )}
            onClick={(event) => {
              event.stopPropagation();
              void handleCopyEmbedded();
            }}
          >
            {t('ocrEditor.verification.copyEmbedded')}
          </button>
        </div>
      ) : null}

      {effectiveViewMode === 'embedded' ? (
        <div
          className="mfbe-ocr-verify-embedded-wrap"
          data-testid={`ocr-verify-embedded-panel-${area.id}`}
        >
          {!cacheMatches ? (
            <p
              className="mfbe-ocr-verify-embedded-notice"
              data-testid={`ocr-verify-embedded-loading-${area.id}`}
            >
              {t('ocrEditor.verification.embeddedLoading')}
            </p>
          ) : !embeddedCache.available ? (
            <p
              className="mfbe-ocr-verify-embedded-notice"
              data-testid={`ocr-verify-embedded-empty-${area.id}`}
            >
              {t('ocrEditor.verification.embeddedEmpty')}
            </p>
          ) : (
            <textarea
              className="mfbe-ocr-verify-textarea mfbe-ocr-verify-textarea-readonly"
              rows={Math.max(3, Math.min(10, embeddedText.split('\n').length + 1))}
              readOnly
              value={embeddedText}
              data-testid={`ocr-verify-embedded-text-${area.id}`}
              {...tip(t('tip.ocrEditor.embeddedPreview'))}
            />
          )}
        </div>
      ) : (
        <OcrVerificationRichEditor
          ref={(handle) => {
            editorHandleRef.current = handle;
            registerEditor(area.id, handle);
          }}
          mode="area"
          text={text}
          styles={styles}
          disabled={runLocked}
          placeholder={
            !area.recognition
              ? t('ocrEditor.verification.unrecognizedHint')
              : !area.recognition.userEdited && area.recognition.text.trim().length === 0
                ? t('ocrEditor.verification.emptyRecognizedHint')
                : t('ocrEditor.verification.textPlaceholder')
          }
          testId={`ocr-verify-textarea-${area.id}`}
          toolbarTestIdPrefix={`ocr-verify-style-${area.id}`}
          ariaLabel={t('ocrEditor.verification.title')}
          tooltip={t('tip.ocrEditor.verificationText')}
          uncertainWords={uncertainWords}
          misspelledTokens={spell.misspelledTokens}
          areaIdForMarkers={area.id}
          onFocus={() => selectArea(services.store, area.id)}
          onContextMenuRequest={handleRichContextMenu}
          onChange={(nextText, nextStyles, meta) =>
            editAreaRecognitionWithStyles(ctx, pageId, area.id, nextText, nextStyles, {
              coalesce: !meta.styleOnly,
            })
          }
        />
      )}

      {contextMenu ? (
        <PopupMenu
          testId="ocr-verify-context-menu"
          ariaLabel={t('ocrEditor.verification.title')}
          position={{ x: contextMenu.x, y: contextMenu.y }}
          onClose={() => setContextMenu(null)}
          items={contextMenuItems}
        />
      ) : null}
    </div>
  );
}

export function OcrVerificationPane() {
  const { t, i18n } = useTranslation();
  const services = useAppServices();
  const ctx = useCommandContext();
  const ocrState = useAppState((s) => s.ocrState, services.store);
  const runLocked = useAppState(isRunLocked, services.store);
  const aiEnabled = useAppState(
    (s) => s.settings?.ai?.mode !== undefined && s.settings.ai.mode !== 'disabled',
    services.store,
  );
  const enabledLanguages = useAppState((s) => s.settings?.ocr?.enabledLanguages, services.store);
  const {
    packs: installedPacks,
    knownPacks,
    loaded: catalogLoaded,
  } = useOcrCatalog(services.rpc, services.store);

  const bodyRef = useRef<HTMLDivElement>(null);
  const cardRefs = useRef(new Map<string, HTMLDivElement>());
  const editorRefs = useRef(new Map<string, OcrVerificationRichEditorHandle>());
  const handledFocusSeqRef = useRef(0);
  const handledRevealSeqRef = useRef(0);

  const page = activeOcrPage(ocrState);
  const dock = ocrState?.verificationDock ?? 'hidden';
  const selectedAreaId = ocrState?.selectedAreaId ?? null;
  const selectedAreaRevealSeq = ocrState?.selectedAreaRevealSeq ?? 0;
  const fullCoverPageId = page && isPageFullCover(page, ocrState?.project.cover) ? page.id : null;

  const installedCodeSet = useMemo(
    () => new Set(installedPacks.map((pack) => pack.code)),
    [installedPacks],
  );
  const enabledCodeSet = useMemo(
    () => (enabledLanguages ? new Set(enabledLanguages) : null),
    [enabledLanguages],
  );

  const ocrProject = ocrState?.project ?? null;
  const projectDefaultSpec = useMemo(
    () => resolveProjectDefaultLanguageSpec(ocrProject),
    [ocrProject],
  );
  const langOptions = useMemo<VerificationLanguageOptions>(() => {
    const autoLanguageLabel = projectDefaultSpec
      ? t('ocrTraining.area.languageAutoDefaultFont', {
          name: formatLanguageSpecDisplay(ocrProject, projectDefaultSpec).label,
        })
      : t('ocrEditor.area.languageAuto');
    const selectableProjectFonts = (ocrProject?.trainedFonts ?? []).filter((f) => f.hasModel);
    const enabledInstalledPacks = installedPacks.filter(
      (pack) => enabledCodeSet === null || enabledCodeSet.has(pack.code),
    );
    const disabledInstalledPacks = installedPacks.filter(
      (pack) => enabledCodeSet !== null && !enabledCodeSet.has(pack.code),
    );
    const uninstalledKnownPacks = knownPacks
      .filter((kp) => !installedCodeSet.has(kp.code))
      .map((kp) => ({
        ...kp,
        displayName: ocrLanguageDisplayName(t, i18n, kp.code, kp.fb2Lang),
      }))
      .sort((a, b) => a.displayName.localeCompare(b.displayName, i18n.language || 'en'));
    const knownOptionValues = new Set<string>([
      'auto',
      ...selectableProjectFonts.map((f) => projectFontLanguageCode(f.id)),
      ...installedPacks.map((p) => p.code),
      ...uninstalledKnownPacks.map((kp) => kp.code),
    ]);
    return {
      autoLanguageLabel,
      selectableProjectFonts,
      enabledInstalledPacks,
      disabledInstalledPacks,
      uninstalledKnownPacks,
      knownOptionValues,
    };
  }, [
    enabledCodeSet,
    i18n,
    installedCodeSet,
    installedPacks,
    knownPacks,
    ocrProject,
    projectDefaultSpec,
    t,
  ]);

  const textualAreas = useMemo(() => {
    if (!page) return [];
    return page.areas.filter((a) => a.type === 'text').sort((a, b) => a.order - b.order);
  }, [page]);

  const pendingRecognitionCount = useMemo(
    () => countPendingRecognitionAreas(page, fullCoverPageId),
    [fullCoverPageId, page],
  );

  const pageUncertainTotal = useMemo(
    () => textualAreas.reduce((sum, a) => sum + (a.recognition?.uncertainWords.length ?? 0), 0),
    [textualAreas],
  );
  const projectUncertainTotal = useMemo(() => countOcrUncertainWords(ocrState), [ocrState]);

  const scrollCardIntoView = useCallback((areaId: string) => {
    const card = cardRefs.current.get(areaId);
    if (!card) return;
    const container = bodyRef.current;
    if (container) {
      const cRect = container.getBoundingClientRect();
      const elRect = card.getBoundingClientRect();
      if (cRect.height > 0 && elRect.height > 0) {
        const pad = 8;
        if (elRect.top >= cRect.top && elRect.bottom <= cRect.bottom) {
          return;
        }
        if (elRect.height >= cRect.height - pad * 2 || elRect.top < cRect.top) {
          container.scrollTop = Math.max(0, container.scrollTop + (elRect.top - cRect.top - pad));
        } else if (elRect.bottom > cRect.bottom) {
          container.scrollTop = Math.max(
            0,
            container.scrollTop + (elRect.bottom - cRect.bottom + pad),
          );
        }
        return;
      }
    }
    if (typeof card.scrollIntoView === 'function') {
      card.scrollIntoView({ block: 'nearest' });
    }
  }, []);

  const hasSelectedCard = useMemo(
    () => Boolean(selectedAreaId && textualAreas.some((a) => a.id === selectedAreaId)),
    [selectedAreaId, textualAreas],
  );

  // Scroll the selected card into view inside `.mfbe-ocr-verify-body` whenever selection changes
  // from the page canvas (including re-clicking an already-selected area via `selectedAreaRevealSeq`,
  // converting an Ignored/Image area to Text, or reopening the pane).
  useEffect(() => {
    if (!selectedAreaId || !hasSelectedCard || dock === 'hidden') return;
    const isExplicitReveal = selectedAreaRevealSeq !== handledRevealSeqRef.current;
    handledRevealSeqRef.current = selectedAreaRevealSeq;
    // Skip scrolling when the user clicked directly inside the card (which leaves revealSeq
    // unchanged and already has the card under their pointer).
    const activeInsideCard =
      typeof document !== 'undefined' &&
      Boolean(cardRefs.current.get(selectedAreaId)?.contains(document.activeElement));
    if (!isExplicitReveal && activeInsideCard) return;

    scrollCardIntoView(selectedAreaId);
    let rafId: number | null = null;
    if (typeof requestAnimationFrame === 'function') {
      rafId = requestAnimationFrame(() => scrollCardIntoView(selectedAreaId));
    }
    return () => {
      if (rafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId);
      }
    };
  }, [dock, hasSelectedCard, page?.id, scrollCardIntoView, selectedAreaId, selectedAreaRevealSeq]);

  // Apply Next Uncertain Word focus + text range selection whenever emitted.
  useEffect(() => {
    const applyFocus = (target: OcrUncertainFocusTarget | null) => {
      if (!target || !page || target.pageId !== page.id) return;
      if (target.seq === handledFocusSeqRef.current) return;
      handledFocusSeqRef.current = target.seq;
      const run = () => {
        scrollCardIntoView(target.areaId);
        const editor = editorRefs.current.get(target.areaId);
        if (editor) {
          editor.focus();
          editor.setSelectionOffsets(target.start, target.end);
        }
      };
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(run);
      } else {
        run();
      }
    };

    applyFocus(getLastUncertainFocus(services.store));
    return subscribeUncertainFocus(services.store, applyFocus);
  }, [page, scrollCardIntoView, services.store]);

  const registerCard = useCallback((areaId: string, el: HTMLDivElement | null) => {
    if (el) cardRefs.current.set(areaId, el);
    else cardRefs.current.delete(areaId);
  }, []);

  const registerEditor = useCallback(
    (areaId: string, handle: OcrVerificationRichEditorHandle | null) => {
      if (handle) editorRefs.current.set(areaId, handle);
      else editorRefs.current.delete(areaId);
    },
    [],
  );

  if (!ocrState || !page || dock === 'hidden') return null;

  return (
    <aside
      className={`mfbe-ocr-verify-pane mfbe-ocr-verify-pane-${dock}`}
      aria-label={t('ocrEditor.verification.title')}
      data-testid="ocr-verification-pane"
      data-dock={dock}
    >
      <div className="mfbe-ocr-verify-header">
        <div className="mfbe-ocr-verify-title-group">
          <span className="mfbe-ocr-verify-title">{t('ocrEditor.verification.title')}</span>
          {pageUncertainTotal > 0 ? (
            <span
              className="mfbe-ocr-pill mfbe-ocr-pill-transform"
              data-testid="ocr-verify-page-uncertain"
            >
              {t('ocrEditor.verification.uncertainCount', { count: pageUncertainTotal })}
            </span>
          ) : null}
        </div>

        <div
          className="mfbe-ocr-pane-chrome"
          role="group"
          aria-label={t('ocrEditor.verification.dockControlsAria')}
        >
          <button
            type="button"
            className={`mfbe-ocr-pane-chrome-btn${dock === 'side' ? ' mfbe-ocr-pane-chrome-btn-active' : ''}`}
            aria-label={t('ocrEditor.verification.dockSide')}
            aria-pressed={dock === 'side'}
            data-testid="ocr-dock-side"
            {...tip(t('tip.ocrEditor.dockSide'))}
            onClick={() => toggleVerificationDock(services.store, 'side')}
          >
            <OcrIconPanelRight />
          </button>
          <button
            type="button"
            className={`mfbe-ocr-pane-chrome-btn${dock === 'bottom' ? ' mfbe-ocr-pane-chrome-btn-active' : ''}`}
            aria-label={t('ocrEditor.verification.dockBottom')}
            aria-pressed={dock === 'bottom'}
            data-testid="ocr-dock-bottom"
            {...tip(t('tip.ocrEditor.dockBottom'))}
            onClick={() => toggleVerificationDock(services.store, 'bottom')}
          >
            <OcrIconPanelBottom />
          </button>
          <button
            type="button"
            className="mfbe-ocr-pane-chrome-btn"
            aria-label={t('ocrEditor.verification.dockHide')}
            data-testid="ocr-dock-hide"
            {...tip(t('tip.ocrEditor.dockHide'))}
            onClick={() => toggleVerificationDock(services.store, 'hidden')}
          >
            <OcrIconClose />
          </button>
        </div>
      </div>

      <div className="mfbe-ocr-verify-actions-bar" data-testid="ocr-verify-actions-bar">
        <button
          type="button"
          className="mfbe-ocr-tb-btn mfbe-ocr-tb-btn-compact"
          disabled={runLocked || pendingRecognitionCount === 0}
          data-testid="ocr-verify-recognize-all"
          {...tip(
            pendingRecognitionCount > 0
              ? t('tip.ocrEditor.recognizeAllPending', { count: pendingRecognitionCount })
              : `${t('tip.ocrEditor.recognizeAllPendingNone')} ${t('ocrEditor.unavailable.noPendingRecognition')}`,
          )}
          onClick={() => void recognizePendingOnPage(ctx, page.id)}
        >
          {t('ocrEditor.verification.recognizeAll')}
        </button>
        <button
          type="button"
          className="mfbe-ocr-tb-btn mfbe-ocr-tb-btn-compact"
          disabled={runLocked || projectUncertainTotal === 0}
          data-testid="ocr-next-uncertain"
          {...tip(
            projectUncertainTotal > 0
              ? t('tip.ocrEditor.nextUncertain')
              : `${t('tip.ocrEditor.nextUncertain')} ${t('ocrEditor.unavailable.noUncertainWords')}`,
          )}
          onClick={() => jumpToNextUncertainWord(ctx)}
        >
          {t('ocrEditor.verification.nextUncertain')}
        </button>
      </div>

      <div ref={bodyRef} className="mfbe-ocr-verify-body" data-testid="ocr-verify-body">
        {textualAreas.length === 0 ? (
          <p className="mfbe-ocr-muted-hint" data-testid="ocr-verify-empty">
            {t('ocrEditor.verification.emptyNoAreas')}
          </p>
        ) : (
          textualAreas.map((area) => {
            const effectiveSpec =
              area.language && area.language !== 'auto' ? area.language : projectDefaultSpec;
            const tokens = parseLanguageTokens(effectiveSpec);
            let langIssue: 'missing' | 'disabled' | null = null;
            for (const tok of tokens) {
              if (tok.startsWith('project:')) continue;
              if (catalogLoaded && !installedCodeSet.has(tok)) {
                langIssue = 'missing';
                break;
              }
              if (
                installedCodeSet.has(tok) &&
                enabledCodeSet !== null &&
                !enabledCodeSet.has(tok)
              ) {
                langIssue = 'disabled';
              }
            }
            return (
              <VerificationCard
                key={area.id}
                sessionId={ocrState.sessionId}
                project={ocrState.project}
                page={page}
                area={area}
                isSelected={area.id === selectedAreaId}
                langIssue={langIssue}
                langOptions={langOptions}
                runLocked={runLocked}
                aiEnabled={aiEnabled}
                registerCard={registerCard}
                registerEditor={registerEditor}
              />
            );
          })
        )}
      </div>
    </aside>
  );
}

export default OcrVerificationPane;
