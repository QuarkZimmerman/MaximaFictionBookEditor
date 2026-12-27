/**
 * Feature 029 (T039; US5): Shared lightweight 4-mark ProseMirror inline editor for Manual OCR
 * Verification Pane cards (`mode="area"`) and Font Training sample lines (`mode="training"`).
 *
 * Lives exclusively inside the lazy `ocr-editor` chunk (`src/views/ocr/`). Supports:
 * - Four inline marks: `bold`, `italic`, `sup`, `sub` (with `sup`/`sub` mutual exclusion enforced
 *   by `OCR_INLINE_STYLE_SCHEMA` and `normalizeInlineStyles`).
 * - Word-style `B`, `I`, `x²`, `x₂` toolbar buttons (`aria-pressed`) + `Mod-b` / `Mod-i` shortcuts.
 * - ProseMirror `DecorationSet` for OCR low-confidence uncertain words and Hunspell misspellings.
 * - Right-click pointer coordinate -> UTF-16 offset & misspelled-token lookup for the Verification
 *   Pane context menu.
 * - Single-line behavior + whole-line style toggle when selection is empty in `mode="training"`.
 */

import { baseKeymap, toggleMark } from 'prosemirror-commands';
import { keymap } from 'prosemirror-keymap';
import type { MarkType, Node as PmNode } from 'prosemirror-model';
import { EditorState, Plugin, PluginKey, TextSelection, type Transaction } from 'prosemirror-state';
import { Decoration, DecorationSet, EditorView } from 'prosemirror-view';
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';

import { tip } from '@/app/tooltips';
import {
  OCR_INLINE_STYLE_SCHEMA,
  normalizeInlineStyles,
  pmDocToTextAndStyles,
  pmPosToUtf16Offset,
  stylesEqual,
  textAndStylesToPmDoc,
  toggleInlineStyle,
  utf16OffsetToPmPos,
} from '@/features/ocr/workspace/ocrInlineStyles';
import { tokenAt, type WordToken } from '@/features/spell/tokenizer';
import type { OcrInlineStyleKind, OcrInlineStyleSpan, OcrUncertainWord } from '@/rpc/types';

import { buildVerificationHighlights } from './ocrVerificationSpellcheck';

export interface OcrVerificationRichEditorHandle {
  focus: () => void;
  setSelectionOffsets: (start: number, end: number) => void;
  getSelectionOffsets: () => { start: number; end: number };
  replaceRange: (from: number, to: number, replacement: string) => void;
  toggleStyle: (style: OcrInlineStyleKind) => void;
}

export interface OcrRichEditorContextMenuInfo {
  clientX: number;
  clientY: number;
  selectionStart: number;
  selectionEnd: number;
  caretOffset: number;
  misspelledToken: WordToken | null;
}

export interface OcrVerificationRichEditorProps {
  text: string;
  styles: readonly OcrInlineStyleSpan[];
  mode: 'area' | 'training';
  disabled?: boolean;
  placeholder?: string;
  testId: string;
  toolbarTestIdPrefix?: string;
  ariaLabel?: string;
  tooltip?: string;
  uncertainWords?: readonly OcrUncertainWord[];
  misspelledTokens?: readonly WordToken[];
  areaIdForMarkers?: string;
  onChange: (
    nextText: string,
    nextStyles: OcrInlineStyleSpan[],
    meta: { styleOnly: boolean },
  ) => void;
  onFocus?: () => void;
  onEnterConfirm?: () => void;
  onContextMenuRequest?: (info: OcrRichEditorContextMenuInfo) => void;
}

interface HighlightPayload {
  areaId: string;
  uncertainWords: readonly OcrUncertainWord[];
  misspelledTokens: readonly WordToken[];
}

const HIGHLIGHT_PLUGIN_KEY = new PluginKey<DecorationSet>('ocrRichHighlights');

