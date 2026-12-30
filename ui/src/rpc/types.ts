/**
 * Typed surface of the core <-> UI JSON-RPC contract
 * (specs/001-maxima-fb2-editor/contracts/rpc-api.md, version 1, with the additive changes of
 * specs/002-tester-feedback-fixes/contracts/rpc-api.md, minor 1,
 * specs/003-second-feedback-batch/contracts/rpc-api.md, minor 2,
 * specs/004-third-feedback-batch/contracts/rpc-api.md, minor 3, and
 * specs/005-ai-assistant/contracts/rpc-api.md, minor 4).
 *
 * Every method of rpc-api.md §3 and §5 appears in `RpcMethods`; every notification of §4 in
 * `RpcNotifications`. Document types come from the shared model (`@/model/document`).
 * Change the contract first, then this file, then the C++ handler table.
 */

import type {
  AnnotationNode,
  BinaryMeta,
  BlockNode,
  BodyNode,
  CellNode,
  DateNode,
  Description,
  Document,
  DocumentInfo,
  EpigraphNode,
  InlineNode,
  RowNode,
  SectionNode,
  StanzaNode,
  TextAuthorNode,
  TextNode,
  TitleNode,
  ValidationIssue,
  ValidationReport,
  VerseNode,
  DocumentSource,
} from '@/model/document';
import type { ScriptSourceResult, ScriptsListResult } from '@/scripting/types';

export type { BinaryMeta, Document, ValidationIssue, ValidationReport } from '@/model/document';

export { RPC_API_MINOR, RPC_API_VERSION } from './version';

/** Feature 017: an encoding of the TXT export and import, its catalogue key for the dialog's list. */
export interface TxtEncoding {
  name: string;
  labelKey: string;
}

/** Feature 017 (D16): what `txt.export` wrote, and the characters its encoding replaced or left out. */
export interface TxtExportResult {
  path: string;
  replaced: { char: string; count: number; as: string }[];
  leftOut: number;
}

/** Feature 017 (D11): every encoding, and the encodings offered to a Russian, Ukrainian and English book. */
export interface TxtEncodings {
  all: TxtEncoding[];
  ru: string[];
  uk: string[];
  en: string[];
}

/* ------------------------------------------------------------------------ */
/* Error codes (rpc-api.md §1)                                              */
/* ------------------------------------------------------------------------ */

export const RpcErrorCode = {
  // JSON-RPC 2.0 protocol errors
  parseError: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internalError: -32603,
  // Application errors
  docNotFound: 1000,
  docParseError: 1001,
  docIoError: 1002,
  docSourceMalformed: 1003,
  docNotFictionBook: 1004,
  /** `doc.mapPositions`: `serial` is not the session's current position map (feature 004). */
  docPositionsStale: 1005,
  /** `doc.exportDescription`: the target is the open document's own file (feature 004). */
  docSameAsOpenFile: 1006,
  binaryNotFound: 1010,
  /** `binary.rename`: the new id is not an XML NCName; `data` {newId} (feature 009). */
  binaryIdInvalid: 1011,
  /** `binary.rename`: another binary has the new id; `data` {newId} (feature 009). */
  binaryIdTaken: 1012,
  /** Feature 010: `binary.add` with `imagesOnly` - the file is not a picture the core decodes {path}. */
  binaryNotImage: 1013,
  /** Feature 010: `import.readMarkdown` - the file is not text {path} / larger than it reads {path, limit}. */
  importNotText: 1100,
  importTooLarge: 1101,
  /**
   * Feature 012: `epub.open` refused the file {reason: `epub.notZip` | `epub.noPackage` |
   * `epub.protected` | `epub.tooLarge` | `epub.zipBomb` | `epub.tooManyEntries` |
   * `epub.encryptedZip`, path}; an export's EPUB could not be written {reason: `epub.badName` |
   * `epub.targetIsSource` | `epub.unknownToken` | `epub.ioError`, name?, path?}.
   */
  epubRefused: 1110,
  epubWriteFailed: 1111,
  /** Feature 014: a PDF export that cannot go on (reason pdf.*, contracts/rpc-api.md). */
  pdfExportFailed: 1112,
  /** Feature 016: a PDF import that cannot go on ({reason}, contracts/rpc-api.md). */
  pdfImportFailed: 1113,
  /** Feature 016: an unknown or ended pdfImport token. */
  pdfImportUnknownToken: 1114,
  /** Feature 017: a text file the TXT import refuses ({reason}, contracts/rpc-api.md). */
  textImportRefused: 1115,
  /** Feature 017: an unknown or ended txtImport token. */
  txtImportUnknownToken: 1116,
  /** Feature 018: `mobiImport.*` refused the file ({reason, path?, kind?, limit?, pixels?}). */
  mobiRefused: 1117,
  /** Feature 018: `mobi.write.*` failed to write ({reason, path?, detail?}). */
  mobiWriteFailed: 1118,
  /** Feature 018: an unknown or ended `mobi.write` or `mobiImport` token ({token}). */
  mobiUnknownToken: 1119,
  /** Feature 019: `batch.*` failure ({reason, path?, detail?}). */
  batchError: 1120,
  /** Feature 022: FBD ZIP package mode errors (`package.*`, contracts/rpc-api.md). */
  packageNotFound: 1121,
  packageInvalidFile: 1122,
  packageInvalidArchive: 1123,
  packageSaveFailed: 1124,
  /** Feature 023: DOCX export/import errors (`docx.write.*`, `docxImport.*`). */
  docxRefused: 1125,
  docxWriteFailed: 1126,
  docxUnknownToken: 1127,
  /** Feature 025: Interactive Manual OCR Editor Mode errors (`ocrProject.*`, `ocrTemplates.*`). */
  ocrProjectInvalid: 1128,
  ocrProjectUnsupportedVersion: 1129,
  ocrProjectUnknownSession: 1130,
  ocrProjectPasswordRequired: 1131,
  ocrProjectWorkerFailed: 1132,
  ocrProjectSaveFailed: 1133,
  ocrTemplateError: 1134,
  /** Feature 027: OCR font training, pack import, and accuracy rule errors. */
  ocrPackInvalid: 1135,
  ocrPackNotTrainable: 1136,
  ocrPackExists: 1137,
  ocrFontNotFound: 1138,
  ocrFontNameConflict: 1139,
  ocrTrainingInvalid: 1140,
  ocrTrainingFailed: 1141,
  ocrRuleInvalid: 1142,
  /** Feature 029: Linux AppImage self-update errors (`app.updateAppImage`). */
  updateNotSupported: 1143,
  updateInvalidUrl: 1144,
  updateDownloadFailed: 1145,
  updateChecksumMissing: 1146,
  updateChecksumMismatch: 1147,
  updateReplaceFailed: 1148,
  spellDictionaryUnavailable: 1020,
  scriptNotFound: 1030,
  scriptInvalidManifest: 1031,
  settingsInvalid: 1040,
  dialogUnavailable: 1050,
  releaseUnavailable: 1060,
  /** `app.restart` without a shell (browser/dev mode): the UI reloads its page (feature 003). */
  restartUnavailable: 1070,
  /** `app.restart`: the shell could not start the new instance; `data.reason` (feature 003). */
  restartFailed: 1071,
  /** `doc.open`: another archive kind; only ZIP is read - `data` {kind} (feature 009). */
  archiveUnsupported: 1080,
  /** `doc.open`: a ZIP archive without an FB2 book or descriptor (feature 009). */
  archiveNoBook: 1081,
  /** `doc.open`: the chosen book cannot be read - `data` {entry, reason} (feature 009). */
  archiveEntryUnreadable: 1082,
  /** `doc.open` with `entry`: that book is no longer in the archive - `data` {entry, books}. */
  archiveEntryMissing: 1083,
  cancelled: 1090,
  /**
   * `ai.complete` / `ai.models` / `ai.test`: the target cannot be resolved to a service the
   * call may contact - `data.reason` is `disabled` | `unknownService` | `emptyAddress` |
   * `noModel` | `noAgreement`, with `id` or `service` (feature 005, rpc-api.md §3.12).
   */
  aiNoService: 1200,
  // feature 005 — doc.fragment*, schema.text, scripts.write
  /** `doc.fragmentFromXml`: the parent element cannot hold this element; `data` {element, parent}. */
  aiFragmentNotAllowed: 1201,
  /**
   * `scripts.write`: the id belongs to a bundled script and the target is not the assistant's
   * folder (from which a write replaces it, feature 007); `data` {id}.
   */
  aiScriptIdBundled: 1202,
  /** `scripts.write`: a user script with this id or this folder exists and `overwrite` is not set; `data` {id, path}. */
  aiScriptExists: 1203,
  /** `scripts.backups.restore`: the script has no backup of this id (feature 007); `data` {id, backupId}. */
  scriptBackupNotFound: 1204,
  // Client-side conditions raised by the RPC client itself (never sent by the core).
  clientTimeout: -32001,
  clientDisconnected: -32002,
  clientInvalidResponse: -32003,
} as const;

export type RpcErrorCodeValue = (typeof RpcErrorCode)[keyof typeof RpcErrorCode];

/** Wire shape of a JSON-RPC error object. */
export interface RpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

/** `data` payloads documented for specific error codes. */
export interface DocParseErrorData {
  line: number;
  column: number;
  message: string;
}
export interface DocIoErrorData {
  path: string;
  reason: string;
}
export interface SpellDictionaryUnavailableData {
  lang: string;
}
export interface SettingsInvalidData {
  field: string;
}
/** `data` of 1060 `app.releaseUnavailable`: why the latest-release request failed. */
export interface ReleaseUnavailableData {
  reason: 'offline' | 'timeout' | 'http' | 'format';
}

/* ------------------------------------------------------------------------ */
/* Shared value types                                                       */
/* ------------------------------------------------------------------------ */

/** The views; feature 011 (US8) adds `styles`, feature 025 adds `page` (Manual OCR mode). */
export type ViewId = 'description' | 'body' | 'source' | 'styles' | 'page';
export type UiLanguage = 'en' | 'ru' | 'uk';
export type ThemeSetting = 'system' | 'light' | 'dark';
export type UiLanguageSetting = UiLanguage | 'system';
/** How often the editor checks for a new version at start-up (feature 003, data-model §5). */
export type VersionCheckSchedule = 'everyStart' | 'daily' | 'weekly' | 'monthly' | 'never';

export type Platform = 'windows' | 'linux' | 'mac';

/**
 * The in-session caret of a view (the `CaretRegistry`: view switching, go-to-issue). Since
 * feature 004 nothing stored reaches it; the remembered place is a `RememberedPosition`.
 */
export interface Caret {
  view: ViewId;
  nodeId?: string;
  offset?: number;
  line?: number;
  column?: number;
}

/**
 * The remembered Body position of a file (feature 004 US8, rpc-api.md "Definitions shared by
 * the additions"): `path` a structural path under one of the three roots the Body view shows
 * (`body[n]`, `title-info/annotation[1]`, `document-info/history[1]`), `offset` a model offset
 * inside that text block (UTF-16 units of text plus 1 per inline atom, >= 0). It survives
 * saves, Source visits and restarts, unlike a session's node id.
 */
export interface RememberedPosition {
  path: string;
  offset: number;
}

/**
 * A Body-side position for `doc.mapPositions` (feature 004 US7, data-model §7): a node of the
 * Document JSON and a model offset inside it (UTF-16 code units of text plus 1 per inline atom,
 * marks of no width; 0 for a node without inline content).
 */
export interface ModelPoint {
  nodeId: string;
  offset: number;
}

export interface RecentFile {
  path: string;
  /** The book inside the ZIP archive at `path` (feature 009, resource formats 1.8). */
  entry?: string;
  lastOpened: string; // ISO timestamp
  /**
   * @deprecated Since feature 004 the core never writes it again (remembered positions live in
   * `positions.json`, `doc.position`); an item read from a file of release 0.0.3 or earlier
   * may still carry it until that file is next written. Read-only; removed with the next major.
   */
  caret?: Caret;
  /** Present when the core has already noticed that the file is missing. */
  exists?: boolean;
}

export interface ResourceLayer {
  layer: 'settings' | 'user' | 'portable' | 'bundled';
  path: string;
  exists: boolean;
  writable: boolean;
}

/** Feature 029 (data-model.md §4.1): Linux AppImage runtime & writability status. */
export interface AppImageStatus {
  active: boolean;
  writable: boolean;
  arch: string;
  reason?: 'notAppImage' | 'readOnly' | 'missingPath';
}

export interface AppInfo {
  version: string;
  build: string;
  platform: Platform;
  cefVersion?: string;
  uiLanguage: UiLanguage;
  /** Operating-system language reported by the core (`ru`, `en-US`, ...), when known. */
  systemLanguage?: string;
  dataDir: string;
  logDir: string;
  resourceLayers: ResourceLayer[];
  apiVersion: number;
  /**
   * Additive contract revision (feature 002: 1, feature 003: 2, feature 004: 3, feature 005:
   * 4, ..., feature 029: 26, feature 030: 27, feature 031: 28, feature 032: 29); the UI accepts minor >= 1 and, with a core that answers no `serial`,
   * switches views without mapping; the AI assistant requires >= 4 and registers nothing with an older core.
   */
  apiMinor: number;
  /** Feature 019 (contracts/rpc-api.md §2.1): host logical CPU core count (>= 1). */
  cpuCores?: number;
  /** Feature 029 (contracts/rpc-api-029.md §1): Linux AppImage update eligibility. */
  appImage?: AppImageStatus;
}

export type ImageFormat = 'jpeg' | 'png';

/** A status bar pane the user can hide (feature 009, `view.statusBarPanes`). */
export type StatusBarPane =
  'path' | 'position' | 'selection' | 'character' | 'encoding' | 'validity' | 'insmode';

/** settings.json, resource-formats.md §6. */
/** The PDF export's page sizes (feature 014, D3), portrait only. */
export type PdfPageSizeId =
  'a4' | 'b5' | 'a5' | 'b6' | 'a6' | 'legal' | 'letter' | 'executive' | 'statement';

/** Feature 018 (contracts/settings.md): MOBI export format, TOC placement, series prefix, and open-at point. */
export type MobiFormat = 'mobi7' | 'joint' | 'kf8';
export type MobiTocPlacement = 'afterTitle' | 'end' | 'none';
export type MobiSeriesInTitle = 'off' | 'numberBefore' | 'seriesAndNumber';
export type MobiOpenAt = 'titlePage' | 'mainText';

export type DocumentExportFormat = 'docx' | 'odt';
export type DocumentInputFormat = 'docx' | 'odt' | 'doc' | 'rtf';
export type TxtImagePlaceholdersMode = 'none' | 'titledOnly' | 'all';

export type DocxFontFamilyPreset =
  | 'Georgia'
  | 'Times New Roman'
  | 'Cambria'
  | 'Garamond'
  | 'Noto Serif'
  | 'DejaVu Serif'
  | 'Liberation Serif'
  | 'Calibri'
  | 'Arial'
  | 'custom';
export type DocxTocPlacement = 'afterTitle' | 'end' | 'none';
export type DocxNotesPlacement = 'footnotes' | 'endnotes';

/** Feature 018 (contracts/rpc-api.md §4): multi-select dropdown inside `dialog.saveFile`. */
export interface SaveFileSelectChoice {
  value: string;
  label: string;
  /** Optional plain-file extension without dot (e.g. "mobi", "azw3") for live filename/filter updates. */
  extension?: string;
}

export interface SaveFileSelect {
  id: string;
  label: string;
  choices: SaveFileSelectChoice[];
  selected: string;
}

