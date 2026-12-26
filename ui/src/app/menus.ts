/**
 * Main menu model: the eight top-level menus of the original `IDR_MAINFRAME MENU` with the same
 * items, separators and submenus. Labels come from `menu.*` i18n keys (with `&` accelerators);
 * command items take their label from the command's `labelKey`.
 */

import { isOcrMenuVisible } from '@/features/ocr/ocrModePolicy';

import type { CommandContext } from './commands';

/**
 * A menu item's icon (feature 007, User Story 8; data-model §6, plan DP-6): a 16 px image left of
 * the item's name, `url` carrying the session token. Shown by `MenuItemSlot` (MenuIcon.tsx) in
 * the column of the check mark, so a checkable item never shows one.
 */
export interface MenuIcon {
  url: string;
}

export type MenuItemSpec =
  | { kind: 'command'; commandId: string; icon?: MenuIcon }
  | { kind: 'separator' }
  | {
      kind: 'submenu';
      id: string;
      labelKey: string;
      items: readonly MenuItemSpec[];
      dynamic?: string;
      icon?: MenuIcon;
      /**
       * Enabled only while one of its commands is, and then it tells why with its first command's
       * reason (feature 006: *Table structure*).
       */
      enabledByItems?: boolean;
    }
  /** Informational disabled entry such as "No scripts found". */
  | { kind: 'placeholder'; id: string; labelKey: string };

export interface MenuSpec {
  id: string;
  labelKey: string;
  items: MenuItemSpec[];
  /** Items provided at run time (recent files, scripts); replaces `items` when non-empty. */
  dynamic?: string;
  /** Optional top-level menu visibility predicate (feature 025: OCR menu shown only in OCR mode). */
  visible?: (ctx: CommandContext) => boolean;
}

const sep: MenuItemSpec = { kind: 'separator' };
const cmd = (commandId: string): MenuItemSpec => ({ kind: 'command', commandId });

/**
 * Top-level FB2-only menus (`Add`, `Style`, `Scripts`) whose commands are always inapplicable
 * in Manual OCR and Package modes are hidden completely outside FB2 mode.
 */
export function isFb2OnlyMenuVisible(ctx: CommandContext): boolean {
  return ctx.store.getState().editorMode === 'fb2';
}

/**
 * *Table structure* (feature 006, FR-039; data-model §9.1, §9.2): the 24 table commands in the
 * eight groups of FR-039, separators between them - rows, columns, merge and split, header
 * cells, repair, whole tables, move and duplicate, paragraphs. The one list of the Edit menu's
 * submenu and of the context menus' *Table structure* submenus.
 */
export const TABLE_STRUCTURE_ITEMS: readonly MenuItemSpec[] = [
  cmd('table.insertRowAbove'),
  cmd('table.insertRowBelow'),
  cmd('table.deleteRow'),
  sep,
  cmd('table.insertColumnLeft'),
  cmd('table.insertColumnRight'),
  cmd('table.deleteColumn'),
  sep,
  cmd('table.mergeCells'),
  cmd('table.splitCell'),
  sep,
  cmd('table.toggleHeaderCell'),
  cmd('table.makeHeaderCells'),
  cmd('table.makeNormalCells'),
  cmd('table.toggleHeaderRow'),
  cmd('table.toggleHeaderColumn'),
  sep,
  cmd('table.repair'),
  sep,
  cmd('table.select'),
  cmd('table.delete'),
  sep,
  cmd('table.moveRowUp'),
  cmd('table.moveRowDown'),
  cmd('table.moveColumnLeft'),
  cmd('table.moveColumnRight'),
  cmd('table.duplicateRow'),
  cmd('table.duplicateColumn'),
  sep,
  cmd('table.paragraphBefore'),
  cmd('table.paragraphAfter'),
];