function buildHighlightDecorations(doc: PmNode, payload: HighlightPayload): DecorationSet {
  const { text } = pmDocToTextAndStyles(doc);
  if (!text || (payload.uncertainWords.length === 0 && payload.misspelledTokens.length === 0)) {
    return DecorationSet.empty;
  }
  const segments = buildVerificationHighlights(
    text,
    payload.uncertainWords,
    payload.misspelledTokens,
  );
  const decorations: Decoration[] = [];
  let markIdx = 0;
  let spellIdx = 0;

  for (const seg of segments) {
    if (!seg.uncertain && !seg.misspelled) continue;
    const from = utf16OffsetToPmPos(doc, seg.start);
    const to = utf16OffsetToPmPos(doc, seg.end);
    if (to <= from) continue;

    const classes: string[] = [];
    if (seg.uncertain) classes.push('mfbe-ocr-uncertain-mark');
    if (seg.misspelled) classes.push('mfbe-ocr-spell-error');

    const attrs: Record<string, string> = {
      class: classes.join(' '),
      'data-start': String(seg.start),
      'data-end': String(seg.end),
    };
    if (seg.uncertain) {
      if (payload.areaId) attrs['data-testid'] = `ocr-uncertain-mark-${payload.areaId}-${markIdx}`;
      attrs['data-conf'] = String(seg.uncertain.conf);
      markIdx += 1;
    } else if (seg.misspelled && payload.areaId) {
      attrs['data-testid'] = `ocr-spell-error-${payload.areaId}-${spellIdx}`;
    }
    if (seg.misspelled) {
      attrs['data-spell-error'] = 'true';
      attrs['data-spell-from'] = String(seg.misspelled.from);
      attrs['data-spell-to'] = String(seg.misspelled.to);
      attrs['data-spell-word'] = seg.misspelled.check;
      spellIdx += 1;
    }

    decorations.push(Decoration.inline(from, to, attrs));
  }

  return decorations.length > 0 ? DecorationSet.create(doc, decorations) : DecorationSet.empty;
}

function isMarkActiveInState(state: EditorState, markType: MarkType): boolean {
  const { from, $from, to, empty } = state.selection;
  if (empty) {
    return Boolean(markType.isInSet(state.storedMarks ?? $from.marks()));
  }
  return state.doc.rangeHasMark(from, to, markType);
}

interface ActiveMarksState {
  bold: boolean;
  italic: boolean;
  sup: boolean;
  sub: boolean;
}

function computeActiveMarks(state: EditorState, mode: 'area' | 'training'): ActiveMarksState {
  const marks = OCR_INLINE_STYLE_SCHEMA.marks;
  if (mode === 'training' && state.selection.empty) {
    const { text, styles } = pmDocToTextAndStyles(state.doc);
    if (text.length > 0) {
      const covers = (kind: OcrInlineStyleKind) =>
        styles.some((sp) => sp.style === kind && sp.start === 0 && sp.end === text.length);
      return {
        bold: covers('bold'),
        italic: covers('italic'),
        sup: covers('sup'),
        sub: covers('sub'),
      };
    }
  }
  return {
    bold: isMarkActiveInState(state, marks.bold!),
    italic: isMarkActiveInState(state, marks.italic!),
    sup: isMarkActiveInState(state, marks.sup!),
    sub: isMarkActiveInState(state, marks.sub!),
  };
}

function marksEqual(a: ActiveMarksState, b: ActiveMarksState): boolean {
  return a.bold === b.bold && a.italic === b.italic && a.sup === b.sup && a.sub === b.sub;
}

export const OcrVerificationRichEditor = forwardRef<
  OcrVerificationRichEditorHandle,
  OcrVerificationRichEditorProps