export interface Settings {
  schemaVersion: 1;
  view: {
    uiLanguage: UiLanguageSetting;
    /** Interface colours: follow the operating system, or force light/dark. */
    theme: ThemeSetting;
    bodyFont: string;
    bodyFontSize: number;
    bodyTextColor: string;
    bodyBackground: string;
    sourceFont: string;
    sourceWrap: boolean;
    sourceSyntaxHighlight: boolean;
    sourceShowEol: boolean;
    sourceShowWhitespace: boolean;
    sourceLineNumbers: boolean;
    sourceMatchTags: boolean;
    /** Source view: offer tag names after `<` and the closing tag after `</` (feature 003). */
    sourceTagCompletion: boolean;
    spellEnabled: boolean;
    spellHighlight: boolean;
    /** Dictionary tags used in addition to the book's own (feature 008); default en_US, ru_RU. */
    spellExtraDictionaries: string[];
    customDictionaryPath: string;
    fastMode: boolean;
    /** The status bar panes shown (feature 009, FR-056); the message pane always shows. */
    statusBarPanes: StatusBarPane[];
    /**
     * Feature 011 (D34): the Document tree's Elements choices, entry id -> shown; an entry not in
     * the object takes the original's default (views/tree/elementKinds.ts). Absent from cores
     * older than apiMinor 10.
     */
    treeElements?: Record<string, boolean>;
    /** Feature 011 (D51): mark the elements that have an id (the Body view's tabs, the tree's badge). */
    showIds?: boolean;
    /**
     * Feature 012 (D36): the Body view draws the book's own stylesheets (View > Show Book Styles);
     * default false. Absent from cores older than apiMinor 11.
     */
    showBookStyles?: boolean;
  };
  other: {
    defaultEncoding: string;
    keepEncoding: boolean;
    /** Keep the previous version as `<file>.bak` on every save (feature 009, FR-006; default on). */
    keepBackup: boolean;
    restorePosition: boolean;
    scriptsFolder: string;
    genresFolder: string;
    /** Settings > Other "Dictionaries folder": the settings layer of dictionaries ("" = default). */
    dictionariesFolder: string;
    /** Settings > Other "Template folder": where `blank.fb2` is looked up first ("" = default). */
    templateFolder: string;
    askOnNonClearImage: boolean;
    insertClearImages: boolean;
    pasteImageFormat: ImageFormat;
    jpegQuality: number;
    /** Marker shown for U+00A0: the plain space (no marker, default), □, ▫ or ◦. */
    nbspDisplayChar: string;
    /** Automatic check for a new version at start-up (feature 003, default `monthly`). */
    versionCheck: VersionCheckSchedule;
    /** Switch the keyboard layout when a document is opened (feature 004, FR-090). */
    switchKeyboardLayout: boolean;
    /**
     * The shell's identifier of the chosen layout (Windows KLID `00000419`, macOS input source
     * id, X11 group name; "" = none chosen); the id alone decides the match at an open.
     */
    keyboardLayoutId: string;
    /** The name the system gave the chosen layout when it was picked ("<name> (not installed)"). */
    keyboardLayoutName: string;
    /** A book opened from outside while a copy runs (feature 008, FR-008). */
    openFromOutside: 'ask' | 'thisWindow' | 'newWindow';
    /** Default editor mode at startup without a file argument (feature 022, FR-006; default 'fb2'). */
    startupMode?: StartupMode;
  };
  words: {
    showExclusionsInWordsDialog: boolean;
  };
  /**
   * The PDF export's settings (feature 014, D25, FR-070). Optional in the type: a core of an
   * earlier API minor sends none, and every reader falls back to the defaults below.
   */
  pdf?: {
    /** One of the nine sizes of D3; default `a4`. */
    defaultPageSize: PdfPageSizeId;
    /** A shipped family's id or an added font's id; an unknown one reads as `noto-serif`. */
    textFont: string;
    textSize: 'smaller' | 'standard' | 'larger' | 'custom';
    margins: 'narrow' | 'standard' | 'wide' | 'custom';
    /** The text size a `custom` choice uses, in tenths of a point (60 to 240); default 115. */
    customTextSize: number;
    /** The margins a `custom` choice uses, in millimetres (5 to 50); default 22. */
    customMargin: number;
    /** Feature 017 (D20): the default of the dialog's *Save in ZIP archive*; default false. */
    zip?: boolean;
  };
  /** Feature 017 (D21): the default of the one-file Markdown export's *Include pictures*; default true. */
  markdown?: { includePictures: boolean };
  /** Feature 017/024 (D19, contracts/settings.md): the TXT export's defaults. */
  txt?: {
    encodingMode: 'utf-8' | 'language';
    encodings: { en: string; ru: string; uk: string; other: string };
    bom: boolean;
    zip: boolean;
    imagePlaceholders?: TxtImagePlaceholdersMode;
  };
  /** Feature 018 (contracts/settings.md): the MOBI export's defaults. */
  mobi?: {
    format: MobiFormat;
    tocPlacement: MobiTocPlacement;
    seriesInTitle: MobiSeriesInTitle;
    openAt: MobiOpenAt;
    kf8PopupFootnotes: boolean;
    zip: boolean;
  };
  /** Feature 023/024 (contracts/settings.md): Document (DOCX / ODT) export defaults. */
  docx?: {
    defaultFormat?: DocumentExportFormat;
    defaultPageSize: PdfPageSizeId;
    margins: 'narrow' | 'standard' | 'wide' | 'custom';
    customMargin: number;
    fontFamily: DocxFontFamilyPreset;
    customFontFamily: string;
    textSizePt: number;
    tocPlacement: DocxTocPlacement;
    notesPlacement: DocxNotesPlacement;
    zip: boolean;
  };
  /** Feature 020 (data-model.md §1.1): per-format import defaults (Settings -> Imports). */
  imports?: {
    pdf: {
      useOcr: boolean;
    };
  };
  /** Feature 020/025/029: global OCR configuration (Settings -> OCR). */
  ocr?: {
    folder: string;
    autoDetect: boolean;
    enabledLanguages: string[];
    importDpiMode?: 'current' | 'fixed';
    importDpi?: number;
    defaultPageView?: OcrDefaultPageView;
    autoDetectTitles?: boolean;
    autoDetectInlineStyles?: boolean;
    autoDetectScripts?: boolean;
  };
  /** Feature 025/029 (data-model.md §1): persistent Generate FB2 assembly defaults. */
  ocrEditor?: {
    rejoinHyphens: boolean;
    mergeParagraphs: boolean;
    linkSuperscriptNotes?: boolean;
  };
  /** Feature 021 (data-model.md §1): Maxima Library Lookup Service v2 configuration (non-secret). */
  maximaLibrary?: MaximaLibrarySettings;
  /** Feature 022: FBD ZIP Package mode automatic cover import defaults (Settings -> Package). */
  package?: {
    autoCoverPdf: boolean;
    autoCoverEpub: boolean;
    autoCoverMobi: boolean;
  };
  session: {
    /**
     * Window placement (feature 003: recorded by the shell at quit): the normal bounds plus
     * `maximized` when the window was maximised.
     */
    windowGeometry: {
      x: number;
      y: number;
      width: number;
      height: number;
      maximized?: boolean;
    } | null;
    toolbars: ToolbarVisibility;
    treeVisible: boolean;
    /**
     * Width of the Document Tree pane in CSS px (feature 004, FR-003; default 260, core range
     * 100-10000). Written when a divider drag ends; the UI clamps the width it applies to the
     * window (pane 160 px, view 320 px) without rewriting the setting.
     */
    treeWidth: number;
    findHistory: string[];
    replaceHistory: string[];
    /** Customised toolbar layouts ("commands", "scripts"): button ids and "-"; absent = original. */
    toolbarLayouts: Partial<Record<string, string[]>>;
    /** Linux and macOS: the folder last used by Open or Save As ("" = none yet). */
    lastFileDialogFolder: string;
    /**
     * ISO 8601 UTC time of the last version check that got an answer (manual or automatic);
     * absent until one did, never written on failure (feature 003, data-model §5).
     */
    lastVersionCheck?: string;
    /**
     * Width of the AI panel in CSS px (feature 005, FR-040; default 360, core range 100-10000,
     * never clamped by the core). Written when the panel's divider drag ends; the UI clamps
     * the width it applies to 280-800 px and the window without rewriting the setting.
     */
    aiPanelWidth: number;
    /**
     * Whether the AI panel is shown (feature 005, FR-040 as amended 2026-10-23; default true:
     * open at the first start, restored at every start). Written like `treeVisible` when the
     * user shows or hides the panel; whether the visible panel is live or inert follows
     * `ai.mode` and is not stored.
     */
    aiPanelVisible: boolean;
    /**
     * The Table properties dialog's last confirmed values (feature 006, FR-002; rpc-api.md
     * §3.7, resource-formats.md §6): `rows` 1-999 (the normal rows; default 2), `columns` 1-64
     * (default 2), `headerRow` and `headerColumn` (default false). Written whole, all four
     * members in one patch, by the dialog's OK; Cancel writes nothing. A snapshot from an older
     * core has no such member: the dialog then proposes 2, 2, false, false (U26).
     */
    tableDialog: {
      rows: number;
      columns: number;
      headerRow: boolean;
      headerColumn: boolean;
    };
  };
  /** The AI assistant (feature 005, rpc-api.md §3.7, resource-formats.md §B). */
  ai: AiSettings;
}

export interface ToolbarVisibility {
  commands: boolean;
  scripts: boolean;
  links: boolean;
  table: boolean;
  status: boolean;
}

/** Recursive partial used by `settings.set({patch})`; a patch replaces arrays whole. */
export type DeepPartial<T> = {
  [K in keyof T]?: T[K] extends readonly unknown[]
    ? T[K]
    : T[K] extends object
      ? DeepPartial<T[K]>
      : T[K];
};

/**
 * `settings.set` patch; a toolbar layout set to `null` restores the original layout. The `ai`
 * group patches like the others (feature 005, rpc-api.md §3.7): `ai.customVerified` is written
 * whole with its three members, `ai.agreements` replaces the array whole.
 */
export type SettingsPatch = DeepPartial<Omit<Settings, 'session'>> & {
  session?: DeepPartial<Omit<Settings['session'], 'toolbarLayouts'>> & {
    toolbarLayouts?: Partial<Record<string, string[] | null>>;
  };
};

/** data-model.md §3.1. `keys` is a platform-normalised chord (resource-formats.md §7). */
export interface HotkeyBinding {
  commandId: string;
  keys: string;
  source: 'default' | 'user';
}

export interface HotkeyCollision {
  keys: string;
  commandIds: string[];
}

export interface GenreEntry {
  code: string;
  category: string;
  names: Record<string, string>; // { en, ru, ... }
  source: string; // 'standard' | 'user:<file>' | 'bundled:<file>'
}

/** Feature 015 / Feature 020: a kind of user resource, as `resources.passedOver` lists it. */
export type PassedOverKind = 'genres' | 'scripts' | 'dictionaries' | 'template' | 'ocr';

/**
 * Feature 015 / Feature 020 (data-model "Passed-over item"): an item of a user folder that the
 * editor does not use, with its reason.
 */
export interface PassedOverItem {
  kind: PassedOverKind;
  layer: 'settings' | 'user' | 'portable';
  path: string;
  reason:
    | 'name'
    | 'notAFile'
    | 'notAFolder'
    | 'noDescription'
    | 'unreadable'
    | 'encoding'
    | 'partnerMissing'
    | 'invalid'
    | 'empty'
    | 'corrupt'
    | 'unsupportedFile'
    | 'missingFolder'
    | 'unreadableFolder';
  detail?: string;
}

/** Feature 027 (data-model.md §1): Tesseract model precision / trainability classification. */
export type OcrModelPrecision = 'best' | 'fast' | 'legacy' | 'unknown';

/** Feature 027 (data-model.md §1): canonical Tesseract language pack entry for "Not installed" pickers. */
export interface KnownLanguagePack {
  code: string;
  fb2Lang: string;
  script: string;
}

/** Feature 020 / 027 (data-model.md §2.1): an installed OCR language pack discovered across layers. */
export interface OcrLanguagePack {
  code: string;
  fb2Lang: string;
  script: string;
  layer: 'settings' | 'user' | 'portable' | 'bundled';
  path: string;
  sizeBytes: number;
  overridesBundled: boolean;
  bundled: boolean;
  /** Feature 027: binary TF_INT_MODE precision classification. */
  modelPrecision?: OcrModelPrecision;
  /** Feature 027: true iff modelPrecision === 'best' (float trainable LSTM). */
  trainable?: boolean;
}

/** Feature 020 (data-model.md §2.2): an unusable file or folder issue in a user OCR layer. */
export interface OcrPassedOver {
  layer: 'settings' | 'user' | 'portable';
  path: string;
  reason:
    'empty' | 'corrupt' | 'unreadable' | 'unsupportedFile' | 'missingFolder' | 'unreadableFolder';
}

/** Feature 020 / 027 (data-model.md §2.3): live catalog report returned by `ocr.report`. */
export interface OcrCatalogReport {
  packs: OcrLanguagePack[];
  knownPacks?: KnownLanguagePack[];
  osdAvailable: boolean;
  osdLayer: 'settings' | 'user' | 'portable' | 'bundled' | null;
  defaultFolder?: string;
  activeFolder: string;
  customFolder: string;
  customFolderIssue: 'missing' | 'unreadable' | null;
  passedOver: OcrPassedOver[];
}

/** Feature 027 (contracts/rpc-api.md §2.2): result of `ocr.importPack`. */
export interface OcrImportPackResult {
  code: string;
  installedPath: string;
  modelPrecision: OcrModelPrecision;
  trainable: boolean;
  enabled: boolean;
  report: OcrCatalogReport;
}

/** Feature 020 / 025 (contracts/rpc-api.md §4 / §2.2): optional OCR configuration passed on `pdfImport.inspect`. */
export interface PdfImportOcrParams {
  enabled: boolean;
  autoDetect?: boolean;
  languages?: string[];
  maxThreads?: number;
  /** Feature 025: pause after Pass 1 before running OCR when full-page OCR is needed. */
  stopBeforeOcr?: boolean;
}

/** Feature 020 (contracts/rpc-api.md §4): OCR summary returned by `pdfImport.read`. */
export interface PdfImportOcrSummary {
  used: boolean;
  pagesRecognized: number;
  imageBlocksRecognized: number;
  fallbackPages: number;
  lowConfidencePages: number;
  primaryLang: string;
  languages: string[];
}

export interface LanguageEntry {
  code: string; // ISO 639-1
  names: Record<string, string>;
}

export interface SymbolEntry {
  codepoint: number;
  names: Record<string, string>;
  defaultHotkey?: string;
}

/**
 * `spell.dictionaries()` entry (rpc-api.md §3.4). `source` is the resource layer the pair was
 * found in: `bundled` (built in), `user` (per-user folder), `portable` (portable folder) or
 * `settings` (the folder chosen in Settings). The path fields are optional for older cores.
 */
export interface SpellDictionary {
  /** Dictionary tag = file stem of the `.aff`/`.dic` pair (`uk_UA`). */
  tag?: string;
  lang: string;
  name: string;
  source: string;
  /** `.aff` file. */
  path?: string;
  dicPath?: string;
  /** `<tag>.txt` notice next to the pair, when present (shown in About). */
  readmePath?: string;
}

/** `spell.dictionaryLicense` result: the `<tag>.txt` notice text (empty when there is none). */
export interface SpellDictionaryLicense {
  tag: string;
  text: string;
  path?: string;
}

/** Why a dictionary file is not used (feature 003 US4, rpc-api.md §3.4). */
export type SpellDictionaryRejectReason =
  'partnerMissing' | 'unreadable' | 'unsupportedEncoding' | 'shadowed';

/** A file of a dictionaries folder the core could not use (`spell.dictionaryReport`). */
export interface SpellRejectedDictionary {
  /** The file concerned: the `.aff`, or a lone / unreadable `.dic`. */
  path: string;
  reason: SpellDictionaryRejectReason;
  /**
   * `shadowed`: the layer whose pair of the same tag stays in effect (`bundled` | `settings` |
   * `user`); `unsupportedEncoding`: the encoding the `.aff` `SET` line declares.
   */
  detail?: string;
}

/** A folder of the dictionaries lookup, in order: settings (chosen), user, portable, bundled. */
export interface SpellDictionaryFolder {
  layer: 'settings' | 'user' | 'portable' | 'bundled';
  /** Empty when the layer has no folder (no folder chosen, no portable folder). */
  path: string;
  exists: boolean;
  readable: boolean;
  writable: boolean;
}

/**
 * `spell.dictionaryReport()` result (feature 003 US4): the dictionaries in effect, the files
 * that could not be used with the reason, and the folders of the lookup with their state. The
 * core refreshes the layers and the registry before answering, so dictionaries copied into a
 * folder are picked up when Settings are applied, without a restart.
 */
export interface SpellDictionaryReport {
  dictionaries: SpellDictionary[];
  rejected: SpellRejectedDictionary[];
  folders: SpellDictionaryFolder[];
}

/** script.json, script-manifest.md §2. */
export interface ScriptManifest {
  manifestVersion: 1;
  id: string;
  name: Record<string, string>;
  description?: Record<string, string>;
  kind: 'menu' | 'tree' | 'treeRows';
  entry?: string;
  icon?: string;
  defaultHotkey?: string;
  needsSelection?: boolean;
  undoLabel?: Record<string, string>;
  /** Feature 007 adds `sourceVersion`, the version the original's header states. */
  legacy?: { source: string; fbeVersion?: string; sourceVersion?: string; aliases?: string[] };
}

export interface ScriptListEntry {
  manifest: ScriptManifest;
  folder: string;
  /** Group folder name without its `NN_` prefix; absent for ungrouped scripts. */
  group?: string;
  errors?: string[];
}

export interface FileFilter {
  name: string;
  extensions: string[]; // without the dot
}

/** A file dialog request as the core received it (`test.dialogRequests`, feature 002). */
export interface FileDialogRequestRecord {
  method: 'dialog.openFile' | 'dialog.saveFile' | 'dialog.pickFolder';
  mode: 'open' | 'openMultiple' | 'save' | 'folder';
  title: string;
  filters?: FileFilter[];
  multiple?: boolean;
  /** Index of the type selected when the dialog opens. */
  selectedFilter?: number;
  folder?: string;
  defaultPath?: string;
  encodingChoices?: string[];
  selectedEncoding?: string;
  encodingLabel?: string;
}

/** Feature 029 (data-model.md §4.2): matching-architecture AppImage asset in a GitHub release. */
export interface ReleaseAppImageAsset {
  name: string;
  url: string;
  size?: number;
  arch: string;
}

/** The latest published release (`app.latestRelease`, feature 002; extended in feature 029). */
export interface ReleaseInfo {
  tag: string;
  /** The tag without a leading "v". */
  version: string;
  /** The release's page, `.../releases/tag/<tag>`. */
  url: string;
  /** Feature 029: matching-architecture .AppImage asset, when published on the release. */
  appImageAsset?: ReleaseAppImageAsset;
  /** Feature 029: SHA256SUMS asset URL from the same release JSON, when present. */
  sha256SumsUrl?: string;
}

/** Feature 029 (contracts/rpc-api-029.md §3): explicit user-confirmed AppImage self-update request. */
export interface AppImageUpdateParams {
  assetUrl: string;
  assetName: string;
  sha256SumsUrl: string;
  version: string;
}

/** Feature 029 (contracts/rpc-api-029.md §3): AppImage self-update completion payload. */
export interface AppImageUpdateResult {
  updated: true;
  version: string;
  sha256: string;
  bytesWritten: number;
}

export type MessageButtonSet =
  'ok' | 'okCancel' | 'yesNo' | 'yesNoCancel' | 'abortRetryIgnore' | 'close';

/** One keyboard layout the system offers for switching (feature 004, rpc-api.md §3.11). */
export interface KeyboardLayout {
  /** The shell's stable identifier: Windows KLID `00000419`, macOS input source id, X11 group name. */
  id: string;
  /** What the system shows for it. */
  name: string;
}

