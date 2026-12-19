import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createElement } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { AppProvider } from '@/app/AppContext';
import { confirmDiscardChanges, createCommandRegistry, type CommandContext } from '@/app/commands';
import { MenuBar } from '@/app/MenuBar';
import { MAIN_MENU, isFb2OnlyMenuVisible, type MenuSpec } from '@/app/menus';
import { createAppServices } from '@/app/services';
import {
  OCR_MODE_VIEWS,
  isCommandAllowedInOcrMode,
  isCommandVisibleInOcrMode,
  isCommandVisibleOutsideOcrMode,
  isOcrMenuVisible,
} from '@/features/ocr/ocrModePolicy';
import {
  activeOcrPage,
  countOcrUncertainWords,
  createOcrUiState,
  defaultOcrToolForPage,
  hasActiveOcrCleanup,
  hasAnyOcrAreas,
  hasNonEmptyOcrDescription,
  hasRecognizableOcrAreas,
  proposedOcrProjectSavePath,
  reconcileOcrActiveTool,
  selectedOcrArea,
  syncOcrDescriptionDocument,
} from '@/features/ocr/ocrSessionModel';
import { changeLanguage, initI18n } from '@/i18n';
import type { Document } from '@/model/document';
import { actions, createAppStore, type AppStore } from '@/model/store';
import type { OcrProjectDocument, Settings } from '@/rpc/types';

function makeOcrProject(overrides: Partial<OcrProjectDocument> = {}): OcrProjectDocument {
  return {
    schemaVersion: 1,
    sourceFileName: 'Dune.pdf',
    sourcePageCount: 2,
    pages: [
      {
        id: 'lp_1',
        sourcePage: 1,
        split: { kind: 'none', ratio: 0.5 },
        transform: { rotationCw: 0, skewDeg: 0, crop: { left: 0, top: 0, right: 0, bottom: 0 } },
        cleanup: {
          backgroundNorm: false,
          despeckle: false,
          brightness: 0,
          contrast: 0,
          invert: false,
        },
        ignored: false,
        hasEmbeddedText: false,
        areas: [
          {
            id: 'a_1',
            type: 'text',
            rect: { x: 0.1, y: 0.1, w: 0.8, h: 0.7 },
            order: 1,
            language: 'auto',
            sectionTitle: false,
            applyPageCleanup: false,
            recognition: null,
          },
        ],
      },
      {
        id: 'lp_2',
        sourcePage: 2,
        split: { kind: 'none', ratio: 0.5 },
        transform: { rotationCw: 0, skewDeg: 0, crop: { left: 0, top: 0, right: 0, bottom: 0 } },
        cleanup: {
          backgroundNorm: false,
          despeckle: false,
          brightness: 0,
          contrast: 0,
          invert: false,
        },
        ignored: false,
        hasEmbeddedText: true,
        areas: [],
      },
    ],
    cover: null,
    descriptionXml: '<description/>',
    ...overrides,
  };
}

function makeSyntheticDoc(docId: string): Document {
  return {
    modelVersion: 1,
    docId,
    fileKind: 'fb2',
    sourceEncoding: 'utf-8',
    schemaHint: '2.1',
    stylesheets: [],
    description: {
      titleInfo: {
        genres: [],
        authors: [],
        bookTitle: 'Dune',
        coverpage: [],
        lang: 'en',
        translators: [],
        sequences: [],
      },
      documentInfo: {
        authors: [],
        date: { text: '' },
        srcUrls: [],
        id: 'id-1',
        version: '1.0',
        publishers: [],
      },
      customInfo: [],
      outputs: [],
    },
    bodies: [],
    binaries: [],
    extras: [],
  };
}