>(function OcrVerificationRichEditor(
  {
    text,
    styles,
    mode,
    disabled = false,
    placeholder = '',
    testId,
    toolbarTestIdPrefix,
    ariaLabel,
    tooltip,
    uncertainWords = [],
    misspelledTokens = [],
    areaIdForMarkers = '',
    onChange,
    onFocus,
    onEnterConfirm,
    onContextMenuRequest,
  },
  ref,
) {
  const { t } = useTranslation();
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const disabledRef = useRef(disabled);
  const modeRef = useRef(mode);
  const placeholderRef = useRef(placeholder);
  const ariaLabelRef = useRef(ariaLabel);
  const tooltipRef = useRef(tooltip);
  const onChangeRef = useRef(onChange);
  const onFocusRef = useRef(onFocus);
  const onEnterConfirmRef = useRef(onEnterConfirm);
  const onContextMenuRef = useRef(onContextMenuRequest);
  const misspelledRef = useRef(misspelledTokens);
  const highlightRef = useRef<HighlightPayload>({
    areaId: areaIdForMarkers,
    uncertainWords,
    misspelledTokens,
  });
  const suppressingSyncRef = useRef(false);

  disabledRef.current = disabled;
  modeRef.current = mode;
  placeholderRef.current = placeholder;
  ariaLabelRef.current = ariaLabel;
  tooltipRef.current = tooltip;
  onChangeRef.current = onChange;
  onFocusRef.current = onFocus;
  onEnterConfirmRef.current = onEnterConfirm;
  onContextMenuRef.current = onContextMenuRequest;
  misspelledRef.current = misspelledTokens;
  highlightRef.current = { areaId: areaIdForMarkers, uncertainWords, misspelledTokens };

  const normalizedStyles = useMemo(() => normalizeInlineStyles(styles, text), [styles, text]);
  const [activeMarks, setActiveMarks] = useState<ActiveMarksState>({
    bold: false,
    italic: false,
    sup: false,
    sub: false,
  });

  const syncToolbarMarks = useCallback((state: EditorState) => {
    const next = computeActiveMarks(state, modeRef.current);
    setActiveMarks((prev) => (marksEqual(prev, next) ? prev : next));
  }, []);

  const applyStyleToggle = useCallback((kind: OcrInlineStyleKind) => {
    const view = viewRef.current;
    if (!view || disabledRef.current) return;
    const markType = OCR_INLINE_STYLE_SCHEMA.marks[kind];
    if (!markType) return;

    let { state } = view;
    // If ProseMirror's internal selection is still collapsed while the DOM has a live range
    // inside this editor (e.g. programmatic selection right before toolbar click), sync it first.
    if (state.selection.empty && typeof window !== 'undefined') {
      const domSel = window.getSelection();
      if (
        domSel &&
        domSel.rangeCount > 0 &&
        !domSel.isCollapsed &&
        view.dom.contains(domSel.anchorNode) &&
        view.dom.contains(domSel.focusNode)
      ) {
        try {
          const a = view.posAtDOM(domSel.anchorNode!, domSel.anchorOffset);
          const b = view.posAtDOM(domSel.focusNode!, domSel.focusOffset);
          const from = Math.min(a, b);
          const to = Math.max(a, b);
          if (to > from) {
            view.dispatch(state.tr.setSelection(TextSelection.create(state.doc, from, to)));
            state = view.state;
          }
        } catch {
          // Keep existing selection when DOM nodes cannot be mapped.
        }
      }
    }
    // In Font Training single-line mode, clicking a formatting button with no selection toggles
    // the mark across the whole line so users can annotate a line with one click.
    if (modeRef.current === 'training' && state.selection.empty) {
      const cur = pmDocToTextAndStyles(state.doc);
      if (cur.text.length > 0) {
        const nextStyles = toggleInlineStyle(cur.text, cur.styles, 0, cur.text.length, kind);
        const nextDoc = textAndStylesToPmDoc(cur.text, nextStyles);
        const selOffset = pmPosToUtf16Offset(state.doc, state.selection.from);
        const tr = state.tr.replaceWith(0, state.doc.content.size, nextDoc.content);
        const clamped = utf16OffsetToPmPos(tr.doc, selOffset);
        tr.setSelection(TextSelection.create(tr.doc, clamped));
        view.dispatch(tr);
        view.focus();
        return;
      }
    }

    toggleMark(markType)(view.state, view.dispatch);
    view.focus();
  }, []);

  // Mount ProseMirror once per component instance.
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const highlightPlugin = new Plugin<DecorationSet>({
      key: HIGHLIGHT_PLUGIN_KEY,
      state: {
        init: (_, initState) => buildHighlightDecorations(initState.doc, highlightRef.current),
        apply: (tr, oldSet, _, newState) => {
          const payload = tr.getMeta(HIGHLIGHT_PLUGIN_KEY) as HighlightPayload | undefined;
          if (payload) {
            return buildHighlightDecorations(newState.doc, payload);
          }
          if (tr.docChanged) {
            return buildHighlightDecorations(newState.doc, highlightRef.current);
          }
          return oldSet;
        },
      },
      props: {
        decorations(pluginState) {
          return HIGHLIGHT_PLUGIN_KEY.getState(pluginState) ?? DecorationSet.empty;
        },
      },
    });

    const shortcutPlugin = keymap({
      'Mod-b': () => {
        applyStyleToggle('bold');
        return true;
      },
      'Mod-B': () => {
        applyStyleToggle('bold');
        return true;
      },
      'Mod-i': () => {
        applyStyleToggle('italic');
        return true;
      },
      'Mod-I': () => {
        applyStyleToggle('italic');
        return true;
      },
      Enter: () => {
        if (modeRef.current === 'training') {
          onEnterConfirmRef.current?.();
          return true;
        }
        return false;
      },
    });

    const initialDoc = textAndStylesToPmDoc(text, normalizedStyles);
    const state = EditorState.create({
      doc: initialDoc,
      // Mount baseKeymap after shortcutPlugin so training-mode Enter still intercepts before splitBlock.
      plugins: [shortcutPlugin, keymap(baseKeymap), highlightPlugin],
    });

    const view = new EditorView(host, {
      state,
      editable: () => !disabledRef.current,
      handleScrollToSelection: () =>
        typeof Range === 'undefined' || typeof Range.prototype.getClientRects !== 'function',
      transformPastedText: (pasted) =>
        modeRef.current === 'training' ? pasted.replace(/[\r\n]+/g, ' ') : pasted,
      attributes: () => {
        const currentText = pmDocToTextAndStyles(viewRef.current?.state.doc ?? initialDoc).text;
        const attrs: Record<string, string> = {
          class: [
            'mfbe-ocr-rich-content',
            modeRef.current === 'training' ? 'mfbe-ocr-rich-content-training' : '',
            currentText.length === 0 ? 'mfbe-ocr-rich-content-empty' : '',
          ]
            .filter(Boolean)
            .join(' '),
          role: 'textbox',
          'aria-multiline': modeRef.current === 'area' ? 'true' : 'false',
          spellcheck: 'false',
          'data-testid': testId,
          'data-placeholder': placeholderRef.current,
        };
        if (ariaLabelRef.current) attrs['aria-label'] = ariaLabelRef.current;
        if (tooltipRef.current) attrs.title = tooltipRef.current;
        return attrs;
      },
      dispatchTransaction(tr: Transaction) {
        const prevDoc = view.state.doc;
        const nextState = view.state.apply(tr);
        view.updateState(nextState);
        syncToolbarMarks(nextState);

        if (tr.docChanged && !suppressingSyncRef.current) {
          const prev = pmDocToTextAndStyles(prevDoc);
          let next = pmDocToTextAndStyles(nextState.doc);
          if (modeRef.current === 'training' && /[\r\n]/.test(next.text)) {
            const single = next.text.replace(/[\r\n]+/g, ' ');
            const repairedStyles = normalizeInlineStyles(next.styles, single);
            const repairedDoc = textAndStylesToPmDoc(single, repairedStyles);
            suppressingSyncRef.current = true;
            try {
              const fixTr = nextState.tr.replaceWith(
                0,
                nextState.doc.content.size,
                repairedDoc.content,
              );
              const repairedState = nextState.apply(fixTr);
              view.updateState(repairedState);
              syncToolbarMarks(repairedState);
            } finally {
              suppressingSyncRef.current = false;
            }
            next = { text: single, styles: repairedStyles };
          }
          const textChanged = prev.text !== next.text;
          const styleChanged = !stylesEqual(prev.styles, next.styles);
          if (textChanged || styleChanged) {
            onChangeRef.current(next.text, next.styles, {
              styleOnly: !textChanged && styleChanged,
            });
          }
        }
      },
      handleDOMEvents: {
        focus: () => {
          onFocusRef.current?.();
          return false;
        },
        contextmenu: (editorView, event) => {
          const handler = onContextMenuRef.current;
          if (!handler) return false;
          event.preventDefault();
          event.stopPropagation();
          let { from, to } = editorView.state.selection;
          if (from === to && typeof window !== 'undefined') {
            const domSel = window.getSelection();
            if (
              domSel &&
              domSel.rangeCount > 0 &&
              !domSel.isCollapsed &&
              editorView.dom.contains(domSel.anchorNode) &&
              editorView.dom.contains(domSel.focusNode)
            ) {
              try {
                const a = editorView.posAtDOM(domSel.anchorNode!, domSel.anchorOffset);
                const b = editorView.posAtDOM(domSel.focusNode!, domSel.focusOffset);
                from = Math.min(a, b);
                to = Math.max(a, b);
              } catch {
                // Keep ProseMirror's selection when DOM anchor cannot be mapped.
              }
            }
          }
          const selectionStart = pmPosToUtf16Offset(editorView.state.doc, from);
          const selectionEnd = pmPosToUtf16Offset(editorView.state.doc, to);
          const coords =
            typeof document !== 'undefined' && typeof document.elementFromPoint === 'function'
              ? editorView.posAtCoords({ left: event.clientX, top: event.clientY })
              : null;
          const caretOffset = coords
            ? pmPosToUtf16Offset(editorView.state.doc, coords.pos)
            : selectionStart;
          const misspelledToken = tokenAt(misspelledRef.current, caretOffset);
          handler({
            clientX: event.clientX,
            clientY: event.clientY,
            selectionStart,
            selectionEnd,
            caretOffset,
            misspelledToken,
          });
          return true;
        },
      },
    });

    viewRef.current = view;
    syncToolbarMarks(view.state);

    return () => {
      viewRef.current = null;
      view.destroy();
    };
    // Intentionally mount ProseMirror once per testId/mode; prop updates synchronize below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [testId, mode]);

  // Synchronize external text/styles changes (Undo/Redo, Re-Recognize, Copy Embedded, Substitutions).
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const current = pmDocToTextAndStyles(view.state.doc);
    if (current.text === text && stylesEqual(current.styles, normalizedStyles)) {
      return;
    }

    const prevFromOff = pmPosToUtf16Offset(view.state.doc, view.state.selection.from);
    const prevToOff = pmPosToUtf16Offset(view.state.doc, view.state.selection.to);
    const nextDoc = textAndStylesToPmDoc(text, normalizedStyles);
    const tr = view.state.tr.replaceWith(0, view.state.doc.content.size, nextDoc.content);
    const nextFrom = utf16OffsetToPmPos(tr.doc, Math.min(text.length, prevFromOff));
    const nextTo = utf16OffsetToPmPos(tr.doc, Math.min(text.length, prevToOff));
    tr.setSelection(TextSelection.create(tr.doc, nextFrom, nextTo));

    suppressingSyncRef.current = true;
    try {
      view.dispatch(tr);
    } finally {
      suppressingSyncRef.current = false;
    }
  }, [text, normalizedStyles]);

  // Refresh editable / placeholder / attribute state when props change.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    // ProseMirror does not re-evaluate `attributes()` unless an update triggers `updateRoot`,
    // so sync live DOM attributes here while `attributes()` reads from refs on subsequent updates.
    view.setProps({ editable: () => !disabled });
    view.dom.setAttribute('data-placeholder', placeholder);
    if (ariaLabel) {
      view.dom.setAttribute('aria-label', ariaLabel);
    } else {
      view.dom.removeAttribute('aria-label');
    }
    if (tooltip) {
      view.dom.setAttribute('title', tooltip);
    } else {
      view.dom.removeAttribute('title');
    }
  }, [disabled, placeholder, ariaLabel, tooltip]);

  // Refresh uncertain & spellcheck decorations whenever highlights change.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const tr = view.state.tr.setMeta(HIGHLIGHT_PLUGIN_KEY, {
      areaId: areaIdForMarkers,
      uncertainWords,
      misspelledTokens,
    } satisfies HighlightPayload);
    view.dispatch(tr);
  }, [areaIdForMarkers, uncertainWords, misspelledTokens]);

  useImperativeHandle(
    ref,
    () => ({
      focus: () => {
        viewRef.current?.focus();
      },
      setSelectionOffsets: (start: number, end: number) => {
        const view = viewRef.current;
        if (!view) return;
        const { text: curText } = pmDocToTextAndStyles(view.state.doc);
        const s = Math.max(0, Math.min(curText.length, Math.trunc(start)));
        const e = Math.max(s, Math.min(curText.length, Math.trunc(end)));
        const from = utf16OffsetToPmPos(view.state.doc, s);
        const to = utf16OffsetToPmPos(view.state.doc, e);
        const tr = view.state.tr.setSelection(TextSelection.create(view.state.doc, from, to));
        tr.scrollIntoView();
        view.dispatch(tr);
      },
      getSelectionOffsets: () => {
        const view = viewRef.current;
        if (!view) return { start: 0, end: 0 };
        return {
          start: pmPosToUtf16Offset(view.state.doc, view.state.selection.from),
          end: pmPosToUtf16Offset(view.state.doc, view.state.selection.to),
        };
      },
      replaceRange: (fromOff: number, toOff: number, replacement: string) => {
        const view = viewRef.current;
        if (!view || disabledRef.current) return;
        const from = utf16OffsetToPmPos(view.state.doc, fromOff);
        const to = utf16OffsetToPmPos(view.state.doc, toOff);
        const tr = view.state.tr.insertText(replacement, from, to);
        view.dispatch(tr);
        view.focus();
      },
      toggleStyle: (style: OcrInlineStyleKind) => {
        applyStyleToggle(style);
      },
    }),
    [applyStyleToggle],
  );

  const prefix = toolbarTestIdPrefix ?? `${testId}-style`;

  return (
    <div
      className={`mfbe-ocr-rich-editor${mode === 'training' ? ' mfbe-ocr-rich-editor-training' : ''}${disabled ? ' mfbe-ocr-rich-editor-disabled' : ''}`}
      data-testid={`ocr-rich-wrap-${testId}`}
    >
      <div
        className="mfbe-ocr-rich-toolbar"
        role="toolbar"
        aria-label={t('ocrEditor.verification.inlineStylesToolbarAria')}
      >
        <button
          type="button"
          className={`mfbe-ocr-rich-btn${activeMarks.bold ? ' mfbe-ocr-rich-btn-active' : ''}`}
          aria-pressed={activeMarks.bold}
          aria-label={t('ocrEditor.verification.styleBold')}
          disabled={disabled}
          data-testid={`${prefix}-bold`}
          {...tip(t('tip.ocrEditor.styleBold'))}
          onMouseDown={(event) => event.preventDefault()}
          onClick={(event) => {
            event.stopPropagation();
            applyStyleToggle('bold');
          }}
        >
          <strong>B</strong>
        </button>
        <button
          type="button"
          className={`mfbe-ocr-rich-btn${activeMarks.italic ? ' mfbe-ocr-rich-btn-active' : ''}`}
          aria-pressed={activeMarks.italic}
          aria-label={t('ocrEditor.verification.styleItalic')}
          disabled={disabled}
          data-testid={`${prefix}-italic`}
          {...tip(t('tip.ocrEditor.styleItalic'))}
          onMouseDown={(event) => event.preventDefault()}
          onClick={(event) => {
            event.stopPropagation();
            applyStyleToggle('italic');
          }}
        >
          <em>I</em>
        </button>
        <button
          type="button"
          className={`mfbe-ocr-rich-btn${activeMarks.sup ? ' mfbe-ocr-rich-btn-active' : ''}`}
          aria-pressed={activeMarks.sup}
          aria-label={t('ocrEditor.verification.styleSup')}
          disabled={disabled}
          data-testid={`${prefix}-sup`}
          {...tip(t('tip.ocrEditor.styleSup'))}
          onMouseDown={(event) => event.preventDefault()}
          onClick={(event) => {
            event.stopPropagation();
            applyStyleToggle('sup');
          }}
        >
          x<sup>2</sup>
        </button>
        <button
          type="button"
          className={`mfbe-ocr-rich-btn${activeMarks.sub ? ' mfbe-ocr-rich-btn-active' : ''}`}
          aria-pressed={activeMarks.sub}
          aria-label={t('ocrEditor.verification.styleSub')}
          disabled={disabled}
          data-testid={`${prefix}-sub`}
          {...tip(t('tip.ocrEditor.styleSub'))}
          onMouseDown={(event) => event.preventDefault()}
          onClick={(event) => {
            event.stopPropagation();
            applyStyleToggle('sub');
          }}
        >
          x<sub>2</sub>
        </button>
      </div>
      <div ref={hostRef} className="mfbe-ocr-rich-host" />
    </div>
  );
});