/** `system.keyboardLayouts()` result: `supported: false` comes with a `reason` and no layouts. */
export interface KeyboardLayoutList {
  supported: boolean;
  reason?: 'wayland' | 'noDisplay' | 'noShell' | 'unsupported';
  layouts: KeyboardLayout[];
  /** The active layout's id when the platform can tell. */
  current?: string;
}

/**
 * `system.activateKeyboardLayout` result - a result, never an error: `notInstalled` (not in the
 * current list), `refused` (the system declined; the core logged it), `unsupported` (no provider
 * or no switch on this platform); `activated: false` without a reason when the request completed
 * but the system kept its own choice (macOS, best effort).
 */
export interface KeyboardLayoutSwitch {
  activated: boolean;
  reason?: 'notInstalled' | 'refused' | 'unsupported';
}

/** A recorded `system.activateKeyboardLayout` request of the test stand-in (`at` ISO 8601 UTC). */
export interface KeyboardLayoutRequest {
  id: string;
  at: string;
  activated: boolean;
}

export type MessageButtonId =
  'ok' | 'cancel' | 'yes' | 'no' | 'abort' | 'retry' | 'ignore' | 'close';

/** Long operations may answer with a job handle instead of the result (rpc-api.md §1). */
export interface JobStart {
  jobId: string;
}
export type MaybeJob<T> = T | JobStart;

export function isJobStart(value: unknown): value is JobStart {
  return (
    typeof value === 'object' &&
    value !== null &&
    'jobId' in value &&
    typeof (value as { jobId: unknown }).jobId === 'string'
  );
}

/**
 * Feature 011 (contracts/rpc-api.md `export.markdown`): the file written, the pictures it holds and
 * the names of those that could not be read and were left out (the text's own summary - sections,
 * tables, notes, what Markdown cannot carry - comes from the interface's serializer).
 */
export interface MarkdownExportResult {
  path: string;
  pictures: number;
  skipped: string[];
}

/** Feature 011: a stylesheet as `styles.check` takes it (the model's `Stylesheet` as text). */
export interface StylesheetText {
  type: string;
  text: string;
}

export interface JobProgress {
  jobId: string;
  phase: string;
  done: number;
  total: number;
  /** Feature 025 (contracts/rpc-api.md §2.2): scanned vs total pages on `ocrChoiceNeeded`. */
  ocrPages?: number;
  totalPages?: number;
  /** Feature 025 (contracts/rpc-api.md §4.4): per-area completion payload from `ocrProject.recognizeScope`. */
  completed?: {
    pageId: string;
    areaId: string;
    recognition: OcrAreaRecognition;
  };
  /** Feature 027 (contracts/rpc-api.md §4.4): live font-training metrics from `ocrProject.trainFont`. */
  percent?: number;
  elapsedMs?: number;
  etaMs?: number;
  trainCer?: number;
  evalCer?: number;
  bestEvalCer?: number;
  hasBest?: boolean;
}

export interface WordsEntry {
  word: string;
  count: number;
}

/** What became of a requested backup of the replaced file (feature 009, data-model §1). */
export interface BackupOutcome {
  /** True when `<path>.bak` now holds the file this save replaced. */
  kept: boolean;
  /** Set only when a backup was wanted, a file was replaced, and none could be made. */
  reason?: string;
}

export interface SaveResult {
  path: string;
  encoding: string;
  converted: BinaryMeta[];
  validation: ValidationReport;
  needsConfirmation?: false;
  /** Present when the save asked for `backup` (feature 009). */
  backup?: BackupOutcome;
  /** Set after a ZIP save: the window's book now comes from that archive (feature 009). */
  source?: DocumentSource;
}

/** A book of a ZIP archive, as the book chooser lists it (feature 009, data-model §3). */
export interface ArchiveBook {
  /** The full name inside the archive: what `doc.open` takes back as `entry`. */
  entry: string;
  name: string;
  /** "/"-separated, "" at the top level. */
  folder: string;
  size: number;
  /** Feature 016: the PDF import offers an archive's PDFs in the same chooser; feature 017 its TXT files. */
  kind: 'fb2' | 'fbd' | 'pdf' | 'txt';
}

/** `doc.open`'s answer for a ZIP archive of several books (feature 009). */
export interface ArchiveChoice {
  archive: string;
  /** In the archive's order, at most 100,000. */
  books: ArchiveBook[];
  otherFiles: number;
  booksTotal: number;
}

/** `files.inspect` (feature 009, rpc-api §1). */
export interface FileInspection {
  exists: boolean;
  kind: 'missing' | 'file' | 'folder' | 'zip' | 'otherArchive';
  /** For a ZIP: its files other than one named `entryName`. */
  otherEntries?: number;
  /** For a ZIP: how many FB2 books and descriptors it holds. */
  books?: number;
  /** For a ZIP holding exactly one book: that book's entry. */
  onlyBook?: string;
  /** Feature 022: true when the ZIP is an FBD ZIP package (zero .fb2, >=1 .fbd + >=1 payload). */
  isFbdPackage?: boolean;
}

export interface SaveNeedsConfirmation {
  needsConfirmation: true;
  validation: ValidationReport;
}

/**
 * `doc.readDescription` result (feature 004 US4, rpc-api.md §3.2): the description of another
 * FictionBook file, read as Open reads it, for the import into the open document.
 * `description` is as read (node ids from the open document's allocator); `documentDetails`
 * the file's document-info after the fill-in of 002 FR-005 (the UI takes the four document
 * details from it); `binaries` the metadata of the binaries an importable entry refers to,
 * held by the hidden session `importId` - a `docId` for the core's preview (`binaryPreviewUrl`)
 * (the dialog's cover picture), `binary.copy` and `doc.close`, which the UI calls whatever the
 * outcome. The reader's `warnings` are not shown.
 */
export interface ReadDescriptionResult {
  importId: string;
  description: Description;
  documentDetails: DocumentInfo;
  binaries: BinaryMeta[];
  warnings: ValidationIssue[];
}

/**
 * `doc.exportDescription` result (feature 004 US5, rpc-api.md §3.2): the FBD file written -
 * the live description, the binaries it refers to (converted to JPEG/PNG in the copy and
 * reported in `converted` as Save reports them) and one empty section, always UTF-8 - with
 * the validation report of that exported content. The open document's session is untouched.
 */
export interface ExportDescriptionResult {
  path: string;
  validation: ValidationReport;
  converted: BinaryMeta[];
  needsConfirmation?: false;
}

/* ------------------------------------------------------------------------ */
/* feature 005 — doc.fragment*, schema.text, scripts.write                  */
/* (specs/005-ai-assistant/contracts/rpc-api.md §3.2, §3.8, §3.13)          */
/* ------------------------------------------------------------------------ */

/**
 * A block or structural node of a fragment (feature 005, rpc-api.md §3.2): the body-tree
 * node shapes of the document model, as the UI holds them in its working copy.
 */
export type FragmentBlockNode =
  | BodyNode
  | SectionNode
  | TitleNode
  | EpigraphNode
  | AnnotationNode
  | BlockNode
  | StanzaNode
  | TextAuthorNode
  | VerseNode
  | DateNode
  | RowNode
  | CellNode;

/**
 * A node `doc.fragmentToXml` takes: block / structural nodes, or the inline nodes of one text
 * container's content (never a mix in one list). `attrs.nodeId` is never written.
 */
export type FragmentNode = FragmentBlockNode | InlineNode;

/**
 * `N` with `attrs.nodeId` optional at every level: the shape of the nodes `doc.fragmentFromXml`
 * returns, which carry **no** `nodeId` on any node — the UI assigns `sc_<N>` ids from its own
 * allocator before they enter the working copy (research C12). Text nodes are unchanged.
 */
export type UnidentifiedNode<N> = N extends TextNode
  ? N
  : N extends { attrs: infer A extends object; content: Array<infer C> }
    ? Omit<N, 'attrs' | 'content'> & {
        attrs: Omit<A, 'nodeId'> & { nodeId?: string };
        content: UnidentifiedNode<C>[];
      }
    : N extends { attrs: infer A extends object }
      ? Omit<N, 'attrs'> & { attrs: Omit<A, 'nodeId'> & { nodeId?: string } }
      : N;

/** A node of a parsed fragment: block / structural (`inline: false`) or inline (`true`). */
export type FragmentResultNode = UnidentifiedNode<FragmentNode>;

/** `data` of 1201 `ai.fragmentNotAllowed`: the first pair the schema does not admit. */
export interface AiFragmentNotAllowedData {
  /** The local name; `{ns}name` for a foreign element; `#text` for text in an element-only container. */
  element: string;
  /** The local name of its parent (`parent.element` for the fragment's top level). */
  parent: string;
}

/** `schema.text` result (feature 005, rpc-api.md §3.13): the schema files as shipped. */
export interface SchemaTextResult {
  /** `FictionBook.xsd`, `FictionBookGenres.xsd`, `FictionBookLang.xsd`, `FictionBookLinks.xsd`, `FictionNotes.xsd`, in this order, byte-exact. */
  files: { name: string; text: string }[];
  /** The text of `schema/LICENSE.md` (BSD 2-clause, Dmitry Gribov). */
  notice: string;
}

/** One file of a script package `scripts.write` writes (feature 005, rpc-api.md §3.8). */
export interface ScriptPackageFile {
  /** Relative to the package folder, `/` separators, every segment under the segment rule. */
  path: string;
  /** UTF-8 text, written byte for byte (no BOM added); at most 1 MiB. */
  content: string;
}

/** `scripts.write` result: the package folder (absolute, UTF-8) and the loader's warnings. */
export interface ScriptWriteResult {
  id: string;
  path: string;
  reloaded: true;
  warnings: string[];
  /**
   * Feature 007: the backup of the version the write replaced - the script in effect elsewhere
   * (a replacing copy from the assistant's folder) or the package of an overwrite.
   */
  backupId?: string;
}

/** One backup of `scripts.backups.list` (feature 007, data-model §9): newest first. */
export interface ScriptBackupInfo {
  /** The backup's folder name, `yyyymmddThhmmssZ` (with `-N` for a second one that second). */
  backupId: string;
  /** Where the backed-up version came from. */
  origin: 'bundled' | 'settings' | 'user' | 'portable' | 'assistant';
  /** ISO 8601, UTC. */
  createdAt: string;
}

/** `data` of 1203 `ai.scriptExists`: the package with the id, or the target folder. */
export interface AiScriptExistsData {
  id: string;
  path: string;
}

/* ------------------------------------------------------------------------ */
/* Feature 005 - AI assistant (specs/005-ai-assistant/contracts/rpc-api.md) */
/* ------------------------------------------------------------------------ */

/**
 * Settings group `ai` (rpc-api.md §3.7, resource-formats.md §B). The custom key is stored in
 * clear with the settings and shown masked by the page; for a request it never travels from
 * the UI to the core.
 */
export interface AiSettings {
  /**
   * `disabled` (the default, FR-001: the assistant works only after the user has chosen a
   * service); `free`: a bundled or user list entry; `custom`: the triple.
   */
  mode: 'free' | 'custom' | 'disabled';
  /** The chosen free entry's id (default `ovhcloud`); not validated against the list. */
  freeServiceId: string;
  /** Feature 010 (US11, D41): the chosen thinking effort; null = Model's default. */
  effort?: AiEffort | null;
  custom: {
    /** `""` or an absolute http(s) URL with a host, no query/fragment/user info, <= 2048. */
    address: string;
    /** <= 4096 characters, no control characters; stored as given. */
    key: string;
    /** <= 256 characters, no control characters; empty until picked or typed. */
    model: string;
  };
  /**
   * Written by the UI at OK together with the triple from a verified `ai.test`; the core keeps
   * it only while `fingerprint` is the SHA-256 of `address\0key\0model` of the stored triple,
   * else stores the default `{fingerprint: '', model: '', at: ''}` (never an error).
   */
  customVerified: AiVerifiedRecord;
  /** First-use agreements, one per agreement key (an entry id or `custom:<address>`). */
  agreements: AiAgreement[];
}

export interface AiVerifiedRecord {
  /** `""` or 64 lower-case hex digits. */
  fingerprint: string;
  /** The model that answered (<= 256 characters). */
  model: string;
  /** `""` or ISO 8601 UTC - the time of the test. */
  at: string;
}

export interface AiAgreement {
  /** The agreement key: a free entry's `id` or `custom:<address as stored>`. */
  service: string;
  /** The service's host (`host` or `host:port`) when the user agreed. */
  host: string;
  /** ISO 8601 UTC. */
  at: string;
}

/** `data` of 1200 `ai.noService`. */
export interface AiNoServiceData {
  reason: 'disabled' | 'unknownService' | 'emptyAddress' | 'noModel' | 'noAgreement';
  /** The unknown free entry's id (`unknownService`). */
  id?: string;
  /** The agreement key without an agreement (`noAgreement`). */
  service?: string;
}

/** One entry of the effective service list (rpc-api.md §3.12; resource-formats.md §A). */
export interface AiServiceEntry {
  id: string;
  name: string;
  /** The base address as written in the file (trailing `/` removed by the core on use). */
  address: string;
  model: string;
  keyRequired: boolean;
  /** The entry carries a key (user layer); the key itself is never returned. */
  hasKey: boolean;
  tools: boolean;
  termsUrl?: string;
  /** Missing languages filled from `en`. */
  limits: { en: string; ru: string; uk: string };
  contextLength?: number;
  /** Feature 010 (US11, D39): the thinking efforts of the entry's model, if it has any. */
  efforts?: string[];
  /** The file the entry in effect comes from. */
  source: 'bundled' | 'user' | 'portable';
  /** A user entry that replaced a bundled one. */
  replaced: boolean;
  /** Derived from the address: localhost, 127.0.0.0/8 or ::1; scheme http. */
  local: boolean;
  plainHttp: boolean;
}

/** A problem of a list file or of one of its entries (never a value of the entry). */
export interface AiServiceIssue {
  file: string;
  /** The entry's position in that file's `services`; absent for a file-level issue. */
  index?: number;
  reason:
    | 'unreadable'
    | 'invalidJson'
    | 'badVersion'
    | 'notObject'
    | 'missingField'
    | 'badAddress'
    | 'badId'
    | 'duplicateId'
    | 'badField';
  /** For `missingField` / `badField`. */
  field?: string;
}

export interface AiServicesResult {
  /** Bundled order, user-only entries after. */
  services: AiServiceEntry[];
  /** Bundled ids removed by a user entry's `hidden: true`. */
  hidden: string[];
  files: {
    bundled: string;
    /** `<Data>/ai-services.json`, whether or not it exists. */
    user: string;
    userExists: boolean;
    /** The read-only portable file when it is the user layer in effect. */
    portable?: string;
  };
  issues: AiServiceIssue[];
  /** Feature 010 (US11, D39): the known models - name patterns with their efforts, user's first. */
  models?: AiKnownModel[];
}

/** Feature 010 (US11, resource-formats §1): a known model name pattern and its efforts. */
export interface AiKnownModel {
  /** `*` wildcard, case-insensitive. */
  match: string;
  efforts: string[];
  /** The request member that carries the choice: `reasoning_effort` or a nested `reasoning.effort`. */
  param: string;
}

/** Feature 010 (US11, resource-formats §2): the chosen thinking effort, for one target and model. */
export interface AiEffort {
  /** `free:<id>` or `custom`. */
  target: string;
  model: string;
  value: string;
  /** The member that carries it, kept so that a restart sends it without the model list. */
  param?: string;
}

/**
 * The service a call addresses (rpc-api.md "Definitions"): a free entry by id, the stored
 * custom triple, or - for `ai.test` / `ai.models` only - the settings page's unsaved draft with
 * all three members. For a request the key never travels from the UI to the core.
 */
export type AiTarget =
  | { kind: 'free'; id: string }
  | { kind: 'custom' }
  | { kind: 'custom'; address: string; key: string; model: string };

export interface AiRateLimit {
  limit?: number;
  remaining?: number;
  resetSeconds?: number;
}

export type AiFailureKind = 'offline' | 'timeout' | 'tls' | 'http' | 'format' | 'cancelled';

/**
 * The result of one exchange with a service - a service failure is a result, never an
 * RpcError: `ok` for a 2xx whose body parsed as JSON; `http` for any other status (`body` when
 * it parses, else the first 64 KiB as `text`, never `message`); `offline`, `timeout`, `tls`,
 * `format` and `cancelled` with the transport's own `message`. A 3xx is an `http` outcome -
 * redirects are never followed. `retryAfterSeconds` and `rateLimit` come from the headers on
 * `ok` and `http` outcomes alike.
 */
export type AiOutcome =
  | {
      ok: true;
      status: number;
      body: unknown;
      retryAfterSeconds?: number;
      rateLimit?: AiRateLimit;
      elapsedMs: number;
    }
  | {
      ok: false;
      kind: AiFailureKind;
      status?: number;
      message?: string;
      body?: unknown;
      text?: string;
      retryAfterSeconds?: number;
      rateLimit?: AiRateLimit;
      elapsedMs: number;
    };

/** The OpenAI chat-completions request the UI built; `model` and `stream` are set by the core. */
export type ChatRequest = { messages: unknown[]; [member: string]: unknown };

/** `ai.models`: the service's list normalised (`id` from `id` or `name`, strings as ids). */
/**
 * Feature 016 (contracts/rpc-api.md): what `pdfImport.inspect` and `pdfImport.password` answer - the PDF
 * open, or the password it needs (the owner's when it forbids copying its text).
 */
export interface PdfImportOpen {
  opened?: boolean;
  pages?: number;
  needsPassword?: boolean;
  wrongPassword?: boolean;
  ownerPassword?: boolean;
}

/** Feature 016: a PDF or an FBD in a ZIP archive offered to the import. */
export interface PdfImportEntry {
  entry: string;
  size: number;
}