function makeSettingsWithAi(mode: 'disabled' | 'free' | 'custom'): Settings {
  return {
    schemaVersion: 1,
    view: {
      uiLanguage: 'en',
      theme: 'system',
      bodyFont: 'serif',
      bodyFontSize: 12,
      bodyTextColor: '#000000',
      bodyBackground: '#ffffff',
      sourceFont: 'monospace',
      sourceWrap: true,
      sourceSyntaxHighlight: true,
      sourceShowEol: false,
      sourceShowWhitespace: false,
      sourceLineNumbers: true,
      sourceMatchTags: true,
      sourceTagCompletion: true,
      spellEnabled: false,
      spellHighlight: false,
      spellExtraDictionaries: [],
      customDictionaryPath: '',
      fastMode: false,
      statusBarPanes: ['path', 'position'],
    },
    other: {
      defaultEncoding: 'utf-8',
      keepEncoding: true,
      keepBackup: true,
      restorePosition: true,
      scriptsFolder: '',
      genresFolder: '',
      dictionariesFolder: '',
      templateFolder: '',
      askOnNonClearImage: false,
      insertClearImages: false,
      pasteImageFormat: 'jpeg',
      jpegQuality: 85,
      nbspDisplayChar: '',
      versionCheck: 'never',
      switchKeyboardLayout: false,
      keyboardLayoutId: '',
      keyboardLayoutName: '',
      openFromOutside: 'ask',
    },
    words: { showExclusionsInWordsDialog: false },
    ocrEditor: { rejoinHyphens: true, mergeParagraphs: true },
    session: {
      windowGeometry: null,
      toolbars: { commands: true, scripts: true, links: true, table: true, status: true },
      treeVisible: true,
      treeWidth: 260,
      findHistory: [],
      replaceHistory: [],
      toolbarLayouts: {},
      lastFileDialogFolder: '',
      aiPanelWidth: 360,
      aiPanelVisible: true,
      tableDialog: { rows: 2, columns: 2, headerRow: false, headerColumn: false },
    },
    ai: {
      mode,
      freeServiceId: 'ovhcloud',
      custom: { address: '', key: '', model: '' },
      customVerified: { fingerprint: '', model: '', at: '' },
      agreements: [],
    },
  };
}

async function makeContext(store: AppStore): Promise<CommandContext> {
  const i18n = await initI18n({ language: 'en' });
  await changeLanguage('en');
  const services = createAppServices({ store, platform: 'linux' });
  return {
    store,
    rpc: null,
    undo: services.undo,
    dialogs: services.dialogs,
    hotkeys: services.hotkeys,
    t: i18n.t.bind(i18n),
    version: '0.0.17-rc',
  };
}