export const MAIN_MENU: readonly MenuSpec[] = [
  {
    id: 'file',
    labelKey: 'menu.file.caption',
    items: [
      {
        kind: 'submenu',
        id: 'newMenu',
        labelKey: 'menu.file.newSubmenu',
        enabledByItems: true,
        items: [cmd('file.new'), cmd('file.newPackage'), cmd('file.newOcrProject')],
      },
      cmd('file.open'),
      cmd('file.openOcrProject'),
      cmd('file.save'),
      cmd('file.saveAs'),
      cmd('file.validate'),
      sep,
      {
        // The description import of feature 004 (FR-030) in place of the plugin placeholder.
        kind: 'submenu',
        id: 'import',
        labelKey: 'menu.file.import',
        items: [
          cmd('file.importDescription'),
          cmd('file.importMarkdown'),
          cmd('file.importEpub'),
          cmd('file.importPdf'),
          cmd('file.importPdfManualOcr'),
          cmd('file.importTxt'),
          cmd('file.importMobi'),
          cmd('file.importDocx'),
        ],
      },
      {
        // The FBD export of feature 004 (FR-040) in place of the plugin placeholder.
        kind: 'submenu',
        id: 'export',
        labelKey: 'menu.file.export',
        items: [
          cmd('file.exportFbd'),
          cmd('file.exportMarkdown'),
          cmd('file.exportMarkdownZip'),
          cmd('file.exportEpub'),
          cmd('file.exportPdf'),
          cmd('file.exportTxt'),
          cmd('file.exportMobi'),
          cmd('file.exportDocx'),
        ],
      },
      sep,
      {
        kind: 'submenu',
        id: 'recent',
        labelKey: 'menu.file.recent',
        dynamic: 'recent',
        items: [{ kind: 'placeholder', id: 'none', labelKey: 'menu.file.noRecent' }],
      },
      sep,
      cmd('file.exit'),
    ],
  },
  {
    id: 'edit',
    labelKey: 'menu.edit.caption',
    items: [
      cmd('edit.undo'),
      cmd('edit.redo'),
      sep,
      cmd('edit.cut'),
      cmd('edit.copy'),
      cmd('edit.paste'),
      cmd('edit.pastePlain'),
      sep,
      cmd('edit.find'),
      cmd('edit.findNext'),
      cmd('edit.replace'),
      sep,
      cmd('edit.gotoFootnote'),
      cmd('edit.gotoMatchTag'),
      cmd('edit.gotoWrongTag'),
      sep,
      cmd('edit.clone'),
      cmd('edit.split'),
      cmd('edit.merge'),
      cmd('edit.removeOuter'),
      sep,
      // *Table structure* (feature 006, FR-039): the table commands edit a table, so they live in
      // the Edit menu, not the Add menu (requester, issue #6).
      {
        kind: 'submenu',
        id: 'tableStructure',
        labelKey: 'menu.edit.tableStructure',
        items: TABLE_STRUCTURE_ITEMS,
        enabledByItems: true,
      },
    ],
  },
  {
    id: 'view',
    labelKey: 'menu.view.caption',
    items: [
      cmd('view.toolbarCommands'),
      cmd('view.toolbarScripts'),
      cmd('view.linksBar'),
      cmd('view.tableBar'),
      cmd('view.statusBar'),
      cmd('view.tree'),
      // The AI assistant panel (feature 005): the entry is hidden while the assistant is
      // disabled (`Command.visible`), so this list does not change with the setting.
      cmd('ai.toggle'),
      sep,
      cmd('view.page'),
      cmd('view.description'),
      cmd('view.body'),
      cmd('view.source'),
      cmd('view.styles'),
      // Feature 011 (US10): the book as a reader shows it.
      cmd('view.preview'),
      sep,
      cmd('view.showIds'),
      cmd('view.showBookStyles'),
      cmd('view.fastMode'),
    ],
  },
  {
    id: 'add',
    labelKey: 'menu.add.caption',
    visible: isFb2OnlyMenuVisible,
    items: [
      cmd('insert.body'),
      cmd('insert.title'),
      cmd('insert.epigraph'),
      cmd('insert.annotation'),
      sep,
      cmd('insert.textAuthor'),
      cmd('insert.image'),
      cmd('insert.inlineImage'),
      cmd('insert.poem'),
      cmd('insert.cite'),
      cmd('insert.table'),
      cmd('insert.sectionImage'),
      sep,
      cmd('insert.binary'),
    ],
  },
  {
    id: 'style',
    labelKey: 'menu.style.caption',
    visible: isFb2OnlyMenuVisible,
    items: [
      cmd('style.normal'),
      cmd('style.textAuthor'),
      cmd('style.subtitle'),
      sep,
      cmd('style.link'),
      cmd('style.footnote'),
      cmd('style.removeLink'),
      sep,
      // Feature 011 (US9): the book's named styles, filled at run time (namedStyles.ts).
      {
        kind: 'submenu',
        id: 'namedStyle',
        labelKey: 'menu.style.namedStyle',
        dynamic: 'namedStyles',
        // Greyed while none of its entries can run, with the first one's reason (FR-020f).
        enabledByItems: true,
        items: [cmd('style.namedNone'), sep, cmd('style.removeNamed')],
      },
    ],
  },
  {
    id: 'tools',
    labelKey: 'menu.tools.caption',
    items: [
      cmd('tools.words'),
      cmd('tools.settings'),
      sep,
      cmd('tools.spellcheck'),
      sep,
      cmd('tools.batchConverter'),
    ],
  },
  {
    id: 'scripts',
    labelKey: 'menu.scripts.caption',
    visible: isFb2OnlyMenuVisible,
    dynamic: 'scripts',
    items: [{ kind: 'placeholder', id: 'none', labelKey: 'menu.scripts.none' }],
  },
  {
    id: 'ocr',
    labelKey: 'menu.ocr.caption',
    visible: isOcrMenuVisible,
    items: [
      {
        kind: 'submenu',
        id: 'tools',
        labelKey: 'menu.ocr.subTools',
        items: [
          cmd('ocr.toolSelect'),
          cmd('ocr.toolDrawText'),
          cmd('ocr.toolDrawNotes'),
          cmd('ocr.toolDrawImage'),
          cmd('ocr.toolDrawIgnored'),
          sep,
          cmd('ocr.toolCutVertical'),
          cmd('ocr.toolCutHorizontal'),
        ],
      },
      {
        kind: 'submenu',
        id: 'recognition',
        labelKey: 'menu.ocr.subRecognition',
        items: [
          cmd('ocr.analyzeLayout'),
          sep,
          cmd('ocr.recognizeArea'),
          cmd('ocr.reRecognizeArea'),
          cmd('ocr.extractEmbeddedText'),
          cmd('ocr.recognizeScope'),
          sep,
          cmd('ocr.projectLanguages'),
        ],
      },
      {
        kind: 'submenu',
        id: 'areasTemplates',
        labelKey: 'menu.ocr.subAreasTemplates',
        items: [cmd('ocr.saveTemplate'), cmd('ocr.manageTemplates'), sep, cmd('ocr.clearAreas')],
      },
      {
        kind: 'submenu',
        id: 'pageTransforms',
        labelKey: 'menu.ocr.subPageTransforms',
        items: [
          cmd('ocr.rotateCw'),
          cmd('ocr.rotateCcw'),
          cmd('ocr.rotate180'),
          sep,
          cmd('ocr.autoRotate'),
          cmd('ocr.autoDeskew'),
          cmd('ocr.splitPage'),
          cmd('ocr.scanCleanup'),
          sep,
          cmd('ocr.resetPageTransforms'),
        ],
      },
      {
        kind: 'submenu',
        id: 'pages',
        labelKey: 'menu.ocr.subPages',
        items: [
          cmd('ocr.addPages'),
          cmd('ocr.insertPagesBefore'),
          cmd('ocr.insertPagesAfter'),
          cmd('ocr.insertPageClipboard'),
          sep,
          cmd('ocr.replacePageImage'),
          cmd('ocr.extractPagePng'),
          cmd('ocr.copyPageImage'),
          sep,
          cmd('ocr.deletePages'),
          sep,
          cmd('ocr.toggleIgnorePage'),
          cmd('ocr.markPageAsImage'),
          cmd('ocr.toggleCover'),
        ],
      },
      sep,
      cmd('ocr.nextUncertainWord'),
      cmd('ocr.toggleVerificationPane'),
      cmd('ocr.toggleAreaOverlays'),
      sep,
      cmd('ocr.generateFb2'),
    ],
  },
  {
    id: 'training',
    labelKey: 'menu.training.caption',
    visible: isOcrMenuVisible,
    items: [
      cmd('ocr.trainFont'),
      cmd('ocr.manageTrainedFonts'),
      sep,
      cmd('ocr.projectAccuracy'),
      cmd('ocr.globalAccuracy'),
      cmd('ocr.applySubstitutions'),
    ],
  },
  {
    id: 'help',
    labelKey: 'menu.help.caption',
    items: [cmd('help.open'), sep, cmd('help.checkVersion'), cmd('help.about')],
  },
];

/** `data-testid` of a menu item: `menu-file-new`, `menu-add-body`, `menu-file-recent`... */
export function menuItemTestId(menuId: string, item: MenuItemSpec, index: number): string {
  switch (item.kind) {
    case 'command':
      return `menu-${menuId}-${item.commandId.slice(item.commandId.indexOf('.') + 1)}`;
    case 'submenu':
      return `menu-${menuId}-${item.id}`;
    case 'placeholder':
      return `menu-${menuId}-${item.id}`;
    case 'separator':
      return `menu-${menuId}-separator-${index}`;
  }
}

/** Items supplied at run time for `dynamic` menus/submenus (recent files, scripts, plugins). */
export type DynamicMenuItems = Partial<Record<string, MenuItemSpec[]>>;