/** Feature 016: `pdfImport.begin` - the import's token, or a ZIP archive's PDFs and FBDs to choose from. */
export interface PdfImportBegun {
  token?: string;
  archive?: { pdfs: PdfImportEntry[]; fbds: PdfImportEntry[] };
}

/** Feature 012: an EPUB opened for the import (`epub.open`, contracts/rpc-api.md §1). */
export interface EpubSource {
  token: string;
  /** The package's version attribute: '2.0', '3.0', '3.1', ... ('' when absent). */
  version: string;
  packagePath: string;
  protection: 'none' | 'fontObfuscation' | 'drm';
  mimetypeFirst: boolean;
  entries: { name: string; size: number; packed: number; method: number }[];
  /** Names leading outside the container: never read, listed by the import. */
  outside: string[];
}

/** Feature 010 (US8): a Markdown file read as text (`import.readMarkdown`). */
export interface MarkdownText {
  text: string;
  encoding: string;
  encodingSource: 'bom' | 'utf8' | 'judged' | 'chosen';
  size: number;
}

export type AiModelsResult =
  | {
      ok: true;
      status: number;
      /** `efforts`: the model's thinking-effort values where the service's list gives them (feature 010). */
      models: {
        id: string;
        contextLength?: number;
        tools?: boolean;
        /** Feature 010 (US11): the model's efforts and the member that carries one. */
        efforts?: string[];
        effortParam?: string;
      }[];
      retryAfterSeconds?: number;
      rateLimit?: AiRateLimit;
      elapsedMs: number;
    }
  | Extract<AiOutcome, { ok: false }>;

/**
 * `ai.test`: `verified` iff `ok` and `body.choices` is a non-empty array; `model` the name
 * that answered (else the requested one); `fingerprint` - SHA-256 of `address\0key\0model` of
 * the triple used - for a verified custom target only (the core writes no setting).
 */
export type AiTestResult = AiOutcome & { verified: boolean; model?: string; fingerprint?: string };

/** `test.aiRequests` (rpc-api.md §5): one `ai.complete` / `ai.models` / `ai.test` call. */
export interface AiRequestRecord {
  /** ISO 8601 UTC. */
  at: string;
  method: 'ai.complete' | 'ai.models' | 'ai.test';
  targetKind: 'free' | 'custom';
  /** The free entry's id. */
  serviceId?: string;
  /** `host` or `host:port`; absent when unresolved. */
  host?: string;
  outcome: 'ok' | 'offline' | 'timeout' | 'tls' | 'http' | 'format' | 'cancelled' | 'refused';
  /** The HTTP status. */
  status?: number;
  /** The 1200 reason for `refused`. */
  reason?: string;
  elapsedMs?: number;
}

/* ------------------------------------------------------------------------ */
/* Methods (rpc-api.md §3 and §5)                                            */
/* ------------------------------------------------------------------------ */

type Empty = Record<string, never>;

/** A user template that could not be used; the bundled one was used instead (feature 002). */
export interface TemplateIssue {
  path: string;
  reason: 'unreadable' | 'empty' | 'notWellFormed' | 'notFictionBook';
  /** The core's reader message (English). */
  detail?: string;
}

/** The template a new document uses (resource-formats §2a). */
export interface TemplateInfo {
  path: string;
  layer: 'settings' | 'user' | 'portable' | 'bundled';
  issue?: TemplateIssue;
}

/**
 * Sent with a document the core loaded (feature 002): the document details it filled in, as
 * the original did, and for a new document a user template it could not use. Not part of the
 * document model (`loadedDocument()` removes them).
 */
export interface LoadReport {
  filledIn?: string[];
  templateIssue?: TemplateIssue;
}

/** A shipped family (resources/fonts/fonts.json), without paths. */
export interface PdfShippedFont {
  id: string;
  kind: 'serif' | 'sans-serif' | 'monospace';
  scripts: string[];
  textFont: boolean;
  styles: string[];
}

/** A font the user added (data-model AddedFont), without paths. */
export interface PdfAddedFont {
  id: string;
  face: number;
  family: string;
  style: string;
  kind: 'serif' | 'sans-serif' | 'monospace';
  fsType: number;
  wholeFont: boolean;
  source: 'file' | 'installed';
  name: string;
}

/**
 * What adding a font gives: the font, or a refusal (unreadable, restricted, bitmapOnly, tooLarge,
 * duplicate - with the font already there), and a collection's faces to choose from.
 */
export interface PdfFontAnswer {
  font?: PdfAddedFont;
  refused?: 'unreadable' | 'restricted' | 'bitmapOnly' | 'tooLarge' | 'duplicate';
  faces?: string[];
  path?: string;
}

export interface RpcMethods {
  // §3.1 app
  'app.info': { params: void; result: AppInfo };
  'app.quit': { params: { force?: boolean } | void; result: Empty };
  'app.openLogFolder': { params: void; result: Empty };
  'app.openFolder': { params: { path: string }; result: Empty };
  /** The system sound of a search that continued from the other end (feature 002). */
  'app.beep': { params: { kind: 'searchWrap' }; result: Empty };
  /** Help > About easter-egg audio playback through the OS built-in player (silent if unavailable). */
  'app.startAboutAudio': { params: void; result: { started: boolean } };
  'app.stopAboutAudio': { params: void; result: Empty };
  /** Help > Check for new version: the latest published release (feature 002, 1060 on failure). */
  'app.latestRelease': { params: void; result: ReleaseInfo };
  /** Feature 029 (contracts/rpc-api-029.md §3): explicit user-confirmed Linux AppImage self-update job. */
  'app.updateAppImage': { params: AppImageUpdateParams; result: MaybeJob<AppImageUpdateResult> };
  'app.setUiLanguage': {
    params: { lang: UiLanguageSetting };
    result: { restartRequired: boolean };
  };
  /**
   * "Restart now?" (feature 003 US3): the shell starts the editor again with its own options,
   * `reopen` as the document to open and the current window placement, then quits normally.
   * Called after the unsaved-changes prompt; no `reopen` for a never-saved document. Errors:
   * 1070 (no shell: the UI reloads its page, `?open=<reopen>` added), 1071 {reason}.
   */
  'app.restart': { params: { reopen?: string } | void; result: Empty };

  // §3.2 doc
  'doc.new': { params: void; result: Document & LoadReport };
  /**
   * With `entry`, the book of that name inside the ZIP archive at `path` (feature 009). A ZIP
   * with several books and no `entry` answers `needsChoice`; the UI shows the book chooser.
   */
  'doc.open': {
    params: {
      path: string;
      entry?: string;
      encoding?: string;
      cleanInvalidChars?: boolean;
      /** Attempt in-memory XML recovery on malformed FictionBook files without modifying disk. */
      recover?: boolean;
      /** Feature 019: when true, skip Recent files and remembered positions. */
      ephemeral?: boolean;
    };
    result: MaybeJob<
      | { document: Document & LoadReport; warnings: ValidationIssue[] }
      | { needsChoice: ArchiveChoice }
      | { packageDetected: true; path: string }
      | { ocrProjectDetected: true; path: string }
    >;
  };
  'doc.encodingPreview': {
    params: {
      path: string;
      entry?: string;
      encoding: string;
      cleanInvalidChars?: boolean;
    };
    result: {
      blocks: string[];
      initialBlock: number;
      undecodableCount: number;
      invalidCharCount: number;
    };
  };
  'doc.openSource': {
    params: { path: string; entry?: string };
    result:
      | {
          docId: string;
          text: string;
          encoding: string;
          error?: DocParseErrorData;
          source?: DocumentSource;
        }
      | { needsChoice: ArchiveChoice };
  };
  'doc.close': { params: { docId: string }; result: Empty };
  /**
   * The Source text of `document`. With `positions: true` the core records the position map
   * of the text (feature 004 US7) and names it by `serial` for `doc.mapPositions`; a core
   * without the map answers no `serial`. The received document becomes the session's snapshot.
   */
  'doc.toXml': {
    params: { docId: string; document: Document; elideBinaries?: boolean; positions?: boolean };
    result: { text: string; serial?: number };
  };
  /**
   * Parses Source text back into the model (1001 when malformed). With `positions: true` the
   * core records the position map of the parsed text against the new node ids (feature 004
   * US7) and names it by `serial`; a success without the flag drops the map.
   */
  'doc.fromXml': {
    params: { docId: string; text: string; positions?: boolean };
    result: { document: Document & LoadReport; serial?: number };
  };
  /**
   * Body <-> Source positions through the position map `serial` names (feature 004 US7,
   * rpc-api.md §3.2): `toSource` turns model points into UTF-16 offsets of the text (an
   * entity counts as its one character, mark tags nothing; `null` for an unknown node),
   * `toModel` turns offsets into model points (a start tag -> the element's start, an end tag
   * -> its end, whitespace -> the next element; `null` outside every mapped node - the UI
   * goes to the document's start). Errors: 1000, 1005 {docId, serial} when `serial` is not the
   * current map, invalidParams {field} for a malformed point, an offset outside the text or
   * neither list.
   */
  'doc.mapPositions': {
    params: { docId: string; serial: number; toSource?: ModelPoint[]; toModel?: number[] };
    result: { toSource: (number | null)[]; toModel: (ModelPoint | null)[]; durationMs: number };
  };
  /**
   * A `YYYY-MM-DD` value as the system's regional long date without the weekday (feature 003,
   * the Today button); `invalidParams` unless a calendar date.
   */
  'doc.formatDate': { params: { value: string }; result: { text: string } };
  'doc.save': {
    params: {
      docId: string;
      document: Document;
      path?: string;
      encoding?: string;
      force?: boolean;
      /** Keep a replaced file as `<path>.bak` (feature 009; absent = false). */
      backup?: boolean;
      /** Write a new ZIP archive holding only the book under `entryName` (feature 009, DP-6). */
      archive?: { entryName: string };
      /** Feature 019: when true, skip Recent files, positions, and session path updates. */
      ephemeral?: boolean;
    };
    result: MaybeJob<SaveResult | SaveNeedsConfirmation>;
  };
  'doc.validate': {
    params: { docId: string; document?: Document; text?: string };
    result: MaybeJob<ValidationReport>;
  };
  'doc.recent': { params: void; result: RecentFile[] };
  /** Unchanged by feature 004: empties `recent.json` only, never the positions record (D4). */
  'doc.clearRecent': { params: void; result: Empty };
  'doc.watch': { params: { docId: string; enabled: boolean }; result: Empty };
  /**
   * The remembered Body position of the session's file (feature 004 US8, rpc-api.md §3.2).
   * Set: `position` must match the structural-path grammar with an offset >= 0
   * (`invalidParams` {field} otherwise); kept in the session and, when the session has a file
   * and `other.restorePosition` is on, recorded in `positions.json` under the session's path
   * (100 files, the platform's path comparison) - the core gates, so a UI without the settings
   * yet cannot record either. Get: the session's position (set here or loaded at `doc.open`),
   * `{}` when nothing is remembered or the setting is off. The core validates the shape only;
   * resolving the path against the document (FR-101's fallback) is the UI's.
   */
  'doc.position': {
    params: { docId: string; position?: RememberedPosition };
    result: { position?: RememberedPosition };
  };
  /**
   * @deprecated Since feature 004: an alias of `doc.position` in the 1.x caret shape, kept so
   * that apiMinor 3 stays additive; the UI never calls it. A `body` caret whose node id the
   * session's snapshot knows is recorded as its structural path; any other caret stays in the
   * session. Removed with the next major (`apiVersion` 2).
   */
  'doc.caret': { params: { docId: string; caret?: Caret }; result: { caret?: Caret } };
  /**
   * The description of another FictionBook file for the import into `docId` (feature 004
   * US4; a job above Open's threshold with Open's phases). Errors are Open's: 1004, 1001 (no
   * Source-only fallback), 1002 (a missing file prunes no recent entry), 1000, invalidParams.
   */
  'doc.readDescription': {
    params: { docId: string; path: string; entry?: string };
    result: MaybeJob<ReadDescriptionResult | { needsChoice: ArchiveChoice }>;
  };
  /**
   * Writes the description of `docId` - `document` is the live model, so unsaved edits count
   * - as a stand-alone FBD file at `path` (feature 004 US5): UTF-8 always, one empty section as
   * the body, the referenced binaries alone. `needsConfirmation` asks Save's question, answered
   * by a repeat with `force: true`; a job above Save's threshold with Save's phases. Errors:
   * 1006 (the open document's own file, by file identity), 1000, 1002, invalidParams.
   */
  'doc.exportDescription': {
    params: { docId: string; document: Document; path: string; force?: boolean };
    result: MaybeJob<ExportDescriptionResult | SaveNeedsConfirmation>;
  };
  /** Cancels a running long operation; it then reports `job.failed` 1090 (rpc-api.md §1). */
  'job.cancel': { params: { jobId: string }; result: Empty };
  /**
   * Feature 011 (US5, US6): writes a Markdown export as a job; never changes the document, its
   * file, the settings or Recent files. Pictures are named by binary id and read by the core.
   */
  'export.markdown': {
    params: {
      docId: string;
      path: string;
      form: 'md' | 'zip';
      text: string;
      pictures: { binaryId: string; name: string }[];
      includePictures: boolean;
    };
    result: MaybeJob<MarkdownExportResult>;
  };
  /** Feature 011 (US8): the style issues of the document's stylesheets, or of the given ones. */
  'styles.check': {
    params: { docId: string; stylesheets?: StylesheetText[] };
    result: { issues: ValidationIssue[] };
  };