describe('ocrModePolicy', () => {
  it('exposes strictly Page and Description views', () => {
    expect(OCR_MODE_VIEWS).toEqual(['page', 'description']);
  });

  it('allows File lifecycle, OCR commands, Recent Files, Edit clipboard/undo, applicable View toggles, Settings, Batch Converter, and Help', () => {
    const allowed = [
      'file.new',
      'file.newPackage',
      'file.newOcrProject',
      'file.open',
      'file.openOcrProject',
      'file.importPdfManualOcr',
      'file.save',
      'file.saveAs',
      'file.exit',
      'file.recent1',
      'file.recent7',
      'file.recent10',
      'edit.undo',
      'edit.redo',
      'edit.cut',
      'edit.copy',
      'edit.paste',
      'edit.pastePlain',
      'view.toolbarCommands',
      'view.statusBar',
      'view.tree',
      'view.page',
      'view.description',
      'ai.toggle',
      'tools.settings',
      'tools.batchConverter',
      'help.checkVersion',
      'help.about',
      'ocr.toolSelect',
      'ocr.toolDrawText',
      'ocr.recognizeArea',
      'ocr.recognizeScope',
      'ocr.analyzeLayout',
      'ocr.generateFb2',
    ];
    for (const id of allowed) {
      expect(isCommandAllowedInOcrMode(id), id).toBe(true);
    }
  });

  it('blocks FB2 body/source/styles, insert, style, table, scripts, exports, non-OCR imports, validate, words, and spellcheck', () => {
    const blocked = [
      'view.body',
      'view.source',
      'view.styles',
      'view.preview',
      'view.toolbarScripts',
      'view.linksBar',
      'view.tableBar',
      'view.showIds',
      'view.showBookStyles',
      'view.fastMode',
      'file.validate',
      'file.exportFbd',
      'file.exportEpub',
      'file.exportPdf',
      'file.exportMarkdown',
      'file.exportTxt',
      'file.exportMobi',
      'file.exportDocx',
      'file.importDescription',
      'file.importMarkdown',
      'file.importEpub',
      'file.importPdf',
      'file.importTxt',
      'file.importMobi',
      'file.importDocx',
      'edit.find',
      'edit.findNext',
      'edit.replace',
      'edit.clone',
      'edit.split',
      'edit.merge',
      'insert.body',
      'insert.title',
      'insert.image',
      'insert.table',
      'insert.binary',
      'style.normal',
      'style.strong',
      'style.emphasis',
      'table.insertRowBelow',
      'table.mergeCells',
      'tools.words',
      'tools.spellcheck',
      'tools.spellCheck',
      'tools.spellHighlight',
      'script.custom.cleanup',
      'scripts.last',
      'scripts.reload',
      'source.collapse1',
      'source.expand1',
      'tree.delete',
      'ai.ask',
    ];
    for (const id of blocked) {
      expect(isCommandAllowedInOcrMode(id), id).toBe(false);
    }
  });

  it('hides FB2 views/toolbars in OCR mode and gates ai.toggle strictly on settings.ai.mode (FR-009a)', async () => {
    const disabledStore = createAppStore({
      editorMode: 'ocr',
      settings: makeSettingsWithAi('disabled'),
    });
    const disabledCtx = await makeContext(disabledStore);

    for (const hiddenId of [
      'view.body',
      'view.source',
      'view.styles',
      'view.preview',
      'view.toolbarScripts',
      'view.linksBar',
      'view.tableBar',
      'view.showIds',
      'view.showBookStyles',
      'view.fastMode',
    ]) {
      expect(isCommandVisibleInOcrMode(hiddenId, disabledCtx), hiddenId).toBe(false);
    }
    expect(isCommandVisibleInOcrMode('view.page', disabledCtx)).toBe(true);
    expect(isCommandVisibleInOcrMode('view.description', disabledCtx)).toBe(true);
    expect(isCommandVisibleInOcrMode('view.tree', disabledCtx)).toBe(true);
    expect(isCommandVisibleInOcrMode('ocr.generateFb2', disabledCtx)).toBe(true);
    expect(isCommandVisibleInOcrMode('ai.toggle', disabledCtx)).toBe(false);

    // Also hidden when settings have not loaded yet
    const nullSettingsCtx = await makeContext(
      createAppStore({ editorMode: 'ocr', settings: null }),
    );
    expect(isCommandVisibleInOcrMode('ai.toggle', nullSettingsCtx)).toBe(false);

    // Visible when AI Assistant is enabled (free or custom)
    const freeCtx = await makeContext(
      createAppStore({ editorMode: 'ocr', settings: makeSettingsWithAi('free') }),
    );
    expect(isCommandVisibleInOcrMode('ai.toggle', freeCtx)).toBe(true);

    const customCtx = await makeContext(
      createAppStore({ editorMode: 'ocr', settings: makeSettingsWithAi('custom') }),
    );
    expect(isCommandVisibleInOcrMode('ai.toggle', customCtx)).toBe(true);
  });

  it('hides view.page and all ocr.* commands outside OCR mode (FR-008, FR-009)', () => {
    expect(isCommandVisibleOutsideOcrMode('view.page')).toBe(false);
    expect(isCommandVisibleOutsideOcrMode('ocr.recognizeArea')).toBe(false);
    expect(isCommandVisibleOutsideOcrMode('ocr.generateFb2')).toBe(false);

    expect(isCommandVisibleOutsideOcrMode('view.body')).toBe(true);
    expect(isCommandVisibleOutsideOcrMode('view.description')).toBe(true);
    expect(isCommandVisibleOutsideOcrMode('file.openOcrProject')).toBe(true);
    expect(isCommandVisibleOutsideOcrMode('file.newOcrProject')).toBe(true);
    expect(isCommandVisibleOutsideOcrMode('file.importPdfManualOcr')).toBe(true);
  });

  it('reports top-level OCR menu visible exclusively in OCR mode', async () => {
    const store = createAppStore({ editorMode: 'fb2' });
    const ctx = await makeContext(store);
    expect(isOcrMenuVisible(ctx)).toBe(false);

    store.setState({ editorMode: 'package' });
    expect(isOcrMenuVisible(ctx)).toBe(false);

    store.setState({ editorMode: 'ocr' });
    expect(isOcrMenuVisible(ctx)).toBe(true);
  });
});