  // §3.3 binary
  'binary.list': { params: { docId: string }; result: BinaryMeta[] };
  /** Feature 010 (US8): a Markdown file as text, or a request for its encoding. Never writes it. */
  'import.readMarkdown': {
    params: { path: string; encoding?: string };
    result: MarkdownText | { needsEncoding: { candidates: string[] } };
  };
  /** Feature 017 (contracts/rpc-api.md, D11): UTF-8 and the 28 single-byte encodings, and the lists of Russian,
   * Ukrainian and English books - the one source of the export dialog and the settings. */
  'txt.encodings': { params: Record<string, never>; result: TxtEncodings };
  /** Feature 017 (D33, DP-11): the FBD in a file's folder with its name (exact, else the only one apart from case). */
  'files.fbdBeside': { params: { path: string }; result: { path?: string } };
  /** Feature 017 (D23 to D26, D31, DP-9, DP-10): the TXT import's session, as pdfImport's; 1115 {reason}, 1116. */
  'txtImport.begin': {
    params: { path: string; entry?: string };
    result:
      | { token: string }
      | {
          archive: {
            txts: { entry: string; size: number }[];
            fbds: { entry: string; size: number }[];
          };
        };
  };
  'txtImport.read': {
    params: { token: string; encoding?: string };
    result:
      | { text: string; encoding: string; source: 'bom' | 'utf8' | 'judged' | 'chosen' }
      | { needsEncoding: { candidates: string[] } };
  };
  'txtImport.extractFbd': { params: { token: string; entry: string }; result: { path: string } };
  'txtImport.end': { params: { token: string }; result: Empty };
  /** Feature 017 (D10 to D13, DP-4): the laid-out text written in an encoding, with CR LF; a job. */
  'txt.export': {
    params: {
      docId: string;
      path: string;
      text: string;
      encoding: string;
      bom: boolean;
      zip?: boolean;
      /** With `zip`: the book's description for the archive's FBD, as doc.exportDescription takes it. */
      document?: Document;
    };
    result: MaybeJob<TxtExportResult>;
  };
  /** Feature 010 (US8): the effective template's FB2 text, for the import's description. */
  'template.xml': { params: void; result: { xml: string } };
  /** Feature 012 (contracts/rpc-api.md §1): opens an EPUB for the import; entries over `/epub/{token}/{entry}`. */
  /** Feature 016 (contracts/rpc-api.md): the PDF import's session; 1113 {reason}, 1114 unknown token. */
  'pdfImport.begin': { params: { path: string; entry?: string }; result: PdfImportBegun };
  'pdfImport.inspect': {
    params: { token: string; ocr?: PdfImportOcrParams; stopBeforeOcr?: boolean };
    result: PdfImportOpen;
  };
  'pdfImport.password': { params: { token: string; password: string }; result: PdfImportOpen };
  /** A job: progress per page/OCR stage; its result `{ pages, kinds, garbledShare, ocr?, handedOffToManualOcr? }`. */
  'pdfImport.read': {
    params: {
      token: string;
      /** Feature 025 (contracts/rpc-api.md §2.2): pause before Pass 2 when full-page OCR is needed. */
      stopBeforeOcr?: boolean;
    };
    /** The pages of each kind (DP-8), plain-word share (DP-9), optional OCR summary (020), and manual hand-off (025). */
    result: MaybeJob<{
      pages: number;
      kinds: Record<string, number>;
      garbledShare: number;
      /** Drawings past the 2,000 a book takes (DP-3), left out. */
      drawingsLeftOut?: number;
      /** Feature 020: present when OCR was invoked during the read. */
      ocr?: PdfImportOcrSummary;
      /** Feature 025: true when the user chose Manual OCR hand-off during `ocrChoiceNeeded`. */
      handedOffToManualOcr?: boolean;
    }>;
  };
  /** Feature 025 (contracts/rpc-api.md §2.2): answers an `ocrChoiceNeeded` pre-OCR pause. */
  'pdfImport.decideOcr': {
    params: { token: string; choice: 'auto' | 'manual' | 'cancel' };
    result: { ok?: boolean };
  };
  'pdfImport.addPictures': {
    params: {
      token: string;
      docId: string;
      pictures: { id: string; page: number; suggestedId?: string }[];
    };
    /** A job (D32): the reader gives the pictures one by one. */
    result: MaybeJob<{ added: { id: string; binary: BinaryMeta }[]; failed: string[] }>;
  };
  'pdfImport.end': { params: { token: string }; result: Record<string, never> };
  /** Feature 016 (D22, D23): an FBD of the archive, and the editor's record, as files 004's reader takes. */
  'pdfImport.extractFbd': { params: { token: string; entry: string }; result: { path: string } };
  'pdfImport.recordFbd': { params: { token: string }; result: { path: string } };
  'epub.open': { params: { path: string }; result: EpubSource };
  'epub.close': { params: { token: string }; result: Record<string, never> };
  /**
   * Feature 012 (§1, D23): a picture of the opened EPUB put into the document's binaries inside the
   * core - JPEG and PNG as they are, GIF/WebP/BMP/TIFF converted (PNG when transparent or of 256
   * colours or fewer, else JPEG). 1110 `epub.pictureTooLarge` past 100 megapixels; 1013
   * `binaryNotImage` for what the core does not decode (AVIF, JPEG XL, SVG).
   */
  'epub.picture': {
    params: { token: string; entry: string; docId: string; suggestedId: string };
    result: { binary: BinaryMeta; from: string; converted: boolean };
  };
  /** Feature 012 (§3): an EPUB being written; files over `PUT /epub-write/{token}/{name}`. */
  'epub.write.begin': { params: { path: string; docId?: string }; result: { token: string } };
  /** Feature 012 (§3): copies a book binary into the EPUB inside the core, byte for byte. */
  'epub.write.binary': {
    params: { token: string; stem: string; docId: string; binaryId: string };
    /** The name is the stem with `.jpg` or `.png`; `converted` when the picture was not JPEG or PNG. */
    result: {
      name: string;
      mediaType: 'image/jpeg' | 'image/png';
      converted: boolean;
      width?: number;
      height?: number;
    };
  };
  'epub.write.commit': { params: { token: string }; result: { bytes: number } };
  'epub.write.abort': { params: { token: string }; result: Record<string, never> };
  /** Feature 018 (contracts/rpc-api.md §2): MOBI / KF8 export session. */
  'mobi.write.begin': {
    params: { docId: string; path: string; format: MobiFormat; zip: boolean };
    result: { token: string };
  };
  'mobi.write.picture': {
    params: { token: string; docId: string; binaryId: string; isCover?: boolean };
    result: {
      recindex: number;
      mediaType: 'image/jpeg' | 'image/png';
      width: number;
      height: number;
      converted: boolean;
      downscaled: boolean;
    };
  };
  'mobi.write.commit': {
    params: {
      token: string;
      metadata: {
        title: string;
        updatedTitle?: string;
        authors: string[];
        contributors: string[];
        publisher?: string;
        description?: string;
        isbn?: string;
        subjects: string[];
        date?: string;
        language: string;
        identifier: string;
        openAtAnchorId?: string;
      };
      nav: { label: string; anchorId: string; depth: number }[];
      guide: {
        type: 'cover' | 'title-page' | 'toc' | 'text' | 'colophon';
        title: string;
        anchorId: string;
      }[];
      kf8Fragments?: { id: string; skeletonIndex: number; startByte: number; endByte: number }[];
      document?: Document;
    };
    result: {
      path: string;
      bytes: number;
      format: MobiFormat;
      zip: boolean;
      mfbeSkipped: boolean;
    };
  };
  'mobi.write.abort': { params: { token: string }; result: Record<string, never> };
  /** Feature 023/024 (contracts/rpc-api.md §2–§3): Document (DOCX/ODT/DOC/RTF) export & import sessions. */
  'docx.write.begin': {
    params: { docId: string; path: string; zip: boolean; format?: DocumentExportFormat };
    result: { token: string };
  };
  'docx.write.picture': {
    params: { token: string; binaryId: string; mediaName: string };
    result:
      | { missing: true }
      | { unreadable: true }
      | {
          mediaName: string;
          contentType: 'image/jpeg' | 'image/png';
          width: number;
          height: number;
          bytes: number;
          sha256: string;
          converted: boolean;
        };
  };
  'docx.write.commit': {
    params: { token: string; document?: Document };
    result: MaybeJob<{ path: string; bytes: number; zip: boolean }>;
  };
  'docx.write.abort': { params: { token: string }; result: { ok: true } };
  'docxImport.begin': {
    params: { path: string; entry?: string };
    result:
      | { archive: true; entries: string[]; fbdEntries: string[] }
      | {
          token: string;
          format?: DocumentInputFormat;
          entries: string[];
          strayMacros: string[];
          outside: string[];
          fromArchive: boolean;
          archiveEntry?: string;
          fbdEntries: string[];
          siblingFbdPath?: string;
        };
  };
  'docxImport.picture': {
    params: {
      token: string;
      docId: string;
      entry: string;
      binaryId: string;
      jpegQuality?: number;
    };
    result:
      | {
          ok: true;
          binary: BinaryMeta;
          contentType: 'image/jpeg' | 'image/png';
          bytes: number;
          converted: boolean;
        }
      | { ok: false; reason: 'unsupported' | 'tooLarge' | 'unreadable' };
  };
  'docxImport.extractFbd': {
    params: { token: string; fbdEntry: string };
    result: { path: string };
  };
  'docxImport.end': { params: { token: string }; result: { ok: true } };
  'mobiImport.begin': {
    params: { path: string; entry?: string };
    result:
      | { token: string }
      | {
          archive: {
            mobis: { entry: string; size: number }[];
            fbds: { entry: string; size: number }[];
          };
        };
  };
  'mobiImport.read': {
    params: { token: string };
    result: MaybeJob<{
      containerKind: 'mobi7' | 'joint' | 'kf8' | 'palmdoc';
      activePart: 'mobi7' | 'kf8' | 'palmdoc';
      fellBackToMobi7: boolean;
      encoding: 'utf-8' | 'windows-1252';
      cssFlowCount: number;
      metadata: {
        title: string;
        updatedTitle?: string;
        authors: string[];
        contributors: string[];
        publisher?: string;
        description?: string;
        isbn?: string;
        subjects: string[];
        date?: string;
        language: string;
        identifier: string;
        rights?: string;
      };
      navigation: { label: string; anchorId: string; depth: number; offset: number }[];
      guide: { type: string; title: string; anchorId: string; offset: number }[];
      pictures: {
        index: number;
        contentType: string;
        width?: number;
        height?: number;
        size: number;
        tooLarge: boolean;
      }[];
      coverIndex?: number;
      thumbnailIndex?: number;
      mfbeStatus: 'none' | 'valid' | 'externallyModified' | 'corrupt';
      mfbeHtmlMatches: boolean;
      mfbeMetaMatches: boolean;
      mfbe?: unknown;
    }>;
  };
  'mobiImport.picture': {
    params: { token: string; index: number; docId: string; suggestedId?: string };
    result: { binary: BinaryMeta; from: string; converted: boolean };
  };
  'mobiImport.extractFbd': { params: { token: string; entry: string }; result: { path: string } };
  'mobiImport.recordFbd': { params: { token: string }; result: { path: string } };
  'mobiImport.end': { params: { token: string }; result: Record<string, never> };
  /**
   * Feature 014 (specs/014-pdf-export/contracts/rpc-api.md): a PDF export of the book `docId` to
   * `path` (chosen with dialog.saveFile) in one of the nine page sizes; errors 1112 pdfExportFailed.
   */
  'pdf.export.begin': {
    /** Feature 016 (D25): `zip` writes a ZIP archive with the PDF and the book's FBD instead. */
    params: { path: string; pageSize: PdfPageSizeId; docId?: string; zip?: boolean };
    /** `limits`: DP-19's, by which the export refuses a book before printing. */
    result: {
      token: string;
      pageSize: PdfPageSizeId;
      limits?: { pages: number; notes: number; nesting: number; pixels: number };
      /** With `zip`: where doc.exportDescription writes the archive's FBD before the finish. */
      fbdPath?: string;
    };
  };
  /** Declares how many parts the paged document has (each uploaded with PUT /pdf/{token}/part/{n}). */
  'pdf.export.document': {
    params: { token: string; parts: number };
    result: Record<string, never>;
  };
  /** Job: the print service prints one part (contracts/print-service.md). */
  'pdf.export.print': { params: { token: string; part: number }; result: { part: number } };
  /** Job: the finished file, written atomically. */
  'pdf.export.finish': {
    params: {
      token: string;
      pageMap: unknown;
      title?: string;
      /** D14-D16: the book's description; the core writes it into the XMP and Info. */
      description?: unknown;
      /** The genres, named in the book's language. */
      genreNames?: string[];
      /** R10: the editor's hints (JSON). */
      hints?: string;
    };
    /**
     * `uncovered`: the characters no shipped font draws (D7), drawn with a system font;
     * `picturesLeftOut`: the binaries the core could not draw (no data, not a picture, too large).
     */
    /** `fallback`: what the added text font `fallbackFont` lacks, drawn with the shipped fonts (D7). */
    result: {
      path: string;
      bytes: number;
      uncovered?: string;
      picturesLeftOut?: string[];
      fallback?: string;
      fallbackFont?: string;
    };
  };
  'pdf.export.abort': {
    params: {
      token: string;
      /** Feature 019: when false, clean up only this token without cancelling active PrintService jobs. */
      cancelPrint?: boolean;
    };
    result: { known: boolean };
  };
  /** Feature 014 (T050, DP-4..DP-7): the fonts of Settings > PDF export. */
  'pdf.fonts.list': {
    params: Record<string, never>;
    result: { shipped: PdfShippedFont[]; added: PdfAddedFont[] };
  };
  /** The Open dialog for a font file, or (`path`) the file picked before, another face of it. */
  'pdf.fonts.addFile': {
    params: { path?: string; face?: number; title?: string; filterName?: string };
    result: PdfFontAnswer | { cancelled: true };
  };
  /** An installed font's data, uploaded first to PUT /pdf/fonts/upload/{uploadId}. */
  'pdf.fonts.addData': {
    params: { uploadId: string; name: string; face?: number };
    result: PdfFontAnswer;
  };
  'pdf.fonts.remove': { params: { id: string }; result: Record<string, never> };
  /**
   * Feature 010 (US8): a new untitled, modified document from FB2 text, tied to no file. Feature 012
   * (SC-010): text of 2 MB or more is read as a job, with its progress, as `doc.open` reads a big book.
   */
  'doc.newFromXml': {
    params: {
      xml: string;
      origin?: { kind: 'markdown' | 'epub' | 'pdf' | 'txt'; path: string };
      /** Feature 016 (D6): keep the description's id, date and program (the editor's own PDF). */
      keepDetails?: boolean;
    };
    result: MaybeJob<{ document: Document & LoadReport; warnings: ValidationIssue[] }>;
  };
  /** Feature 010 (US1, test hooks only): the core answers the next connection's requests after `ms`. */
  'test.holdStartup': { params: { ms: number }; result: Empty };
  'binary.add': {
    /** `imagesOnly` (feature 010): refuse a file that is not a picture the core decodes (`binary.notImage`). */
    params: {
      docId: string;
      path: string;
      suggestedId?: string;
      convertNow?: boolean;
      imagesOnly?: boolean;
    };
    result: BinaryMeta;
  };
  'binary.addFromClipboard': { params: { docId: string }; result: BinaryMeta };
  'binary.remove': { params: { docId: string; id: string; force?: boolean }; result: Empty };
  /**
   * Feature 009 (US7): gives the binary a new id - 1011 when it is not an XML NCName, 1012 when
   * another binary has it; the UI rewrites the references itself.
   */
  'binary.rename': { params: { docId: string; id: string; newId: string }; result: BinaryMeta };
  'binary.convert': {
    params: { docId: string; id: string; format: ImageFormat; quality?: number };
    result: BinaryMeta;
  };
  'binary.export': { params: { docId: string; id: string; path: string }; result: Empty };
  /**
   * Copies the binary `id` of the session `fromDocId` (the import session) into `docId`'s
   * store inside the core (feature 004 US4): identical content already there is answered with
   * `existing: true` and nothing added, else the copy is stored under `suggestedId ?? id` made
   * unique (the UI repoints the imported cover page to the returned `id`), `existing: false`
   * and `referenceCount` 0. Errors: 1000 for either session, 1010 for the id, invalidParams.
   */
  'binary.copy': {
    params: { docId: string; fromDocId: string; id: string; suggestedId?: string };
    result: BinaryMeta & { existing: boolean };
  };

  // §3.4 spell
  'spell.dictionaries': { params: void; result: SpellDictionary[] };
  /** Feature 003 US4: dictionaries in effect, rejected files and lookup folders (refreshed). */
  'spell.dictionaryReport': { params: void; result: SpellDictionaryReport };
  /** Notice (`<tag>.txt`) of a dictionary for About; 1020 for an unknown tag. */
  'spell.dictionaryLicense': { params: { tag: string }; result: SpellDictionaryLicense };
  'spell.check': { params: { words: string[]; langs: string[] }; result: { misspelled: string[] } };
  'spell.suggest': { params: { word: string; langs: string[] }; result: { suggestions: string[] } };
  'spell.addWord': { params: { word: string }; result: Empty };
  'spell.removeWord': { params: { word: string }; result: Empty };
  'spell.customWords': { params: void; result: string[] };
  'spell.customDictionaryPath': { params: { path?: string } | void; result: { path: string } };

  // §3.5 words
  'words.analyze': {
    params: { docId: string; document: Document; includeExclusions?: boolean };
    result: { entries: WordsEntry[]; durationMs: number };
  };
  'words.exclusions': { params: { add?: string[]; remove?: string[] } | void; result: string[] };

  // §3.6 resources
  'resources.genres': {
    params: void;
    /** `passedOver` (feature 015): the genre items the editor passes over (listed in Settings). */
    result: { entries: GenreEntry[]; userFiles: string[]; passedOver?: number };
  };
  /** Feature 015 (FR-004): the user items the editor passes over, with their reasons. */
  'resources.passedOver': {
    params: { kind?: PassedOverKind } | void;
    result: { items: PassedOverItem[] };
  };
  /** Feature 015 (FR-010): adds a genre to the user's own `my.genres.tsv`. */
  'resources.addGenre': {
    params: { code: string; category: string; names: { en?: string; ru?: string; uk?: string } };
    result: { file: string; entry: GenreEntry };
  };
  'resources.languages': { params: void; result: LanguageEntry[] };
  'resources.symbols': { params: void; result: SymbolEntry[] };
  'resources.layers': { params: void; result: ResourceLayer[] };
  'resources.openGenresFolder': { params: void; result: Empty };
  'resources.template': { params: void; result: TemplateInfo };
  'resources.openTemplateFolder': { params: void; result: { path: string } };
  /** Feature 003 US4: the chosen dictionaries folder, else `<Data>/dictionaries` (created). */
  'resources.openDictionariesFolder': { params: void; result: { path: string } };
  /** Feature 020: the chosen custom OCR folder, else `<Data>/ocr` (created with trilingual readme). */
  'resources.openOcrFolder': { params: void; result: { path: string } };
  /** Feature 020: rebuilds and returns the layered OCR language pack catalog and diagnostics. */
  'ocr.report': { params: Record<string, never> | void; result: OcrCatalogReport };
  /** Feature 027 (contracts/rpc-api.md §2.2): validate & atomically install .traineddata pack. */
  'ocr.importPack': {
    params: {
      sourcePath: string;
      targetCode?: string;
      requireTrainable?: boolean;
      overwrite?: boolean;
    };
    result: OcrImportPackResult;
  };
  /** Feature 027 (contracts/rpc-api.md §3): Global OCR Word List & PCRE2 Substitution Rules. */
  'ocrAccuracy.getGlobal': {
    params: Record<string, never> | void;
    result: OcrGlobalAccuracyConfig;
  };
  'ocrAccuracy.saveGlobal': {
    params: { words: OcrWordEntry[]; rules: OcrSubstitutionRule[] };
    result: OcrGlobalAccuracyConfig;
  };
  'ocrAccuracy.testRules': {
    params: { sampleText: string; rules: OcrSubstitutionRule[]; language?: string };
    result: {
      outputText: string;
      appliedCount: number;
      ruleErrors: OcrRuleValidationError[];
    };
  };

  // §3.7 settings / hotkeys
  'settings.get': { params: void; result: Settings };
  'settings.set': {
    params: { patch: SettingsPatch };
    result: { settings: Settings; restartRequired: boolean };
  };
  'hotkeys.defaults': { params: void; result: HotkeyBinding[] };
  'hotkeys.get': { params: void; result: HotkeyBinding[] };
  'hotkeys.set': {
    params: { bindings: HotkeyBinding[] };
    result: { collisions: HotkeyCollision[] };
  };

  // §3.8 scripts (feature 007 rpc-api §3.6: the shapes as implemented)
  'scripts.list': { params: void; result: ScriptsListResult };
  'scripts.source': { params: { scriptId: string }; result: ScriptSourceResult };
  'scripts.reload': { params: void; result: Empty };

  // §3.x files (feature 007): the script API's mfbe.files - the editor's Save and folder dialogs
  // and atomic writes; a script never sees a folder.
  'files.saveText': {
    params: {
      suggestedName: string;
      text: string;
      encoding?: 'utf-8' | 'utf-16' | 'windows-1251';
      title?: string;
    };
    result: { saved: boolean; name?: string };
  };
  'files.saveBinaries': {
    params: {
      docId: string;
      ids?: string[];
      title?: string;
      folderToken?: string;
      overwrite?: boolean;
    };
    result: { saved: number; skipped: string[]; folderToken: string };
  };
  'scripts.lastRun': { params: { scriptId?: string } | void; result: { scriptId?: string } };

  // §3.9 dialog (shell-delegated)
  'dialog.openFile': {
    params: {
      title: string;
      filters: FileFilter[];
      multiple?: boolean;
      /** Index of the type selected when the dialog opens (default 0). */
      selectedFilter?: number;
      /** Where the dialog opens (default: the folder last used by Open or Save As). */
      folder?: string;
      /** The file proposed: the dialog opens on its folder with its name filled in. */
      defaultPath?: string;
      /** Feature 011 (D32): only `document` (Open) keeps the chosen folder for the next dialog. */
      role?: 'document';
      /** Feature 020: optional native checkboxes (e.g. PDF import "Use OCR"). */
      checks?: { id: string; label: string; checked: boolean }[];
    };
    result: { paths: string[]; checks?: Record<string, boolean> };
  };
  /** What a file is before Save As writes it (feature 009, DP-9, D32). */
  'files.inspect': { params: { path: string; entryName?: string }; result: FileInspection };
  'dialog.saveFile': {
    params: {
      title: string;
      filters: FileFilter[];
      defaultPath?: string;
      encodingChoices?: string[];
      /** The entry of `encodingChoices` selected when the dialog opens (default: the first). */
      selectedEncoding?: string;
      /** Label of the encoding choice in the interface language (default: the shell's own). */
      encodingLabel?: string;
      /** Index of the type selected when the dialog opens (default 0). */
      selectedFilter?: number;
      /**
       * Feature 009 (DP-8): the "save as ZIP archive" checkbox beside the encoding choice. While the dialog is
       * open the name follows it (smoke test of 0.0.12-rc.4; Windows and macOS): `rename` 'append' adds or drops
       * ".zip" (book.fb2.zip), 'replace' puts it in place of the plain type's extension (book.zip); absent, the
       * box names no archive (the Markdown export's "Include pictures"). `filter`: the index of the ZIP archive
       * type in `filters`, which follows the box and, chosen, ticks it.
       */
      zipChoice?: {
        label: string;
        checked: boolean;
        rename?: 'append' | 'replace';
        filter?: number;
      };
      /** Feature 017 (DP-5): further boxes after the ZIP box (the TXT export's byte-order mark). */
      checks?: { id: string; label: string; checked: boolean }[];
      /** Feature 018 (DP-5): dropdown selects inside the native Save dialog (e.g. MOBI format, TOC). */
      selects?: SaveFileSelect[];
      /** Feature 011 (D32): only `document` (Save As) keeps the chosen folder. */
      role?: 'document';
    };
    /** `zip`, `checks`, and `selects` are absent when the dialog could not carry them (features 009, 017, 018). */
    result: {
      path?: string;
      encoding?: string;
      zip?: boolean;
      selectedFilter?: number;
      checks?: Record<string, boolean>;
      selects?: Record<string, string>;
    };
  };
  'dialog.pickFolder': {
    params: {
      title: string;
      /** Feature 019: optional initial folder hint (UTF-8). */ folder?: string;
    };
    result: { path?: string };
  };
  'dialog.message': {
    params: { text: string; caption: string; buttons: MessageButtonSet };
    result: { button: MessageButtonId };
  };

  // §3.10 log
  'log.error': {
    params: {
      source: string;
      code: string;
      message: string;
      stack?: string;
      context?: Record<string, unknown>;
    };
    result: Empty;
  };

  // §3.11 system (shell-delegated; feature 004)
  /** The keyboard layouts the system offers, read afresh; `noShell` without a provider. */
  'system.keyboardLayouts': { params: void; result: KeyboardLayoutList };
  /**
   * Switches the editor's window to the layout `id` when the system lists it (FR-091); called
   * once per document opened when `other.switchKeyboardLayout` is on. `invalidParams` for a
   * missing or empty `id`; every other outcome is a result.
   */
  'system.activateKeyboardLayout': { params: { id: string }; result: KeyboardLayoutSwitch };

  // §5 development/test-only
  'test.enqueueDialog': { params: { method: string; result: unknown }; result: Empty };
  /** Feature 011: slows every job's progress steps (journeys of the modal export). */
  'test.slowJobs': { params: { millisecondsPerStep: number }; result: Empty };
  'test.corpusSample': { params: { count: number; seed: number }; result: { paths: string[] } };
  'test.metrics': {
    params: void;
    result: { memoryBytes: number; openDurations: number[] } & Record<string, unknown>;
  };
  'test.dialogRequests': { params: void; result: FileDialogRequestRecord[] };
  'test.beeps': { params: void; result: { count: number } };
  'test.enqueueRelease': {
    params: { result: Partial<ReleaseInfo> & { tag: string } } | { error: ReleaseUnavailableData };
    result: { queued: number };
  };
  /** Feature 029 (--test-hooks): configure mock AppImage status & loopback HTTP allowance for E2E tests. */
  'test.setAppImageConfig': {
    params: {
      active: boolean;
      path?: string;
      writable?: boolean;
      arch?: string;
      allowLoopbackHttp?: boolean;
    };
    result: Empty;
  };
  /** Shell-delegated network requests (`app.latestRelease`) made since start (feature 003). */
  'test.requests': { params: void; result: { method: string; at: string }[] };
  /** The `app.restart` calls the test provider recorded (feature 003). */
  'test.restartRequests': { params: void; result: { reopen?: string; argv: string[] }[] };
  /** Emits `app.closeRequested` exactly as the shell's close handshake does (feature 003). */
  'test.requestClose': { params: void; result: Empty };
  /** Reseeds the recording keyboard layout stand-in of `--test-hooks` (feature 004). */
  'test.setKeyboardLayouts': { params: KeyboardLayoutList; result: Empty };
  /** Every `system.activateKeyboardLayout` the stand-in received since start (feature 004). */
  'test.keyboardLayoutRequests': { params: void; result: KeyboardLayoutRequest[] };

  // feature 005 — doc.fragment*, schema.text, scripts.write
  /**
   * The FictionBook XML text of the given nodes exactly as the writer writes them inside a
   * book (feature 005, rpc-api.md §3.2): structural elements one per line, one tab per level
   * re-based so that the first start tag is at column 0, nodes separated by `\n`, the
   * session's xlink prefix, no declaration, no namespace declarations, no `nodeId`, an image
   * as its tag only; inline nodes as the content of a text container. Exactly one of `nodes`
   * (the nodes as the UI holds them) or `nodeIds` (resolved in `document`, else in the
   * session's snapshot; written in document order, a nested id once inside its ancestor,
   * duplicates ignored). Errors: 1000; 1003 for a Source-only session; invalidParams
   * {field: 'nodes'} (both or neither form, a mixed list, an undecodable node), {field:
   * 'nodeIds', nodeId} for an unknown id. No side effects - the snapshot is untouched.
   */
  'doc.fragmentToXml': {
    params:
      | { docId: string; nodes: FragmentNode[] }
      | { docId: string; document?: Document; nodeIds: string[] };
    result: { xml: string };
  };
  /**
   * An XML fragment parsed as the children of `parent` into Document nodes **without**
   * `nodeId` (feature 005, rpc-api.md §3.2; the UI assigns `sc_<N>` ids on receipt). `parent`
   * is an element name among body, section, title, epigraph, annotation, history, cite, poem,
   * stanza, table, tr, td, th, p, subtitle, text-author, v, date (else invalidParams {field:
   * 'parent.element'}) or a node of the session's snapshot ({field: 'parent.nodeId'}); a text
   * container yields inline nodes and `inline: true`. The wrapper binds `l` and `xlink` to
   * the xlink namespace; only the five predefined entities exist (`&nbsp;` is 1001). Errors:
   * 1000; 1001 {line, column, message} counted in `xml` itself; 1201 {element, parent} for
   * the first element the schema does not admit there (order and multiplicity are not judged
   * - the validity hook's); invalidParams {field: 'xml'} over 16 MiB. A whitespace-only `xml`
   * gives no nodes. No side effects.
   */
  'doc.fragmentFromXml': {
    params: { docId: string; xml: string; parent: { nodeId: string } | { element: string } };
    result: { nodes: FragmentResultNode[]; inline: boolean; warnings: ValidationIssue[] };
  };
  /**
   * The FB2 2.1 schema for the assistant (feature 005, rpc-api.md §3.13): the five XSD files
   * as shipped, byte-exact, in the order FictionBook.xsd, FictionBookGenres.xsd,
   * FictionBookLang.xsd, FictionBookLinks.xsd, FictionNotes.xsd, and `notice` = the text of
   * schema/LICENSE.md (BSD 2-clause), read from the validator's schema folder on every call.
   * Independent of any document. Errors: 1002 {path, reason} for an unreadable file.
   * (`schema.element` is reserved for a later minor and not registered in 0.0.5.)
   */
  'schema.text': { params: void; result: SchemaTextResult };
  /**
   * Writes a **user** script package and re-reads the scripts (feature 005, rpc-api.md §3.8;
   * the confirmation of FR-082 happens in the UI before this call). Target:
   * `<Data>/scripts/<group>/<folder>/` - `group` default `90_assistant`, `folder` default the
   * last segment of `id` with forbidden characters replaced by `_`; `group`, `folder` and
   * every path segment under the segment rule (no `.`/`..`, `/`, `\`, control characters,
   * `: * ? " < > |`, NTFS device names; <= 255 bytes); `files` 1-64, distinct paths, <= 1 MiB
   * each and 4 MiB together, `script.json` among them with the call's `id` and its `entry`
   * (default `index.js`) in the set. Errors: invalidParams {field: 'id' | 'group' | 'folder'
   * | 'files' | 'files[<i>].path' | 'files[<i>].content' | 'files.script.json.id'}; 1031 {id,
   * errors} for a manifest the loader refuses (`missingManifest`, `entryMissing` included);
   * 1202 {id} for a bundled id; 1203 {id, path} for a non-bundled package with the id
   * elsewhere or an existing target folder, lifted by `overwrite: true` only when every
   * conflict is the target folder itself; 1002 {path, reason} - `reason: 'symlink'` for a
   * link where none may be - with nothing changed (all or nothing through an aside folder).
   * Then the rescan of `scripts.reload` and `resources.changed {what: 'scripts'}`. Feature 007
   * (rpc-api §3.6): into the assistant's folder an id in effect elsewhere gets a replacing copy
   * instead of 1202 / 1203; the version a write replaces is kept first as a backup
   * (`backupId`).
   */
  'scripts.write': {
    params: {
      id: string;
      group?: string;
      folder?: string;
      files: ScriptPackageFile[];
      overwrite?: boolean;
    };
    result: ScriptWriteResult;
  };
  /**
   * The backups the assistant's changes caused for one script, newest first (feature 007,
   * rpc-api §3.6); `[]` for an id that never had one. invalidParams {field: 'id'}.
   */
  'scripts.backups.list': {
    params: { id: string };
    result: { backups: ScriptBackupInfo[] };
  };
  /**
   * A backup back in effect (feature 007, data-model §9): one of another origin than the
   * assistant's removes the assistant's copy (the version under it is in effect again), an
   * assistant one becomes the assistant's copy again; the version in effect it replaces is
   * kept as a backup first (`backupId`). Errors: 1204 {id, backupId}, 1002 {path, reason},
   * invalidParams {field: 'id' | 'backupId'}. Then `resources.changed {what: 'scripts'}`.
   */
  'scripts.backups.restore': {
    params: { id: string; backupId: string };
    result: { restored: true; backupId?: string };
  };

  // feature 005 — ai.*, app.openUrl, test hooks
  /**
   * Opens `url` in the system browser (http and https only; anything else `invalidParams`
   * {field: 'url'}; 1050 when no opener can be started) - the one mechanism behind every terms
   * / privacy link of the AI assistant (rpc-api.md §3.1).
   */
  'app.openUrl': { params: { url: string }; result: Empty };
  /** Feature 008: acknowledges an `app.openRequest` within 5 s (stops the shell's timer). */
  'app.openRequestAck': { params: { requestId: string }; result: Empty };
  /** Feature 008: opens the books in a new copy of the editor. */
  'app.openInNewCopy': {
    params: { paths: string[] };
    result: { started: boolean; reason?: string };
  };
  /** Feature 008: the copy slot holding the book, compared by file identity (FR-017). */
  'app.bookHolder': {
    params: { path: string; entry?: string };
    result: { slot: number | null };
  };
  /** Feature 008: brings the copy of `slot` forward to show `path`. */
  'app.activateCopy': { params: { slot: number; path: string }; result: { started: boolean } };
  /** Feature 008: this copy's state for its copy record (data-model §2). */
  'app.copyState': { params: { state: 'ready' | 'busy'; untouched: boolean }; result: Empty };
  /** Feature 008, test hooks only: the records of `<Data>/copies`. */
  'test.copies': { params: void; result: { records: CopyRecord[] } };
  /** Feature 008, test hooks only: drives `app.openRequest` without a second process. */
  'test.simulateOpenRequest': {
    params: { paths: string[]; target?: OpenRequest['target']; kind?: OpenRequest['kind'] };
    result: { requestId: string };
  };
  /** The effective service list, loaded on the first `ai.*` call or at the last reload. */
  'ai.services': { params: void; result: AiServicesResult };
  /** Re-reads both list files and emits `resources.changed {what: 'aiServices'}`. */
  'ai.reloadServices': { params: void; result: AiServicesResult };
  /**
   * *Edit list*: copies the bundled file to `<Data>/ai-services.json` when absent (`created`),
   * never overwrites, reloads and notifies; 1002 {path, reason} when it cannot be written.
   */
  'ai.createUserServices': { params: void; result: { path: string; created: boolean } };
  /**
   * One chat-completion exchange as a job: `{jobId}` at once, `job.progress` with the phases
   * `connecting` | `waiting` | `receiving`, the `AiOutcome` as the result of `job.done` (a
   * service failure included), `job.failed` 1090 on `job.cancel`. The body is sent as given
   * with exactly `model` and `stream: false` set by the core; a stored target only. Errors
   * before the job: `invalidParams` {field: 'target' | 'body' | 'body.messages'} (`reason:
   * 'tooLarge'` over 8 MiB), 1200 {reason, id?, service?} - `disabled` while `ai.mode` is.
   * The first answer is always `{jobId}`; the `MaybeJob` form types what `rpc.runJob` resolves
   * with once `job.done` arrived (the typed client's convention for every job method).
   */
  'ai.complete': { params: { target: AiTarget; body: ChatRequest }; result: MaybeJob<AiOutcome> };
  /** `GET <address>/models` as a job whose `job.done` carries an `AiModelsResult`; a draft may be given; no model needed. */
  'ai.models': { params: { target: AiTarget }; result: MaybeJob<AiModelsResult> };
  /** The fixed one-word completion as a job whose `job.done` carries an `AiTestResult`; a draft may be given. */
  'ai.test': { params: { target: AiTarget }; result: MaybeJob<AiTestResult> };
  /** Every AI exchange since start or the last reset; never bodies, headers, keys or answers. */
  'test.aiRequests': { params: void; result: AiRequestRecord[] };
  'test.resetAiRequests': { params: void; result: Empty };
  /** `CURLOPT_RESOLVE` entries `"host:port:address"` for every later request; `[]` clears. */
  'test.setAiResolve': { params: { entries: string[] }; result: Empty };
  /** The connect and total time-outs (ms, positive) until the core exits; a start restores 20 s / 120 s. */
  'test.setAiTimeouts': { params: { connectMs: number; totalMs: number }; result: Empty };

  // Feature 019 — Batch Converter (specs/019-batch-converter/contracts/rpc-api.md)
  'batch.scan': {
    params: {
      direction: 'fb2ToExport' | 'importToFb2';
      sourceDir: string;
      includeSubfolders: boolean;
      formats?: ('epub' | 'mobi' | 'pdf' | 'txt' | 'markdown' | 'docx')[];
    };
    result: MaybeJob<{
      runId: string;
      sourceDir: string;
      items: {
        itemId: string;
        sourcePath: string;
        relativeDir: string;
        displayPath: string;
        format: 'fb2' | 'epub' | 'mobi' | 'pdf' | 'txt' | 'markdown' | 'docx';
        archiveEntry?: string;
        archiveMultiBook: boolean;
        archiveStem?: string;
        archiveFbdEntry?: string;
        sizeBytes: number;
      }[];
      scanErrors: {
        sourcePath: string;
        displayPath: string;
        reasonCode: string;
        detail?: string;
      }[];
    }>;
  };
  'batch.claimTarget': {
    params: {
      runId: string;
      sourcePath: string;
      targetPath: string;
      openDocId?: string;
      overwrite: boolean;
    };
    result:
      | { status: 'claimed'; claimId: string; targetPath: string }
      | { status: 'skipped'; reason: 'targetExists' | 'targetBusy' }
      | {
          status: 'failed';
          reason: 'targetIsSource' | 'targetIsOpenBook' | 'ioError';
          detail?: string;
        };
  };
  'batch.releaseTarget': {
    params: { runId: string; claimId: string; succeeded?: boolean };
    result: Empty;
  };
  'batch.openDoc': {
    params: {
      path: string;
      entry?: string;
      cleanInvalidChars?: boolean;
      recover?: boolean;
    };
    result: MaybeJob<{
      docId: string;
      description: Description;
      /** Leading `<subtitle>` from the main body's opening section, when present. */
      subtitle?: string;
      binaryCount: number;
      warnings: ValidationIssue[];
    }>;
  };
  'batch.extractEntry': {
    params: {
      runId: string;
      itemId: string;
      archivePath: string;
      entry: string;
      format: 'epub' | 'markdown' | 'docx';
      fbdEntry?: string;
    };
    result: MaybeJob<{
      tempDir: string;
      extractedPath: string;
      fbdPath?: string;
    }>;
  };
  'batch.cleanupItem': { params: { runId: string; itemId: string }; result: Empty };
  'batch.endRun': { params: { runId: string }; result: Empty };
  'batch.writeReport': {
    params: { path: string; content: string };
    result: { path: string; bytes: number };
  };
  'batch.settings.get': {
    params: Record<string, never> | void;
    result: { hasStored: boolean; settings: BatchPersistedSettings };
  };
  'batch.settings.save': {
    params: { settings: BatchPersistedSettings };
    result: { settings: BatchPersistedSettings };
  };
  /** Feature 019 (--test-hooks): overrides app.info.cpuCores (null restores hardware_concurrency). */
  'test.setCpuCores': { params: { cores: number | null }; result: { cpuCores: number } };
  /** Feature 021 (contracts/rpc-api.md §2–§7): Maxima Library Lookup Service v2 integration. */
  'maximaLookup.status': { params: Record<string, never>; result: MaximaLookupStatusResult };
  'maximaLookup.revealToken': {
    params: Record<string, never>;
    result: { token: string; readable: boolean };
  };
  'maximaLookup.test': {
    params: MaximaLookupTestParams;
    result: MaybeJob<MaximaLookupTestOutcome>;
  };
  'maximaLookup.saveConfig': {
    params: MaximaLookupSaveConfigParams;
    result: MaximaLookupSaveConfigResult;
  };
  'maximaLookup.search': {
    params: MaximaLookupSearchParams;
    result: MaximaLookupSearchResult;
  };
  'maximaLookup.exists': {
    params: MaximaLookupExistsParams;
    result: MaximaLookupExistsResult;
  };
  /** Feature 022 (contracts/rpc-api.md §5–§10): FBD ZIP package mode. */
  'package.create': {
    params: Record<string, never>;
    result: { packageId: string; path: null; entries: PackageEntryDto[] };
  };
  'package.open': {
    params: { path: string };
    result: MaybeJob<PackageOpenResult>;
  };
  'package.addFiles': {
    params: { packageId: string; paths: string[] };
    result: PackageAddFilesResult;
  };
  'package.removeEntry': {
    params: { packageId: string; entryId: string };
    result: Empty;
  };
  'package.save': {
    params: PackageSaveParams;
    result: MaybeJob<PackageSaveResult>;
  };
  'package.close': {
    params: { packageId: string };
    result: Empty;
  };