describe('CommandRegistry + ocrModePolicy integration', () => {
  it('enforces OCR visibility, enablement, and unavailableReason across modes', async () => {
    const store = createAppStore({
      editorMode: 'fb2',
      settings: makeSettingsWithAi('disabled'),
    });
    const ctx = await makeContext(store);
    const registry = createCommandRegistry();

    // Register live commands representing OCR-only, AI toggle, and FB2-only operations
    registry.register({
      id: 'view.page',
      group: 'view',
      labelKey: 'menu.view.page',
      run: () => {},
    });
    registry.register({
      id: 'ocr.generateFb2',
      group: 'tools',
      labelKey: 'menu.ocr.generateFb2',
      run: () => {},
    });
    registry.replace({
      id: 'ai.toggle',
      group: 'view',
      labelKey: 'menu.view.aiAssistant',
      run: () => {},
    });
    registry.replace({
      id: 'insert.title',
      group: 'edit',
      labelKey: 'menu.add.title',
      run: () => {},
    });

    // In FB2 mode: OCR-only commands are hidden and disabled; FB2 & AI toggle stay visible/enabled
    expect(registry.isVisible('view.page', ctx)).toBe(false);
    expect(registry.isEnabled('view.page', ctx)).toBe(false);
    expect(registry.isVisible('ocr.generateFb2', ctx)).toBe(false);
    expect(registry.isEnabled('ocr.generateFb2', ctx)).toBe(false);
    expect(registry.isVisible('insert.title', ctx)).toBe(true);
    expect(registry.isEnabled('insert.title', ctx)).toBe(true);
    expect(registry.isVisible('ai.toggle', ctx)).toBe(true);
    expect(registry.isEnabled('ai.toggle', ctx)).toBe(true);

    // In Package mode: OCR-only commands remain hidden and disabled
    store.setState({ editorMode: 'package' });
    expect(registry.isVisible('view.page', ctx)).toBe(false);
    expect(registry.isEnabled('view.page', ctx)).toBe(false);
    expect(registry.isVisible('ocr.generateFb2', ctx)).toBe(false);
    expect(registry.isEnabled('ocr.generateFb2', ctx)).toBe(false);

    // In OCR mode with AI disabled: OCR commands visible/enabled, FB2 blocked with reason, ai.toggle hidden & disabled
    store.setState({ editorMode: 'ocr' });
    expect(registry.isVisible('view.page', ctx)).toBe(true);
    expect(registry.isEnabled('view.page', ctx)).toBe(true);
    expect(registry.isVisible('ocr.generateFb2', ctx)).toBe(true);
    expect(registry.isEnabled('ocr.generateFb2', ctx)).toBe(true);
    expect(registry.isVisible('view.body', ctx)).toBe(false);
    expect(registry.isVisible('view.source', ctx)).toBe(false);
    expect(registry.isVisible('view.styles', ctx)).toBe(false);
    expect(registry.isVisible('ai.toggle', ctx)).toBe(false);
    expect(registry.isEnabled('ai.toggle', ctx)).toBe(false);
    expect(registry.isEnabled('insert.title', ctx)).toBe(false);
    expect(registry.unavailableReason('insert.title', ctx)).toBe(
      ctx.t('ocrEditor.unavailable.ocrMode'),
    );

    // Enabling AI in Settings immediately exposes ai.toggle in OCR mode
    store.setState({ settings: makeSettingsWithAi('free') });
    expect(registry.isVisible('ai.toggle', ctx)).toBe(true);
    expect(registry.isEnabled('ai.toggle', ctx)).toBe(true);
  });

  it('prompts for unsaved OCR project changes in confirmDiscardChanges', async () => {
    const project = makeOcrProject();
    const ocrState = {
      ...createOcrUiState({
        sessionId: 'ocr_1',
        docId: 'doc_7',
        project,
        fb2TreeWasVisible: true,
      }),
      modified: false,
    };
    const store = createAppStore({ editorMode: 'ocr', ocrState });
    const ctx = await makeContext(store);
    const showMessage = vi.fn().mockResolvedValue('cancel');
    ctx.dialogs = { ...ctx.dialogs, showMessage };

    // Clean OCR project proceeds without prompting
    expect(await confirmDiscardChanges(ctx)).toBe(true);
    expect(showMessage).not.toHaveBeenCalled();

    // Dirty OCR project prompts with localized save/discard/cancel
    actions.updateOcrState(store, { modified: true });
    expect(await confirmDiscardChanges(ctx)).toBe(false);
    expect(showMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        caption: ctx.t('ocrEditor.dialogs.unsavedCaption'),
        buttons: 'yesNoCancel',
        testId: 'ocr-save-changes-prompt',
      }),
    );

    // Choosing 'no' (discard) proceeds
    showMessage.mockResolvedValueOnce('no');
    expect(await confirmDiscardChanges(ctx)).toBe(true);
  });
});