  /** Feature 025 (contracts/rpc-api.md §§3–5): Interactive Manual OCR Editor Mode. */
  'ocrProject.createFromPdf': {
    params: {
      path?: string;
      entry?: string;
      password?: string;
      fromPdfImportToken?: string;
      fbdPath?: string;
    };
    result: MaybeJob<OcrProjectCreateFromPdfResult>;
  };
  'ocrProject.open': {
    params: { path: string; password?: string };
    result: MaybeJob<OcrProjectOpenResult>;
  };
  'ocrProject.syncState': {
    params: { sessionId: string; project: OcrProjectDocument; document?: Document };
    result: { ok: true };
  };
  'ocrProject.save': {
    params: {
      sessionId: string;
      path: string;
      project: OcrProjectDocument;
      document?: Document;
      viewState?: OcrProjectViewState;
    };
    result: MaybeJob<{ path: string; bytes: number }>;
  };
  'ocrProject.saveViewState': {
    params: { sessionId: string; viewState: OcrProjectViewState };
    result: { ok: true; saved: boolean };
  };
  'ocrProject.close': {
    params: { sessionId: string; viewState?: OcrProjectViewState };
    result: { ok: true };
  };
  'ocrProject.autoRotate': {
    params: { sessionId: string; pageIds: string[] };
    result: MaybeJob<{ results: { pageId: string; deltaCw: OcrPageRotationCw }[] }>;
  };
  'ocrProject.autoDeskew': {
    params: { sessionId: string; pageIds: string[] };
    result: MaybeJob<{ results: { pageId: string; skewDeg: number }[] }>;
  };
  'ocrProject.autoSplit': {
    params: { sessionId: string; pageIds: string[]; orientation: 'vertical' | 'horizontal' };
    result: MaybeJob<{ results: { pageId: string; ratio: number }[] }>;
  };
  'ocrProject.analyzeLayout': {
    params: {
      sessionId: string;
      pageIds: string[];
      markHeadersFootersIgnored?: boolean;
      detectTitles?: boolean;
    };
    result: MaybeJob<{ pages: { pageId: string; areas: OcrPageArea[] }[] }>;
  };
  'ocrProject.recognizeArea': {
    params: {
      sessionId: string;
      pageId: string;
      areaId: string;
      ignoreDetectedScriptMismatch?: boolean;
    };
    result: MaybeJob<{
      pageId: string;
      areaId: string;
      recognition?: OcrAreaRecognition;
      languageIssue?: OcrLanguageIssue;
    }>;
  };
  'ocrProject.recognizeScope': {
    params: {
      sessionId: string;
      targets: { pageId: string; areaId: string }[];
      overwriteExisting?: boolean;
      ignoreDetectedScriptMismatch?: boolean;
      skipLanguageCodes?: string[];
    };
    result: MaybeJob<{
      recognized: number;
      failed: number;
      cancelled: boolean;
      languageIssue?: OcrLanguageIssue;
    }>;
  };
  'ocrProject.extractEmbeddedText': {
    params: { sessionId: string; pageId: string; areaId: string; previewOnly?: boolean };
    result: MaybeJob<{ available: boolean; recognition?: OcrAreaRecognition }>;
  };
  'ocrProject.generateFb2': {
    params: {
      sessionId: string;
      rejoinHyphens: boolean;
      mergeParagraphs: boolean;
      linkSuperscriptNotes?: boolean;
    };
    result: MaybeJob<{
      docId: string;
      document: Document & LoadReport;
      summary: OcrFb2AssemblySummary;
    }>;
  };
  'ocrProject.inspectPdf': {
    params: { path: string; password?: string };
    result: MaybeJob<{
      ok: boolean;
      pages?: number;
      needsPassword?: boolean;
      wrongPassword?: boolean;
      ownerPassword?: boolean;
      metadata?: { title: string; author: string; lang: string };
    }>;
  };
  'ocrProject.insertFiles': {
    params: { sessionId: string; paths: string[]; insertIndex: number; password?: string };
    result: MaybeJob<{
      inserted: boolean;
      needsPassword?: boolean;
      wrongPassword?: boolean;
      ownerPassword?: boolean;
      failedPath?: string;
      insertedPages?: OcrLogicalPage[];
      project?: OcrProjectDocument;
    }>;
  };
  'ocrProject.insertImageBytes': {
    params: { sessionId: string; base64Png: string; insertIndex: number };
    result: MaybeJob<{
      inserted: boolean;
      insertedPages: OcrLogicalPage[];
      project: OcrProjectDocument;
    }>;
  };
  'ocrProject.replacePageImage': {
    params: { sessionId: string; pageId: string; path: string; clearAreas?: boolean };
    result: MaybeJob<{
      page: OcrLogicalPage;
      project: OcrProjectDocument;
    }>;
  };
  'ocrProject.splitPages': {
    params: {
      sessionId: string;
      splits: { pageId: string; axis: 'vertical' | 'horizontal'; ratio: number }[];
    };
    result: MaybeJob<{
      splitCount: number;
      skippedWithAreas: string[];
      replacedPages: { originalPageId: string; newPageIds: [string, string] }[];
      project: OcrProjectDocument;
    }>;
  };
  'ocrProject.exportPagePng': {
    params: {
      sessionId: string;
      pageId: string;
      targetPath: string;
      applyTransforms?: boolean;
      applyCleanup?: boolean;
    };
    result: MaybeJob<{ path: string; width: number; height: number }>;
  };
  /** Feature 026 (contracts/rpc-api.md §1): Empty OCR project, Folder/ZIP source scan & batch insert. */
  'ocrProject.createEmpty': {
    params: Record<string, never> | void;
    result: MaybeJob<OcrProjectCreateEmptyResult>;
  };
  'ocrProject.inspectImportSource': {
    params:
      | { kind: 'folder'; path: string; includeSubfolders?: boolean }
      | { kind: 'zip'; path: string }
      | { kind: 'files'; paths: string[]; pdfPasswords?: Record<string, string> };
    result: MaybeJob<OcrImportScanResult>;
  };
  'ocrProject.insertBatch': {
    params: {
      sessionId: string;
      insertIndex: number;
      suggestedSourceName?: string;
      items: OcrBatchInsertItem[];
    };
    result: MaybeJob<OcrBatchInsertResult>;
  };
  'ocrProject.applyDescriptionSource': {
    params:
      | {
          sessionId: string;
          mode: 'fbd';
          fbd: { kind: 'file' | 'zipEntry'; path: string; entry?: string | null };
        }
      | {
          sessionId: string;
          mode: 'pdfMetadata';
          pdfMetadata: OcrImportPdfMetadata;
        };
    result: MaybeJob<OcrApplyDescriptionSourceResult>;
  };
  /** Feature 027 (contracts/rpc-api.md §4): Font training, export/install, and substitutions. */
  'ocrProject.extractTrainingLines': {
    params: {
      sessionId: string;
      fontId: string;
      targets: { pageId: string; areaId: string }[];
      prefillRawOcr?: boolean;
      allowDraft?: boolean;
      prefillLanguage?: string;
    };
    result: MaybeJob<{ lines: OcrTrainingSampleLine[] }>;
  };
  'ocrProject.cropTrainingLine': {
    params: {
      sessionId: string;
      fontId: string;
      lineId: string;
      pageId: string;
      rect: NormalizedRect;
      prefillRawOcr?: boolean;
      allowDraft?: boolean;
      prefillLanguage?: string;
    };
    result: MaybeJob<{ line: OcrTrainingSampleLine }>;
  };
  'ocrProject.forkTrainingLines': {
    params: { sessionId: string; sourceFontId: string; targetFontId: string };
    result: { lines: OcrTrainingSampleLine[] };
  };
  'ocrProject.validateTraining': {
    params: {
      sessionId: string;
      fontId: string;
      startFrom: 'base' | 'previous';
      allowDraft?: boolean;
      baseLanguage?: string;
      samples?: OcrTrainingSampleLine[];
    };
    result: MaybeJob<OcrValidateTrainingResult>;
  };
  'ocrProject.trainFont': {
    params: {
      sessionId: string;
      fontId: string;
      startFrom: 'base' | 'previous';
      preset: OcrTrainingPreset;
      allowSmallDataset?: boolean;
      samples?: OcrTrainingSampleLine[];
    };
    result: MaybeJob<OcrTrainFontResult>;
  };
  'ocrProject.stopTrainFont': {
    params: { sessionId: string; jobId: string };
    result: { accepted: boolean };
  };
  'ocrProject.applyTrainedFont': {
    params: {
      sessionId: string;
      fontId: string;
      candidateId: string;
      setAsDefault?: boolean;
    };
    result: {
      project: OcrProjectDocument;
      previousRevisionToken?: string | null;
      currentRevisionToken?: string | null;
    };
  };
  'ocrProject.discardTrainedFont': {
    params: { sessionId: string; candidateId: string };
    result: { ok: true };
  };
  'ocrProject.restoreFontModel': {
    params: { sessionId: string; fontId: string; revisionToken: string };
    result: { ok: true };
  };
  'ocrProject.exportTrainedFont': {
    params: { sessionId: string; fontId: string; targetPath: string };
    result: { path: string; sizeBytes: number };
  };
  'ocrProject.installTrainedFont': {
    params: { sessionId: string; fontId: string; packCode: string; overwrite?: boolean };
    result: { code: string; installedPath: string; report: OcrCatalogReport };
  };
  'ocrProject.applySubstitutionRules': {
    params: { sessionId: string; pageIds?: string[]; areaIds?: string[] };
    result: { updatedAreas: number; updatedPages: number; project: OcrProjectDocument };
  };
  'ocrTemplates.list': {
    params: Record<string, never> | void;
    result: { templates: OcrAreaTemplate[] };
  };
  'ocrTemplates.save': {
    params: { template: OcrAreaTemplate };
    result: { template: OcrAreaTemplate; templates: OcrAreaTemplate[] };
  };
  'ocrTemplates.rename': {
    params: { id: string; name: string };
    result: { templates: OcrAreaTemplate[] };
  };
  'ocrTemplates.delete': {
    params: { id: string };
    result: { templates: OcrAreaTemplate[] };
  };
}

/* ------------------------------------------------------------------------ */
/* feature 025 — Interactive Manual OCR Editor Mode (contracts/rpc-api.md)  */
/* ------------------------------------------------------------------------ */

export interface NormalizedRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface OcrCropMargins {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export type OcrPageSplitKind =
  'none' | 'verticalLeft' | 'verticalRight' | 'horizontalTop' | 'horizontalBottom';

export interface OcrPageSplit {
  kind: OcrPageSplitKind;
  ratio: number;
}

export type OcrPageRotationCw = 0 | 90 | 180 | 270;

export interface OcrPageTransform {
  rotationCw: OcrPageRotationCw;
  skewDeg: number;
  crop: OcrCropMargins;
}

export interface OcrScanCleanup {
  backgroundNorm: boolean;
  despeckle: boolean;
  brightness: number;
  contrast: number;
  invert: boolean;
  /** Feature 027 (FR-021): Sauvola adaptive binarization toggle. */
  adaptiveBinarize?: boolean;
  /** Feature 027 (FR-021): Sauvola sensitivity (-50..+50, default 0). */
  binarizeThreshold?: number;
  /** Feature 027 (FR-021): discrete stroke weight (-2..+2, default 0). */
  strokeWeight?: number;
}

export interface OcrUncertainWord {
  start: number;
  end: number;
  conf: number;
  box?: NormalizedRect;
}

export type OcrAreaSemanticRole =
  | 'body'
  | 'heading1'
  | 'heading2'
  | 'heading3'
  | 'subtitle'
  | 'cite'
  | 'epigraph'
  | 'poem'
  | 'note';

export type OcrInlineStyleKind = 'italic' | 'bold' | 'sup' | 'sub';

export interface OcrInlineStyleSpan {
  start: number;
  end: number;
  style: OcrInlineStyleKind;
}

export interface OcrFontStyleCalibration {
  normalSlantDeg?: number;
  italicSlantDeg?: number;
  italicSlantThresholdDeg?: number;
  normalStrokeWidthPx?: number;
  boldStrokeWidthPx?: number;
  boldStrokeRatio?: number;
  supMaxHeightRatio?: number;
  supBaselineLiftRatio?: number;
  subMaxHeightRatio?: number;
  subBaselineDropRatio?: number;
  sampleCounts?: {
    normal: number;
    italic: number;
    bold: number;
    sup: number;
    sub: number;
  };
}

export type OcrAreaRecognitionSource = 'ocr' | 'embedded' | 'manual';

export interface OcrAreaRecognition {
  text: string;
  source: OcrAreaRecognitionSource;
  detectedLang: string;
  userEdited: boolean;
  stale: boolean;
  uncertainWords: OcrUncertainWord[];
  styles?: OcrInlineStyleSpan[];
}

export type OcrPageAreaType = 'text' | 'image' | 'ignored';

export interface OcrPageArea {
  id: string;
  type: OcrPageAreaType;
  rect: NormalizedRect;
  order: number;
  language: string;
  sectionTitle: boolean;
  semanticRole?: OcrAreaSemanticRole;
  roleUserEdited?: boolean;
  applyPageCleanup: boolean;
  recognition: OcrAreaRecognition | null;
}

export interface OcrProjectSource {
  id: string;
  entry: string;
  fileName: string;
  mediaType: string;
  pageCount: number;
}

export interface OcrLogicalPage {
  id: string;
  imageEntry?: string;
  textEntry?: string;
  widthPx?: number;
  heightPx?: number;
  dpi?: number;
  sourceId?: string;
  sourcePage: number;
  split: OcrPageSplit;
  transform: OcrPageTransform;
  cleanup: OcrScanCleanup;
  ignored: boolean;
  hasEmbeddedText: boolean;
  areas: OcrPageArea[];
}

export interface OcrCoverTarget {
  kind: 'page' | 'area';
  pageId: string;
  areaId: string | null;
  applyPageCleanup: boolean;
}

export type OcrTrainingSampleStatus = 'pending' | 'confirmed' | 'excluded';
export type OcrTrainingPreset = 'quick' | 'standard' | 'thorough';

export interface OcrTrainingSampleLine {
  id: string;
  pageId: string;
  areaId: string;
  rect: NormalizedRect;
  imageEntry: string;
  text: string;
  rawOcrText: string;
  status: OcrTrainingSampleStatus;
  manualCrop: boolean;
  styles?: OcrInlineStyleSpan[];
}

export interface OcrTrainingIterationRecord {
  iteration: number;
  timestamp: string;
  startedFrom: 'base' | 'previous';
  preset: OcrTrainingPreset;
  stepsRun: number;
  trainLines: number;
  evalLines: number;
  baselineCer: number;
  trainedCer: number;
}

export interface OcrProjectTrainedFont {
  id: string;
  name: string;
  baseLanguage: string;
  modelEntry: string;
  hasModel: boolean;
  iteration: number;
  baselineCer: number;
  trainedCer: number;
  samples: OcrTrainingSampleLine[];
  history: OcrTrainingIterationRecord[];
  styleCalibration?: OcrFontStyleCalibration;
}

export interface OcrWordEntry {
  word: string;
  language: string;
}

export interface OcrSubstitutionRule {
  id: string;
  find: string;
  replace: string;
  matchCase: boolean;
  regex: boolean;
  enabled: boolean;
  language?: string;
}

export interface OcrGlobalAccuracyConfig {
  version: number;
  words: OcrWordEntry[];
  rules: OcrSubstitutionRule[];
}

export interface OcrProjectAccuracyConfig {
  includeGlobalWords: boolean;
  applyGlobalRules: boolean;
  suppressedGlobalRuleIds: string[];
  words: string[];
  rules: OcrSubstitutionRule[];
}

export interface OcrRuleValidationError {
  ruleId: string;
  index?: number;
  message: string;
}

export interface OcrLanguageIssue {
  kind: 'missing' | 'disabled';
  source: 'explicit' | 'auto';
  code: string;
  detectedScript?: string;
  candidateCodes?: string[];
  affectedAreas?: number;
}

export interface OcrValidateTrainingResult {
  ok: boolean;
  baseStatus: 'trainable' | 'notTrainable' | 'missing' | 'disabled';
  baseLanguage: string;
  confirmedCount: number;
  usableConfirmedCount?: number;
  skippedConfirmedCount?: number;
  trainCount: number;
  evalCount: number;
  unsupportedChars: string[];
  unsupportedLines?: { id: string; chars: string[] }[];
}

export interface OcrTrainEvalSample {
  id: string;
  truth: string;
  before: string;
  after: string;
}

export interface OcrTrainFontResult {
  candidateId: string;
  fontId: string;
  stoppedEarly: boolean;
  stepsRun: number;
  trainLines: number;
  evalLines: number;
  baselineCer: number;
  trainedCer: number;
  degraded: boolean;
  evalSamples: OcrTrainEvalSample[];
  styleCalibration?: OcrFontStyleCalibration;
}

export interface OcrProjectDocument {
  schemaVersion: 1 | 2 | 3 | 4;
  sourceFileName: string;
  sourcePageCount: number;
  sources?: OcrProjectSource[];
  pages: OcrLogicalPage[];
  cover: OcrCoverTarget | null;
  descriptionXml: string;
  trainedFonts?: OcrProjectTrainedFont[];
  defaultTrainedFontId?: string;
  defaultTrainedFontIds?: string[];
  defaultLanguage?: string;
  accuracy?: OcrProjectAccuracyConfig;
}

export interface OcrTemplateArea {
  type: OcrPageAreaType;
  semanticRole?: OcrAreaSemanticRole;
  rect: NormalizedRect;
}

export interface OcrAreaTemplate {
  id: string;
  name: string;
  areas: OcrTemplateArea[];
  updatedAt: string;
}

export interface OcrFb2AssemblySummary {
  pagesProcessed: number;
  areasRecognizedOnFly: number;
  areasReused: number;
  notesCount: number;
  notesLinked: number;
  imagesCropped: number;
  coverIncluded: boolean;
  warnings: string[];
}

export interface OcrProjectPasswordPrompt {
  opened: false;
  ownerPassword: boolean;
  wrongPassword: boolean;
}

export interface OcrProjectCreateFromPdfOpened {
  opened: true;
  sessionId: string;
  docId: string;
  document: Document & LoadReport;
  project: OcrProjectDocument;
}

export type OcrProjectCreateFromPdfResult =
  OcrProjectCreateFromPdfOpened | OcrProjectPasswordPrompt;

export type OcrDefaultPageView = 'fitPage' | 'fitWidth' | 'actualSize';

export interface OcrProjectViewState {
  pageId: string;
  pageIndex: number;
  zoomMode: 'fitPage' | 'fitWidth' | 'custom';
  zoomPercent: number;
  verificationDock: 'side' | 'bottom' | 'hidden';
}

export interface OcrProjectOpenOpened extends OcrProjectCreateFromPdfOpened {
  projectPath: string;
  loadedSchemaVersion?: number;
  upgradedFromOlderFormat?: boolean;
  viewState?: OcrProjectViewState | null;
}

export type OcrProjectOpenResult = OcrProjectOpenOpened | OcrProjectPasswordPrompt;

/* ------------------------------------------------------------------------ */
/* feature 026 — Manual OCR Folder/ZIP Import & Companion FBD (apiMinor 24) */
/* ------------------------------------------------------------------------ */

export interface OcrProjectCreateEmptyResult {
  sessionId: string;
  docId: string;
  document: Document & LoadReport;
  project: OcrProjectDocument;
}

export interface OcrImportPdfMetadata {
  title: string;
  author: string;
  subject: string;
  keywords: string;
  lang: string;
}

export interface OcrCompanionFbdCandidate {
  kind: 'file' | 'zipEntry';
  path: string;
  entry: string | null;
  name: string;
}

export interface OcrImportCandidate {
  id: string;
  kind: 'image' | 'pdf';
  sourceKind: 'file' | 'zipEntry';
  path: string;
  entry: string | null;
  name: string;
  relativePath: string;
  extension: 'PNG' | 'JPEG' | 'TIFF' | 'WEBP' | 'BMP' | 'PDF' | string;
  mtimeMs: number | null;
  sizeBytes: number;
  pageCount: number | null;
  pdfMetadata: OcrImportPdfMetadata | null;
  needsPassword: boolean;
  wrongPassword: boolean;
  ownerPassword: boolean;
}

export interface OcrImportScanResult {
  sourceKind: 'folder' | 'zip' | 'files';
  sourcePath: string;
  sourceLabel: string;
  suggestedProjectName: string;
  items: OcrImportCandidate[];
  skippedCount: number;
  gifRejectedName: string | null;
  companionFbd: OcrCompanionFbdCandidate | null;
}

export interface OcrBatchInsertItem {
  kind: 'file' | 'zipEntry';
  path: string;
  entry?: string | null;
  displayName: string;
  password?: string;
}

export interface OcrBatchSkippedError {
  name: string;
  reason: string;
}

export interface OcrBatchInsertResult {
  inserted: boolean;
  insertedPages: OcrLogicalPage[];
  project: OcrProjectDocument | null;
  skippedErrors: OcrBatchSkippedError[];
}

export interface OcrApplyDescriptionSourceResult {
  ok: boolean;
  document?: Document & LoadReport;
  project?: OcrProjectDocument;
  error?: string;
}

/* ------------------------------------------------------------------------ */
/* feature 022 — FBD ZIP Package Mode (contracts/rpc-api.md)                */
/* ------------------------------------------------------------------------ */

export type StartupMode = 'fb2' | 'package';

export type PackageFileRejectReason =
  | 'notFound'
  | 'notFile'
  | 'unreadable'
  | 'forbiddenFb2'
  | 'forbiddenFbd'
  | 'forbiddenArchive'
  | 'duplicateStem';

export type PackageArchiveErrorReason =
  | 'notZip'
  | 'damaged'
  | 'encrypted'
  | 'multiVolume'
  | 'noFbd'
  | 'noPayload'
  | 'duplicateStem'
  | 'fbdParseError'
  | 'fbdNotFictionBook';

export type PackageSaveErrorReason =
  'emptyPackage' | 'sourceMissing' | 'sourceUnreadable' | 'ioError';

export interface PackageEntryDto {
  entryId: string;
  docId: string;
  fileName: string;
  stem: string;
  extension: string;
  size: number;
  originatedFromZip: boolean;
  hadFbd: boolean;
  droppedExtraImages: number;
  document: Document;
}

export interface PackageRejectedFileDto {
  path: string;
  fileName: string;
  reason: PackageFileRejectReason;
  conflictWith?: string;
}

export interface PackageOpenResult {
  packageId: string;
  path: string;
  entries: PackageEntryDto[];
  preservedEntryCount: number;
}

export interface PackageAddFilesResult {
  added: PackageEntryDto[];
  rejected: PackageRejectedFileDto[];
}

export interface PackageSaveEntryInput {
  entryId: string;
  document: Document;
}

export interface PackageSaveParams {
  packageId: string;
  path: string;
  entries: PackageSaveEntryInput[];
  force?: boolean;
}

export interface PackageEntryValidationSummary {
  entryId: string;
  fileName: string;
  errorCount: number;
  warningCount: number;
  validation: ValidationReport;
}

export interface PackageSaveResult {
  needsConfirmation?: boolean;
  path: string;
  totalErrorCount: number;
  entryValidations: PackageEntryValidationSummary[];
  updatedBinaries?: Record<string, BinaryMeta[]>;
  updatedCoverHrefs?: Record<string, string>;
}

/* ------------------------------------------------------------------------ */
/* feature 021 — Maxima Library Lookup Service v2 (contracts/rpc-api.md)    */
/* ------------------------------------------------------------------------ */

export type MaximaPersonRole =
  | 'author'
  | 'translator'
  | 'illustrator'
  | 'editor'
  | 'compiler'
  | 'designer'
  | 'commentator'
  | 'abouttheauthor';

export interface MaximaLibrarySettings {
  enabled: boolean;
  domain: string;
  verifiedFingerprint: string;
}

export interface MaximaLookupStatusResult {
  enabled: boolean;
  domain: string;
  hasToken: boolean;
  tokenReadable: boolean;
  verified: boolean;
  tokenPageUrl: string;
}

export interface MaximaLookupTestParams {
  domain: string;
  token?: string;
  useStoredToken?: boolean;
}

export interface MaximaLookupTestOutcome {
  ok: boolean;
  code: string;
  message: string;
  verifiedFingerprint?: string;
  retryAfterSeconds?: number;
  normalizedDomain?: string;
}

export interface MaximaLookupSaveConfigParams {
  enabled: boolean;
  domain: string;
  token?: string;
  useStoredToken?: boolean;
  clearToken?: boolean;
}

export interface MaximaLookupSaveConfigResult {
  settings: Settings;
  status: MaximaLookupStatusResult;
}

export interface MaximaPersonNameFragment {
  lastName: string;
  firstName: string;
  middleName: string;
}

export type MaximaPersonMatchedRole = MaximaPersonRole | 'none';

export type MaximaLookupSearchParams =
  | {
      kind: 'person';
      role: MaximaPersonRole;
      lastName: string;
      firstName: string;
      middleName?: string;
      /** Requests Lookup Service v2 role-prioritized grouping (`apiMinor` 27). */
      groupByRole?: boolean;
      page: number;
      pageSize?: number;
    }
  | {
      kind: 'authorSeries';
      seriesName: string;
      narrow: 'all' | 'authors' | 'makers';
      parentSeriesId?: number;
      excludedSeriesId?: number;
      authorIds?: number[];
      authorNames?: MaximaPersonNameFragment[];
      makerIds?: number[];
      makerNames?: MaximaPersonNameFragment[];
      page: number;
      pageSize?: number;
    }
  | {
      kind: 'publisher';
      publisherName: string;
      page: number;
      pageSize?: number;
    }
  | {
      kind: 'publisherSeries';
      seriesName: string;
      publisherIds?: number[];
      publisherNames?: string[];
      restrict?: boolean;
      page: number;
      pageSize?: number;
    };

export interface MaximaPersonItem {
  id: number;
  lastName: string;
  firstName: string;
  middleName: string;
  fullName: string;
  url: string;
  /** Optional plain-text catalog disambiguation note (`apiMinor` 28; display-only in dropdown). */
  shortDescription?: string;
  /** Role section under which this person matched when `groupByRole: true` (`apiMinor` 27). */
  matchedRole?: MaximaPersonMatchedRole | (string & {});
  /** True when the entry matched the requested primary role; false for secondary/none sections. */
  isPrimaryRole?: boolean;
}

export interface MaximaSeriesAncestor {
  id: number;
  name: string;
  url?: string;
}

export interface MaximaSeriesDisambiguationAuthor {
  id: number;
  lastName: string;
  firstName: string;
  middleName: string;
  displayName: string;
  /** Optional plain-text catalog disambiguation note (`apiMinor` 29; display-only in dropdown). */
  shortDescription?: string;
  url?: string;
}

export interface MaximaAuthorSeriesItem {
  id: number;
  name: string;
  authors: boolean;
  makers: boolean;
  url: string;
  parent?: { id: number; name: string };
  /** True when two or more live author series share the same normalized name catalog-wide (`apiMinor` 29). */
  isDuplicateName?: boolean;
  /** False when the series and live descendant sub-series hold zero visible books (`apiMinor` 29). */
  hasBooks?: boolean;
  /** Full live ancestor chain in strict root -> ... -> immediate parent order (`apiMinor` 29). */
  ancestors?: MaximaSeriesAncestor[];
  /** Up to 3 alphabetically ordered live authors for populated duplicate series (`apiMinor` 29). */
  seriesAuthors?: MaximaSeriesDisambiguationAuthor[];
  /** Total distinct live authors for this series (`apiMinor` 29). */
  totalAuthorCount?: number;
}

export interface MaximaPublisherItem {
  id: number;
  name: string;
  /** Optional plain-text catalog disambiguation note (`apiMinor` 29; display-only in dropdown). */
  shortDescription?: string;
  bookCount: number;
  url: string;
}

export interface MaximaLinkedPublisher {
  id: number;
  name: string;
  /** Optional plain-text catalog disambiguation note (`apiMinor` 29; display-only in dropdown). */
  shortDescription?: string;
  url?: string;
}

export interface MaximaPublisherSeriesItem {
  id: number;
  name: string;
  publishers: MaximaLinkedPublisher[];
  /** True when the series carries an explicit unset-publisher marker (`apiMinor` 29). */
  unset?: boolean;
  text: string;
  linked: boolean;
  nameMatch: boolean;
  /** True when two or more live publisher series share the same normalized name catalog-wide (`apiMinor` 29). */
  isDuplicateName?: boolean;
  /** False when the publisher series holds zero visible books (`apiMinor` 29). */
  hasBooks?: boolean;
  url: string;
}

export type MaximaLookupSearchItem =
  MaximaPersonItem | MaximaAuthorSeriesItem | MaximaPublisherItem | MaximaPublisherSeriesItem;

export type MaximaLookupSearchResult<T = MaximaLookupSearchItem> =
  | {
      ok: true;
      page: number;
      hasMore: boolean;
      /** Exact total matching catalog records across all pages (`apiMinor` 29; omitted on older v2 servers). */
      total?: number;
      /** Exact total pages computed against MFBE's display `pageSize` (`apiMinor` 29; omitted on older v2 servers). */
      totalPages?: number;
      items: T[];
    }
  | {
      ok: false;
      code: string;
      message: string;
      retryAfterSeconds?: number;
    };

export type MaximaLookupExistsParams =
  | {
      kind: 'person';
      role: MaximaPersonRole;
      lastName: string;
      firstName: string;
      middleName: string;
    }
  | {
      kind: 'authorSeries';
      seriesName: string;
      parentSeriesId?: number;
    }
  | {
      kind: 'publisher';
      publisherName: string;
    }
  | {
      kind: 'publisherSeries';
      seriesName: string;
      publisherIds?: number[];
      publisherNames?: string[];
      restrict?: boolean;
    };

export type MaximaLookupExistsResult =
  | { ok: true; kind: 'person' | 'authorSeries'; matchedIds: number[] }
  | { ok: true; kind: 'publisher'; items: MaximaPublisherItem[] }
  | { ok: true; kind: 'publisherSeries'; items: MaximaPublisherSeriesItem[] }
  | { ok: false; code: string; message: string; retryAfterSeconds?: number };

/** Persistent copy of global export format settings stored in `<Config>/batch-converter.json`. */
export interface BatchPersistedExportSettings {
  pdf?: NonNullable<Settings['pdf']>;
  txt?: NonNullable<Settings['txt']>;
  mobi?: NonNullable<Settings['mobi']>;
  markdown?: NonNullable<Settings['markdown']>;
  docx?: NonNullable<Settings['docx']>;
  [section: string]: Record<string, unknown> | undefined;
}

/** Persistent Batch Converter configuration stored in `<Config>/batch-converter.json`. */
export interface BatchPersistedSettings {
  schemaVersion?: number;
  direction: 'fb2ToExport' | 'importToFb2';
  exportFormat: 'epub' | 'mobi' | 'pdf' | 'txt' | 'markdown' | 'docx';
  importAll: boolean;
  importFormats: Record<'epub' | 'mobi' | 'pdf' | 'txt' | 'markdown' | 'docx', boolean>;
  sourceDir: string;
  destinationDir: string;
  includeSubfolders: boolean;
  keepTree: boolean;
  inPlace: boolean;
  fixBroken: boolean;
  overwrite: boolean;
  parallel?: boolean;
  workerCount?: number;
  /** Feature 020: independent persistent Batch Converter PDF OCR settings. */
  pdfUseOcr?: boolean;
  ocrAutoDetect?: boolean;
  ocrLanguages?: string[];
  /** Custom output filename pattern & transliteration settings (shared by both tabs). */
  namingMode?: 'source' | 'custom';
  namingPattern?: string;
  namingTransliteration?: 'auto' | 'none' | 'transliterate';
  zipOverrides: Record<string, boolean>;
  exportSettings: BatchPersistedExportSettings;
  [extra: string]: unknown;
}

export type RpcMethodName = keyof RpcMethods;
export type RpcParams<M extends RpcMethodName> = RpcMethods[M]['params'];
export type RpcResult<M extends RpcMethodName> = RpcMethods[M]['result'];

/* ------------------------------------------------------------------------ */
/* Notifications (rpc-api.md §4)                                            */
/* ------------------------------------------------------------------------ */

/** Feature 008 (rpc-api.md §1, data-model §3): a book request relayed between copies. */
export interface OpenRequest {
  requestId: string;
  paths: string[];
  origin: 'outside' | 'startup';
  target: 'ask' | 'untouched';
  kind: 'open' | 'activate';
}

/** Feature 008 (data-model §2): one copy's record in `<Data>/copies/<n>.json`. */
export interface CopyRecord {
  schema: 1;
  slot: number;
  pid: number;
  host: string;
  startedAt: string;
  lastActiveAt: string;
  heartbeatAt: string;
  state: 'ready' | 'busy' | 'restarting';
  untouched: boolean;
  book: { path: string; fileId: string } | null;
  window: { x: number; y: number; w: number; h: number; maximized: boolean } | null;
  live: boolean;
}

export interface RpcNotifications {
  'doc.changedOnDisk': { docId: string; path: string; mtime: string };
  'job.progress': JobProgress;
  'job.done': { jobId: string; result?: unknown };
  'job.failed': { jobId: string; error: RpcErrorObject };
  'resources.changed': { what: 'genres' | 'scripts' | 'dictionaries' | 'aiServices' };
  'app.openPaths': { paths: string[] };
  /** A book request relayed from another start of the editor (feature 008, rpc-api.md §1). */
  'app.openRequest': OpenRequest;
  /** This copy was brought forward for an activation request (feature 008). */
  'app.activated': { path?: string };
  'settings.changed': { settings: Settings };
  /** The shell was asked to close its window; the UI runs its quit flow (feature 003). */
  'app.closeRequested': Record<string, never>;
}

export type RpcNotificationName = keyof RpcNotifications;