describe('MenuBar + MenuSpec.visible integration', () => {
  const TEST_MENUS: readonly MenuSpec[] = [
    {
      id: 'file',
      labelKey: 'menu.file.caption',
      items: [{ kind: 'command', commandId: 'file.exit' }],
    },
    {
      id: 'ocr',
      labelKey: 'menu.ocr.caption',
      visible: isOcrMenuVisible,
      items: [{ kind: 'command', commandId: 'ocr.generateFb2' }],
    },
    {
      id: 'scripts',
      labelKey: 'menu.scripts.caption',
      visible: isFb2OnlyMenuVisible,
      dynamic: 'scripts',
      items: [{ kind: 'placeholder', id: 'none', labelKey: 'menu.scripts.none' }],
    },
    {
      id: 'help',
      labelKey: 'menu.help.caption',
      items: [{ kind: 'command', commandId: 'help.about' }],
    },
  ];

  async function renderMenuBar(editorMode: 'fb2' | 'package' | 'ocr') {
    await initI18n({ language: 'en' });
    await changeLanguage('en');
    const store = createAppStore({ editorMode });
    const services = createAppServices({ store, platform: 'linux' });
    services.commands.replace({
      id: 'ocr.generateFb2',
      group: 'tools',
      labelKey: 'menu.ocr.generateFb2',
      run: () => {},
    });
    services.commands.register({
      id: 'script.demo',
      group: 'scripts',
      label: 'Demo Script',
      run: () => {},
    });
    const user = userEvent.setup();
    render(
      createElement(AppProvider, {
        services,
        children: createElement(MenuBar, {
          menus: TEST_MENUS,
          dynamicItems: {
            scripts: [
              {
                kind: 'submenu',
                id: 'group1',
                labelKey: 'menu.scripts.caption',
                items: [{ kind: 'command', commandId: 'script.demo' }],
              },
            ],
          },
        }),
      }),
    );
    return { store, services, user };
  }

  it('hides the OCR top-level menu in FB2/Package modes, shows it in OCR mode, and blocks Alt+accelerator while hidden', async () => {
    const { store, user } = await renderMenuBar('fb2');

    // Hidden in FB2 mode
    expect(screen.queryByTestId('menu-ocr')).toBeNull();
    // Alt+O must not open the hidden OCR menu
    await user.keyboard('{Alt>}o{/Alt}');
    expect(screen.queryByTestId('menu-ocr-popup')).toBeNull();

    // Still hidden in Package mode
    act(() => store.setState({ editorMode: 'package' }));
    expect(screen.queryByTestId('menu-ocr')).toBeNull();

    // Visible in OCR mode and reachable via Alt+O
    act(() => store.setState({ editorMode: 'ocr' }));
    expect(screen.getByTestId('menu-ocr')).toBeInTheDocument();
    await user.keyboard('{Alt>}o{/Alt}');
    expect(screen.getByTestId('menu-ocr-popup')).toBeInTheDocument();

    // Switching back to FB2 mode closes the open OCR menu popup and hides the button
    act(() => store.setState({ editorMode: 'fb2' }));
    expect(screen.queryByTestId('menu-ocr-popup')).toBeNull();
    expect(screen.queryByTestId('menu-ocr')).toBeNull();

    // Returning to OCR mode keeps the popup closed until explicitly opened again
    act(() => store.setState({ editorMode: 'ocr' }));
    expect(screen.getByTestId('menu-ocr')).toBeInTheDocument();
    expect(screen.queryByTestId('menu-ocr-popup')).toBeNull();
  });

  it('hides all-disabled top-level menus in OCR and Package modes and navigates visibleMenus with ArrowRight', async () => {
    const { store, user } = await renderMenuBar('fb2');

    // In FB2 mode visibleMenus is [file, scripts, help] — ArrowRight from file jumps straight to scripts
    await user.click(screen.getByTestId('menu-file'));
    expect(screen.getByTestId('menu-file-popup')).toBeInTheDocument();
    await user.keyboard('{ArrowRight}');
    expect(screen.getByTestId('menu-scripts-popup')).toBeInTheDocument();
    expect(
      within(screen.getByTestId('menu-scripts-popup')).getByTestId('menu-scripts-group1'),
    ).not.toHaveAttribute('aria-disabled');

    // Switch to OCR mode: Scripts (all items disabled in OCR) is hidden, so ArrowRight goes file -> ocr -> help
    await user.keyboard('{Escape}');
    act(() => store.setState({ editorMode: 'ocr' }));
    expect(screen.queryByTestId('menu-scripts')).toBeNull();
    await user.click(screen.getByTestId('menu-file'));
    await user.keyboard('{ArrowRight}');
    expect(screen.getByTestId('menu-ocr-popup')).toBeInTheDocument();
    await user.keyboard('{ArrowRight}');
    expect(screen.getByTestId('menu-help-popup')).toBeInTheDocument();

    // Switch to Package mode: both OCR and all-disabled Scripts are hidden
    await user.keyboard('{Escape}');
    act(() => store.setState({ editorMode: 'package' }));
    expect(screen.queryByTestId('menu-ocr')).toBeNull();
    expect(screen.queryByTestId('menu-scripts')).toBeNull();

    // Verify MAIN_MENU hides Add, Style, Scripts in OCR and Package modes while keeping Edit & Tools
    for (const mode of ['ocr', 'package'] as const) {
      act(() => store.setState({ editorMode: mode }));
      const ctx = {
        store,
        rpc: null,
        dialogs: {} as never,
        undo: {} as never,
        hotkeys: {} as never,
        t: ((k: string) => k) as never,
        version: '0.0.17',
      };
      const visibleIds = MAIN_MENU.filter((m) => !m.visible || m.visible(ctx)).map((m) => m.id);
      expect(visibleIds).not.toContain('add');
      expect(visibleIds).not.toContain('style');
      expect(visibleIds).not.toContain('scripts');
      expect(visibleIds).toContain('edit');
      expect(visibleIds).toContain('tools');
    }
  });

  it('renders radio bullet (●) with role=menuitemradio for built-in view.* commands and checkmark (✓) for toggles', async () => {
    await initI18n({ language: 'en' });
    await changeLanguage('en');
    const store = createAppStore();
    store.setState({ activeView: 'body', treeVisible: true });
    const services = createAppServices({ store, platform: 'linux' });
    const viewMenus: readonly MenuSpec[] = [
      {
        id: 'view',
        labelKey: 'menu.view.caption',
        items: [
          { kind: 'command', commandId: 'view.body' },
          { kind: 'command', commandId: 'view.source' },
          { kind: 'separator' },
          { kind: 'command', commandId: 'view.tree' },
        ],
      },
    ];
    const user = userEvent.setup();
    render(
      createElement(AppProvider, {
        services,
        children: createElement(MenuBar, { menus: viewMenus }),
      }),
    );
    await user.click(screen.getByTestId('menu-view'));
    const popup = screen.getByTestId('menu-view-popup');
    const bodyItem = within(popup).getByTestId('menu-view-body');
    const sourceItem = within(popup).getByTestId('menu-view-source');
    const treeItem = within(popup).getByTestId('menu-view-tree');

    expect(bodyItem).toHaveAttribute('role', 'menuitemradio');
    expect(bodyItem).toHaveAttribute('aria-checked', 'true');
    const radioDot = bodyItem.querySelector('.mfbe-menu-radio-dot');
    expect(radioDot).not.toBeNull();
    expect(radioDot).toHaveAttribute('data-check-style', 'radio');
    expect(bodyItem.querySelector('.mfbe-menu-check')).not.toHaveTextContent('✓');

    expect(sourceItem).toHaveAttribute('role', 'menuitemradio');
    expect(sourceItem).toHaveAttribute('aria-checked', 'false');
    expect(sourceItem.querySelector('.mfbe-menu-check')).toBeEmptyDOMElement();

    expect(treeItem).toHaveAttribute('role', 'menuitemcheckbox');
    expect(treeItem).toHaveAttribute('aria-checked', 'true');
    expect(treeItem.querySelector('.mfbe-menu-check')).toHaveTextContent('✓');
  });
});

describe('ocrSessionModel & store OCR seam', () => {
  it('constructs UI state, resolves active page/area, proposes .fb2ocr path, and syncs store edits', () => {
    const project = makeOcrProject();
    const uiState = createOcrUiState({
      sessionId: 'ocr_1',
      docId: 'doc_7',
      project,
      fb2TreeWasVisible: false,
    });
    expect(uiState.activePageId).toBe('lp_1');
    expect(uiState.selectedPageIds).toEqual(['lp_1']);
    expect(uiState.zoomMode).toBe('fitPage');
    expect(activeOcrPage(uiState)?.id).toBe('lp_1');

    // defaultPageView setting applies when opening a new PDF without remembered state
    const widthState = createOcrUiState({
      sessionId: 'ocr_2',
      docId: 'doc_8',
      project,
      fb2TreeWasVisible: true,
      defaultPageView: 'fitWidth',
    });
    expect(widthState.zoomMode).toBe('fitWidth');

    // restoredViewState restores remembered page & zoom mode on reopening a saved project
    const twoPageProj: OcrProjectDocument = {
      ...project,
      pages: [project.pages[0]!, { ...project.pages[0]!, id: 'lp_2', areas: [] }],
    };
    const restoredState = createOcrUiState({
      sessionId: 'ocr_3',
      docId: 'doc_9',
      project: twoPageProj,
      projectPath: '/books/saved.fb2ocr',
      fb2TreeWasVisible: true,
      defaultPageView: 'fitPage',
      restoredViewState: {
        pageId: 'lp_2',
        pageIndex: 1,
        zoomMode: 'custom',
        zoomPercent: 140,
        verificationDock: 'bottom',
      },
    });
    expect(restoredState.activePageId).toBe('lp_2');
    expect(restoredState.zoomMode).toBe('custom');
    expect(restoredState.zoomPercent).toBe(140);
    expect(restoredState.verificationDock).toBe('bottom');
    expect(selectedOcrArea(uiState)).toBeNull();
    expect(selectedOcrArea({ ...uiState, selectedAreaId: 'a_1' })?.id).toBe('a_1');
    expect(proposedOcrProjectSavePath(uiState)).toBe('Dune.fb2ocr');
    expect(proposedOcrProjectSavePath({ ...uiState, sourceFileName: 'book_scans.zip' })).toBe(
      'book_scans.fb2ocr',
    );
    expect(proposedOcrProjectSavePath({ ...uiState, sourceFileName: 'chapter1_page01.png' })).toBe(
      'chapter1_page01.fb2ocr',
    );
    expect(proposedOcrProjectSavePath({ ...uiState, projectPath: '/books/my.fb2ocr' })).toBe(
      '/books/my.fb2ocr',
    );

    const syntheticDoc = makeSyntheticDoc('doc_7');
    expect(hasNonEmptyOcrDescription(syntheticDoc)).toBe(true);
    const blankDoc: Document = {
      ...syntheticDoc,
      description: {
        ...syntheticDoc.description,
        titleInfo: { ...syntheticDoc.description.titleInfo, bookTitle: '' },
      },
    };
    expect(hasNonEmptyOcrDescription(blankDoc)).toBe(false);
    expect(hasNonEmptyOcrDescription(null)).toBe(false);
    const synced = syncOcrDescriptionDocument(uiState, syntheticDoc, true);
    expect(synced.modified).toBe(true);
    expect(syncOcrDescriptionDocument(synced, syntheticDoc, true)).toBe(synced);
    expect(syncOcrDescriptionDocument(uiState, makeSyntheticDoc('other_doc'), true)).toBe(uiState);

    // Store seam: entering OCR mode, syncing description edits, and exiting cleanly
    const store = createAppStore({ treeVisible: false });
    store.setState({ editorMode: 'ocr', activeView: 'page' });
    actions.setOcrState(store, uiState);
    actions.setDocument(store, syntheticDoc);
    expect(store.getState().ocrState?.modified).toBe(false);

    actions.updateDocument(store, syntheticDoc);
    expect(store.getState().ocrState?.modified).toBe(true);
    expect(store.getState().modified).toBe(true);

    actions.setModified(store, false);
    expect(store.getState().ocrState?.modified).toBe(false);

    // Loading a normal FB2 doc clears stale ocrState
    actions.exitOcrMode(store, 'fb2');
    expect(store.getState().editorMode).toBe('fb2');
    expect(store.getState().ocrState).toBeNull();
    expect(store.getState().treeVisible).toBe(false);
    expect(store.getState().activeView).toBe('body');
  });

  it('defaults activeTool to drawText on blank pages, select on populated pages, and accurately reports area/recognition/uncertain-word availability', () => {
    const populatedProject = makeOcrProject();
    const populatedState = createOcrUiState({
      sessionId: 'ocr_pop',
      docId: 'doc_1',
      project: populatedProject,
      fb2TreeWasVisible: true,
    });
    expect(populatedState.activeTool).toBe('select');
    expect(hasAnyOcrAreas(populatedState)).toBe(true);
    expect(hasRecognizableOcrAreas(populatedState)).toBe(true);
    expect(countOcrUncertainWords(populatedState)).toBe(0);
    expect(reconcileOcrActiveTool('select', populatedProject.pages[0]!)).toBe('select');
    expect(reconcileOcrActiveTool('select', populatedProject.pages[1]!)).toBe('drawText');
    expect(reconcileOcrActiveTool('drawImage', populatedProject.pages[1]!)).toBe('drawImage');

    // Fresh empty project: starts in drawText, no areas to clear or recognize.
    const emptyProject = makeOcrProject({
      pages: populatedProject.pages.map((p) => ({ ...p, areas: [] })),
    });
    const emptyState = createOcrUiState({
      sessionId: 'ocr_empty',
      docId: 'doc_2',
      project: emptyProject,
      fb2TreeWasVisible: true,
    });
    expect(emptyState.activeTool).toBe('drawText');
    expect(defaultOcrToolForPage(emptyProject.pages[0]!)).toBe('drawText');
    expect(hasAnyOcrAreas(emptyState)).toBe(false);
    expect(hasRecognizableOcrAreas(emptyState)).toBe(false);

    // Ignored / full-cover pages with areas still allow Clear, but NOT Recognize or uncertain words.
    const ignoredTextProject = makeOcrProject({
      pages: [
        {
          ...populatedProject.pages[0]!,
          ignored: true,
          areas: [
            {
              ...populatedProject.pages[0]!.areas[0]!,
              recognition: {
                text: 'hello',
                source: 'ocr',
                detectedLang: 'eng',
                userEdited: false,
                stale: false,
                uncertainWords: [{ start: 0, end: 5, conf: 42 }],
              },
            },
          ],
        },
        populatedProject.pages[1]!,
      ],
    });
    const ignoredTextState = createOcrUiState({
      sessionId: 'ocr_ign',
      docId: 'doc_3',
      project: ignoredTextProject,
      fb2TreeWasVisible: true,
    });
    expect(hasAnyOcrAreas(ignoredTextState)).toBe(true);
    expect(hasRecognizableOcrAreas(ignoredTextState)).toBe(false);
    expect(countOcrUncertainWords(ignoredTextState)).toBe(0);

    // Unignored page with uncertain word counts accurately, and cleanup helper tracks non-default filters.
    const withUncertainProject = makeOcrProject({
      pages: [
        {
          ...populatedProject.pages[0]!,
          areas: [
            {
              ...populatedProject.pages[0]!.areas[0]!,
              recognition: {
                text: 'hello world',
                source: 'ocr',
                detectedLang: 'eng',
                userEdited: false,
                stale: false,
                uncertainWords: [
                  { start: 0, end: 5, conf: 55 },
                  { start: 6, end: 11, conf: 62 },
                ],
              },
            },
          ],
        },
        populatedProject.pages[1]!,
      ],
    });
    const withUncertainState = createOcrUiState({
      sessionId: 'ocr_unc',
      docId: 'doc_4',
      project: withUncertainProject,
      fb2TreeWasVisible: true,
    });
    expect(countOcrUncertainWords(withUncertainState)).toBe(2);

    expect(hasActiveOcrCleanup(populatedProject.pages[0]!.cleanup)).toBe(false);
    expect(
      hasActiveOcrCleanup({ ...populatedProject.pages[0]!.cleanup, backgroundNorm: true }),
    ).toBe(true);
    expect(hasActiveOcrCleanup({ ...populatedProject.pages[0]!.cleanup, brightness: 10 })).toBe(
      true,
    );
  });
});
