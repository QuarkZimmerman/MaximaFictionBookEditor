# Changelog

All notable changes to Maxima Fiction Book Editor. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## 0.0.20 - unreleased

### In short

- Independent pane scrolling, mouse-wheel, and keyboard/Tab navigation in Built-in Help

### Fixed

- **Built-in Help Dialog Scrolling & Keyboard Navigation**: constrained `.mfbe-dialog-content` and the 3-pane help grid inside the Help dialog so Categories, Topics, and Topic Content each scroll independently with visible theme-aware scrollbars and mouse-wheel support whenever content overflows, reset topic content scroll to top on topic change, replaced item-by-item `Tab` stepping with roving-tabindex pane-to-pane `Tab`/`Shift+Tab` navigation (`Search` -> `Categories` -> `Topics` -> `Topic Content` -> `Related Topics` -> `Close`), and added full keyboard navigation (`ArrowUp`/`ArrowDown`/`PageUp`/`PageDown`/`Home`/`End`, `Space`/`Shift+Space` in content, `ArrowLeft`/`ArrowRight` across panes and related topic links).

## 0.0.19 - 2026-12-30

### In short

- Editable Settings comboboxes for fonts (with local system fonts) and AI models
- Cross-platform OS file drag-and-drop opening in Chrome-style desktop builds
- Explicit user-confirmed in-app self-update on writable Linux AppImages
- Unobstructed OCR canvas overlays, hover/toggle clean-scan view, and full-width localized dropdowns
- Automatic OCR bullet recognition, Titles/Subtitles, semantic roles, and Bold/Italic/Sup/Sub
- Schema v4 OCR projects with Word-style Verification Pane and Font Training style calibration
- Maxima Library Lookup v2 role grouping, notes, series disambiguation, and Page X of Y paging

### Added

- **Editable Settings Comboboxes & Local System Fonts** (Issue #24): replaced native `<datalist>` inputs for *Body font*, *Source (XML) font*, and *AI -> Custom service -> Model* with a custom accessible editable combobox (`EditableCombobox`) featuring a dropdown toggle button that opens the full list without clearing the current text, instant substring filtering, keyboard navigation, and a clear (`×`) button; font dropdowns combine curated defaults with locally installed system fonts (deduplicated and sorted), changing Custom AI endpoint address or API key clears stale model lists (and clears unsupported selected models after *Fetch models*), and *Settings -> OCR* displays the resolved default OCR folder path in a read-only selectable input.
- **Explicit In-App Linux AppImage Self-Update** (Issue #25):
  - `app.latestRelease` parses matching-architecture `.AppImage` and `SHA256SUMS` assets from the existing single read-only GitHub Releases API request (zero additional network requests at startup or idle).
  - Writable Linux AppImage installs show a 3-button prompt (**Update Now** / **Open Release Page** / **Later**) in both *Help -> Check for new version* and scheduled startup checks; read-only locations explain why in-place update is unavailable and offer **Open Release Page**.
  - Clicking **Update Now** runs the unsaved-changes guard across FB2, FBD Package, and Manual OCR modes first, streams `SHA256SUMS` and the `.AppImage` strictly over HTTPS with modal progress and Cancel, verifies SHA-256, sets executable mode `0755`, atomically replaces the exact resolved `$APPIMAGE` file (preserving symlinks and `.home` portable directories), cleans up temporary files on any failure or cancel, and relaunches reopening the saved book or OCR project.
- **Native OCR Structure, Bullet (`•`), Inline Formatting & Font Style Calibration** (Issue #26):
  - **Automatic List Bullet (`•`) Recognition**: detects leading solid circular and square bullet glyphs before Tesseract runs, masks them so Tesseract recognizes the first word cleanly, and prepends `• ` in both Automatic PDF OCR and Manual OCR; Font Training validation explains that stock packs lack `•` and bullets are handled automatically.
  - **Semantic Block Roles, Unified `Note` Role & Auto-Detected Titles/Subtitles**: extended Manual OCR `Text` areas from a single *Section Title* checkbox to 9 semantic block roles (`Body`, `Title (Level 1)`, `Title (Level 2)`, `Title (Level 3)`, `Subtitle`, `Cite`, `Epigraph`, `Poem`, `Note`), unifying the separate `Notes` area type into a `Note` role on `Text` areas (retaining amber canvas styling, `<body name="notes">` FB2 assembly with footnote linking, and automatic migration of legacy `.fb2ocr` projects and Area Templates) selectable from the Selected Area Inspector, Verification Pane, area context menu, and AI Assistant (`set_semantic_role`), with conservative automatic Title/Subtitle classification during *Auto-Analyze Layout…* (toggled via *Settings -> OCR -> Auto-detect titles and subtitles* or per-run in the Auto-Analyze Scope dialog).
  - **Geometric Italic, Bold, Superscript & Subscript Detection**: detects Bold, Italic, Superscript, and Subscript natively from scan geometry (and from Poppler PDF text layers) in both Automatic PDF OCR and Manual OCR, with strict punctuation and Latin/Cyrillic descender exclusion and independent toggles in *Settings -> OCR* (*Auto-detect italic and bold formatting*, *Auto-detect superscript and subscript*).
  - **Word-Style Rich Verification Pane & Font Training Calibration**: upgraded Verification Pane area cards and Font Training sample lines to a lightweight 4-mark ProseMirror inline editor with Word-style **B** (`Ctrl+B`), **I** (`Ctrl+I`), **x²**, and **x₂** buttons (mutually exclusive `sup`/`sub`, Undo/Redo, `Edited` protection on style-only changes, preserved spellcheck and uncertain-word highlights, whole-line toggle when selection is empty in Font Training), computing per-font style calibration metrics displayed in the Before-vs-After review.
  - **`.fb2ocr` Schema v4 & Rich FB2 2.1 Assembly**: persists semantic roles, inline style spans, and per-font style calibration in `.fb2ocr` v4 (upgrading v1–v3 seamlessly and rejecting v5+ cleanly); *Generate FB2…* emits schema-valid nested `<section><title>`, `<subtitle>`, `<cite>`, `<epigraph>` (with safe mid-section fallback to `<cite>` + warning), `<poem><stanza><v>`, and nested `<strong>`/`<emphasis>`/`<sup>`/`<sub>`, plus a *Link superscript footnote numbers* option (`Settings -> ocrEditor.linkSuperscriptNotes`). `File -> Export` remains strictly disabled in Manual OCR mode.
- **Maxima Library Lookup v2 Role Grouping, Disambiguation Hints, Normalized Search & Uniform Pagination**:
  - **Role-Grouped Person Autocomplete & Short Descriptions**: requests role-prioritized grouping (`groupByRole: true`) across all eight Title info contributor roles (Authors, Translators, and Other persons), showing primary-role matches first followed by dimmed localized secondary role sections (*Authors* first for non-Author roles, *No role yet* at the bottom), with optional catalog short descriptions rendered dimmed in round brackets right after each person's name inside the dropdown only (never written into form fields, confirmed rows, or FB2 files), keyboard navigation skipping dividers, and continuous person-row pagination.
  - **Publisher Short Descriptions & Series Disambiguation Hints**: displays optional publisher short descriptions dimmed inline in both Publisher search and exact-name blur disambiguation (dropdown-only); upgrades Author Series autocomplete across all three tabs (`All`, `Authors' series`, `Makers' series`) and nested sequences with one unified dimmed bracketed hint combining localized `0 books` markers, up to 3 clickable series authors (with `[note]` and localized `and N more`), and clickable `Subseries in Root → … → Parent` full ancestor chains (with legacy immediate-parent fallback); upgrades Publisher Series autocomplete and blur disambiguation with clickable formally linked publishers (`[note]` in duplicate brackets, `(note)` in non-duplicate `Publisher:` / `Издательство:` / `Видавництво:` tails), non-clickable trailing `?` on unlinked legacy text, explicit `unset` suppression, localized `0 books` markers, and omitted redundant tails on duplicates.
  - **Normalized Search Order Preservation & Uniform `Page X of Y` Pagination**: forwards punctuation-, dash-, quote-, space-, and `е`/`ё`-variant queries verbatim to preserve Lookup v2's 4-tier match-quality ranking while keeping blur validation strictly exact; computes exact `totalPages` and `hasMore` against MFBE's 30-item page size across all four entity dropdowns (`Persons`, `Author Series`, `Publisher`, `Publisher Series`), showing compact localized `Page X of Y` with disabled boundary buttons only when results span multiple pages (eliminating phantom `Next` buttons on exact page-size multiples, hiding the pager on single-page/empty/blur lists while keeping `Close` visible, and falling back cleanly to `Page X` on older Lookup v2 servers).

### Fixed

- **Desktop OS File Drag-and-Drop in Chrome-Style CEF Builds** (Issue #25): intercepted local `file://` navigation requests (`OnOpenURLFromTab` / `OnBeforeBrowse`) in `mfbe_client` using a dedicated percent-decoding URI parser (handling spaces, Cyrillic UTF-8, `#`, `?`, and Windows drive letters) so dropping `.fb2`, `.fbd`, `.fb2ocr`, `.xml`, and `.zip` files opens them cleanly on Windows, Linux, and macOS while preserving in-editor image drag-and-drop and blocking browser navigation on unsupported files.
- **Unobstructed Manual OCR Canvas Overlays, Area Ordering & Localized Dropdown Widths** (Issue #26): moved OCR area badges outside above each box (with top-edge fallback), limited unselected areas to a compact `#order` chip, expanded area borders slightly outward so edge letters stay unobstructed, prevented overlapping between content areas (`Text`/`Image`) during draw/move/resize while keeping `Ignored` overlay masking enabled, cleared labels and shading on hover while keeping area borders visible, added *OCR -> Hide Area Labels & Fill (H)* (`ocr.toggleAreaOverlays`), ensured *Auto-Analyze Layout* opens its options dialog (headers/footers, titles/subtitles, italic/bold, sup/sub, and enabled languages) from both toolbar/menu and *Pages* right-click, replaced threshold-based layout sorting with strict band-and-column reading order (and inserted un-ignored areas into their spatial reading-order slot), distinguished empty OCR results from unrecognized areas in the Verification Pane, automatically scrolled selected area cards into view inside Recognized Text when clicking areas on the page, made double-clicking a page in *Pages* reopen *Page* view, and fixed narrow `<select>` dropdowns clipping Russian and Ukrainian labels in OCR and Font Training dialogs.

## 0.0.18 - 2026-12-26

### In short

- Interactive OCR font training (full book and per-area additive) with bundled tessdata_best packs
- Multi-language OCR areas and Project Default OCR Languages (combining packs and trained fonts)
- Export and install trained fonts for reuse across books in other projects
- Actionable offline prompts for missing, disabled, and external fast-only OCR language packs
- Extended Scan Cleanup filters plus Global and Per-Project OCR word lists and substitution rules
- Offline trilingual Help (F1 / Help Contents) with compact AI Help lookup and CI coverage checks
- Context-scoped AI Assistant for Manual OCR workflows, deferred Font Training, and Batch Conversion
- Reorganized File -> New, OCR submenus, OCR Training menu, unified Cover-as-Image, and v3 schema

### Added

- **Bundled High-Accuracy `tessdata_best` Language Packs**: upgraded all 10 bundled starter OCR
  language packs (`eng`, `rus`, `ukr`, `deu`, `fra`, `spa`, `ita`, `por`, `pol`, `bel`) from
  `tessdata_fast` to pinned official `tessdata_best` models so higher recognition accuracy and
  custom font training work immediately out of the box without extra downloads.
- **Interactive Multi-Iteration OCR Font Training** (feature 027) adds a dedicated top-level
  *OCR Training* menu in Manual OCR mode (hidden in FB2 and Package modes) plus per-area additive
  *Train Font…* actions on the area inspector, area context menu, and Verification Pane cards,
  backed by Tesseract 5.5.6's offline LSTM fine-tuning engine (`mfbe-pdf-reader --train-font`):
  - **Editable Font Combobox & Smart Defaults**: preselects the area's or most recently trained
    project font (or pre-fills an editable auto-generated name on projects with no fonts yet),
    infers the base language(s) from the area's explicit/detected language or book/Settings
    languages via always-visible searchable language pickers, creates typed new fonts automatically
    after confirmation when starting training, and lets users designate one **Project Default**
    trained font per base language (substituting only its own base language inside `Auto` without
    dropping other enabled OCR languages or modifying already-recognized area text).
  - **Full Book, Per-Area Isolated, & Multi-Language Font Training**: open *OCR Training -> Train
    Custom Font…* to train a book-wide custom font across pages/areas (`10` lines minimum, `30+`
    recommended), or launch *Train Font…* on a specific text area to refine strictly that area's
    extracted lines from as few as `1` line (with a gentle step budget below `10` lines and Project
    Default unchecked by default in per-area mode); adjust or add manual line crops, transcribe or
    correct lines (editing a line auto-confirms it immediately, with *Confirm All* and `Enter` to
    advance), and train up to 4 languages/fonts in a single coordinated multi-pass run (with live
    cross-script detection, `+ Add language` / one-click multi-font prompting, per-font
    Before-vs-After review cards, and combined area language assignment on apply).
  - **Multi-Language Areas & Project Default OCR Languages**: combine up to 4 installed language
    packs and/or trained project fonts on a single text/notes area via *Multiple languages…* in the
    area language picker, context menu, and Verification Pane (e.g., `rus + eng` or
    `Russian Font 1 + eng` for Cyrillic books with Roman numerals or foreign phrases — no need to
    split mixed-script lines into separate areas), and set a project-wide default language or
    combination via *OCR -> Recognition -> Project OCR Languages…* or the OCR toolbar button
    inherited by all `Auto` areas (persisted in `.fb2ocr` v3, with Global word lists and
    substitution rules merged across all component languages).
  - **Verification Pane & Pages Sidebar Polish**: change any text/notes area's OCR language or
    project font directly from an inline theme-aware selector on each Verification Pane card, rename
    the left sidebar from *PDF Pages* to *Pages* to cover image/folder/ZIP imports, and select only
    the first newly inserted page when adding pages rather than highlighting all imported pages.
  - **Responsive Training Progress & Before/After Validation**: displays a CPU-only duration notice
    with *Quick* (`150`), *Standard* (`350`), and *Thorough* (`600`) presets, streams live
    `Step X / Y (%)`, elapsed time, ETA, and Character Error Rate (CER) on a held-out evaluation
    split, supports *Stop & Keep Best So Far* and immediate *Cancel* (`< 5 s`), presents a
    Before-vs-After validation table (with degradation warnings) before applying, supports
    in-session Undo/Redo of applied iterations, and saves full-precision trainable `.traineddata`
    models plus line snapshots inside `.fb2ocr` schema v3 so users can refine fonts across multiple
    iterations after reopening a project.
  - **Export & Cross-Book Reuse**: export any trained project font to a standalone
    `<base>_<name>.traineddata` file or install it directly into the configured user/custom OCR
    folder (with overwrite confirmation, automatic catalog refresh, auto-enable in *Settings ->
    OCR*, and `<base>_*` FB2 language/script inheritance) for immediate recognition and further
    training in other books.
- **Actionable Missing, Disabled, and Fast-Only Language Pack Prompts**:
  - *Settings -> OCR* and the bundled OCR documentation now point to `tessdata_best`
    (https://github.com/tesseract-ocr/tessdata_best), display per-pack capability badges
    (trainable high-accuracy vs compact fast-only vs legacy), and include a live **Refresh**
    button.
  - Manual OCR area language pickers list installed packs alongside a separated *Not installed*
    section of standard Tesseract languages; selecting or recognizing an uninstalled, disabled, or
    fast-only pack opens an actionable dialog with a clickable `tessdata_best` link, **Import
    `.traineddata`…** (validating and atomically copying into the user/custom OCR folder), **Open
    OCR Folder**, **Re-check**, one-click **Enable**, and `Auto`-mode **Continue with enabled
    languages**. Batch recognition prompts at most once per language per run, opening saved
    projects with missing/disabled packs stays non-modal with amber warning badges, and Automatic
    PDF OCR import remains strictly silent and unattended.
- **Zero-Training OCR Accuracy Helpers**:
  - **Extended Scan Cleanup Filters**: adds non-destructive Sauvola **Adaptive Binarization**,
    **Threshold** (`-50..+50`), and discrete **Stroke Weight** (`-2..+2` thin/thicken) controls
    with live preview, Apply to Scope, and Reset in Manual OCR mode.
  - **Global & Per-Project OCR Word Lists and PCRE2 Substitution Rules**: manage book-specific
    vocabularies (passed to Tesseract at init time via `user_words_file`) and ordered plain-text or
    backtracking-bounded PCRE2 10.50 Unicode regex post-OCR substitution rules in *OCR Training ->
    Project / Global Word List and Substitution Rules…* with optional language scoping on Global
    entries, Project-overrides-Global precedence, per-rule suppression, live *Test rules* preview,
    Verification Pane right-click quick-add shortcuts, and *Apply Substitution Rules to Unedited
    Areas* preserving manually edited text.
- **Maxima Library TXT Metadata Recognition**: TXT import now recognizes Maxima Library exports
  (`Made with Maxima Library ...`) in addition to Maxima Fiction Book Editor exports so book
  metadata, annotations, and note blocks round-trip cleanly from the website.
- **Built-in Offline Trilingual Help & AI-Assisted Help** (feature 028):
  - Adds *Help -> Help Contents…* (`F1`) backed by a bundled offline 45-topic knowledge base
    across 10 categories in English, Russian, and Ukrainian (each topic explaining *What it is*,
    *How to use it*, *Options*, and *Tips* within a strict `4 KB` chunk budget), working fully
    offline even when the AI Assistant is set to *Disabled*.
  - Gives the AI Assistant compact, bounded `search_help` and `read_help_topic` tools in every
    context so it can answer "what is this?" and "how do I do X?" questions accurately without
    dumping full documentation into the prompt, guarded in CI against command/settings drift by
    `tools/help-check.mjs`.
- **Context-Scoped AI Assistant for Manual OCR, Font Training, and Batch Conversion** (feature 028):
  - **Strict Context Isolation & Deferred Tool Groups**: isolates MCP tool catalogues across
    **FB2 Editing**, **FBD ZIP Package**, **Manual OCR**, and **Batch Conversion** contexts
    (`CATALOGUE_VERSION = 4`), keeps specialized groups (`tables` when a book has no tables,
    `scripts` in FB2, and `font_training` in Manual OCR) deferred until activated on demand via
    `enable_tool_group` (auto-activating `font_training` when the Font Training dialog opens),
    and uses reusable inline in-chat **Action Proposal Cards** to confirm heavy, global,
    destructive, or disk-affecting actions.
  - **AI-Assisted Manual OCR Workflows**: adds 9 non-geometry Manual OCR tools covering project
    status, paginated page lists, uncertain-word inspection, page rotation/deskew/cleanup/roles,
    area metadata/reordering/templates (preserving existing recognized text), single- and
    confirmed multi-page layout analysis and recognition with missing/disabled pack diagnostics,
    regex-validated Project and Global OCR accuracy rules, and confirmed FB2 assembly, with
    single-request Undo grouping and zero scan-image/PDF/OS-path transmission.
  - **AI-Assisted OCR Font Training**: adds 5 deferred Font Training tools to inspect project
    fonts and `best`-vs-`fast` base packs, review line datasets (flagging unsupported script
    characters), collect/edit/validate training lines, manage fonts, and launch the interactive
    *Train Custom Book Font* dialog (progress + visual Before/After Keep/Discard) after in-chat
    confirmation, returning compact text-only summaries.
  - **AI-Assisted Batch Conversion**: adds a **Workspace | Batch Conversion** context switcher
    (with isolated in-memory chat threads) to the AI panel and 5 privacy-safe Batch tools
    (`get_batch_config`, `update_batch_config`, `request_batch_folder_selection` via native folder
    picker exposing leaf folder names only, `propose_batch_run` launching the strictly modal
    *Tools -> Batch Converter…* dialog, and bounded grouped `get_batch_report` summaries) without
    ever transmitting raw OS filesystem paths.

### Changed

- **Reorganized `File -> New`, `OCR`, and `OCR Training` Menus**: grouped *FB2 Document*,
  *Package*, and *Manual OCR Project…* into a `File -> New` submenu, organized the Manual OCR
  *OCR* menu into logical submenus (*Drawing Tools*, *Recognition*, *Areas and Templates*, *Page
  Transforms*, *Pages*), and titled the training menu *OCR Training*.
- **Unified Cover-as-Image & Clearer Cleanup Controls**: setting a page as Cover now creates a
  full-page Image area marked as Cover (preserving *Mark Entire Page as Image* for non-cover
  pages while hiding it on Cover pages), removes the redundant *Apply cleanup* toggle from Covers,
  and clarifies Scan Cleanup tooltips on non-cover illustrations.
- **Geometry-Only Area Templates**: Area Templates now save and apply area rectangles and types
  (`Text`, `Notes`, `Image`, `Ignored`) only — ignoring legacy `language`, `sectionTitle`, and
  `applyPageCleanup` metadata on load and creating applied text/notes areas as `Auto`.
- **`.fb2ocr` Schema v3 with Backward-Compatible v2 Upgrade**: upgraded the `.fb2ocr` archive
  schema to v3 (storing trained models with DEFLATE and line PNG snapshots uncompressed with STORE,
  both using CRC-verified raw pass-through on unchanged re-saves). Opening older v2 projects loads
  seamlessly and marks the project modified (Save enabled, no undo entry) so it can be saved in v3;
  opening newer future versions (`> 3`) reports a clear unsupported-version error.
- **Upgraded Third-Party OCR Libraries**: upgraded Tesseract from `5.5.4` to `5.5.6` (with zero-ICU
  `libtesseract_lstm_trainer` linked exclusively into `mfbe-pdf-reader`) and added PCRE2 `10.50`
  (interpreter-only) in `mfbe_core`.

### Fixed

- **Full-Screen EPUB Covers on High-DPI E-Readers**: EPUB export now renders raster covers inside a
  self-contained zero-margin inline SVG wrapper (`preserveAspectRatio="xMidYMid meet"` with
  manifest `properties="svg"` when pixel dimensions are known, falling back to `<img>` without
  `properties="svg"` otherwise) without linking `../style.css`, so smaller covers scale cleanly to
  fill high-DPI screens (such as Kobo Sage) without extra borders or trailing blank pages.

## 0.0.17 - 2026-12-20

### In short

- Interactive Manual OCR Editor mode for scanned PDFs, image folders, and ZIP archives
- Unified Add Pages dialog: folders (with subfolders), ZIPs, images, or PDFs ordered by Name/Date
- Lossless PNG .fb2ocr projects: insert, drag-reorder, replace, extract, copy, delete, .fbd import
- Four color-coded page areas (Text/Section Title, Notes, Image/Full-page Image, Ignored) + Cover
- Docked Verification Pane: Hunspell spellcheck, Recognize All, uncertain words, Embedded switcher
- Scan preprocessing: Rotate, Deskew, physical Split (with area guard), Cut/Crop, Cleanup, Ignore
- Reusable Area Templates Library, OCR Import DPI settings, and clean FB2 2.1 book generation
- Mode-aware 8-tool AI Assistant (hidden when disabled), radio menu bullets, startup version check

### Added

- **Interactive Manual OCR Editor Mode** (feature 025) integrates an offline, FineReader-style
  workspace for converting scanned and mixed PDFs into valid FictionBook 2.1 e-books:
  - *File -> Import -> PDF File...* (with *Use OCR* checked) continues importing clean searchable
    PDFs — even those with embedded raster illustrations — immediately without prompting, and
    pauses once after Pass 1 when at least one full page needs recognition to offer **Automatic
    OCR** (resuming without repeating Pass 1), **Manual OCR**, or **Cancel**. *File -> Import ->
    PDF File (Manual OCR)...* opens any PDF (bare or inside a `.zip` archive) directly in Manual
    OCR mode, while Batch Converter stays strictly unattended.
  - **New Manual OCR Project & Unified Add Pages** (feature 026): *File -> New Manual OCR
    Project...* and the **New Manual OCR** option on the toolbar **New** split button (with its own
    *OCR* icon, available from FB2, Package, and OCR modes without affecting *Settings -> Other ->
    Startup mode*) start a new 0-page Manual OCR project and open the unified **Add Pages** dialog
    (also accessible via the **Add Pages...** toolbar button, *OCR -> Add Pages...*, and sidebar
    *Insert Pages Before/After...*):
    - Single-source picker inside one dialog: **Choose Folder...** (top-level by default with a
      live **Include subfolders** checkbox), **Choose ZIP Archive...** (always recursive, skipping
      unsafe paths/symlinks and rejecting encrypted/corrupt archives cleanly), and **Choose
      Files...** (PNG, JPEG, single- and multi-page TIFF, WebP, BMP, and PDFs with inline page
      counts and inline password prompting; GIF is rejected). Folders and ZIPs collect supported
      image files only, silently ignore OS junk (`.DS_Store`, `Thumbs.db`, `desktop.ini`, `._*`,
      `__MACOSX/`), and display non-blocking skipped-file notices for non-image files.
    - Preview list with natural alphanumeric **Name** (`page_2.png` before `page_10.png`,
      supporting Cyrillic/Ukrainian) and modification **Date** sorting (**Ascending / Descending**,
      missing dates always last; sort order and *Include subfolders* stay sticky within the current
      app session), per-file inclusion checkboxes (**Select All / Deselect All**), and insertion
      placement controls (*At end*, *At beginning*, *Before page N*, *After page N*) when adding to
      an existing project.
    - Cancelling *Add Pages* on a brand-new project stays on a calm empty OCR workspace where
      **Description** metadata is immediately editable (with a *Discard / Cancel* guard if edited
      before leaving), while *Save*, *Save As*, *Generate FB2*, and page-dependent tools remain
      disabled until at least one page is added (via *Add Pages...* or *Paste from Clipboard*).
    - Partial-skip resilience and atomic cancellation: unreadable/corrupt images in a batch are
      skipped with a post-import summary warning while valid pages import as one undoable step
      (undoing the initial import into an empty project cleanly returns to the 0-page empty state;
      cancelling mid-import leaves zero partial pages or scratch files).
    - **Companion `.fbd` & PDF metadata protection**: across Folder, ZIP, File, and *Import PDF
      (Manual OCR)* entry points, case-insensitive same-named `.fbd` descriptors (embedded in ZIPs
      or beside folders/archives/PDFs on disk) prompt the user before populating **Description**,
      and importing a PDF never silently overwrites user-entered Description fields.
  - Dedicated workspace: left virtualized **PDF Pages** thumbnail list replaces the FB2 document
    tree (with multi-select, drag-and-drop reorder, right-click **Ignore Page / Unignore Page**
    dimmed state, **Mark Entire Page as Image**, and **Set Page as Cover**), main tabs show
    **Page** and filtered **Description** (hiding Body, Source, Styles, Binary objects, and FB2
    File info while displaying a live read-only Cover preview, with the **Recognized Text** pane
    toggle pinned on the right side of the view switcher bar), the standard FB2 toolbars are
    replaced by a workflow-ordered **OCR action bar** (*Page*, *Layout*, *Recognition*, and
    primary *Generate FB2...*), while the **Page** view separates recessed pill-track mode switches
    (defaulting to drawing Text on blank pages and disabling actions with nothing to act on),
    tactile push-button actions, flat underline content tabs, a contextual selected-area inspector
    / workflow hint bar, and descriptive tooltips explaining every operation and scope; the
    top-level **OCR** menu appears exclusively in Manual OCR mode.
  - **Page spine & clipboard management** backed by immutable UUID-addressed lossless PNG pages:
    drag-and-drop single or multi-selected pages in **PDF Pages** with a confirmation dialog citing
    moved page numbers, right-click **Reorder** (*Move Up/Down*, *Move to First/Last*, *Move
    Before/After Page...*), **Add Pages...** / **Insert Pages Before/After...** (routing to the
    unified **Add Pages** dialog for folders, ZIP archives, images, and PDFs), **Replace Page
    Image...** (offering to clear or keep existing areas with stale markers), **Extract Page to
    PNG...**, **Delete Page(s)...** (confirming page numbers and any edited text counts, always
    keeping at least one page, with single-step Undo), plus system clipboard actions (**Copy Page
    to Clipboard**, **Insert Page from Clipboard**, and **Copy Area as Image** on any area type).
  - Four semi-transparent color-coded rectangular area types: **Text** (with manual **Section
    Title** flag starting `<section><title>`; otherwise continuous cross-page section flow — never
    one section per page), **Notes** (routed to `<body name="notes">` with marker splitting and
    unambiguous same-page `<a type="note">` linking plus safe unlinked fallback), **Image** (clean
    RGB crop by default with optional per-image Scan Cleanup opt-in, plus one-click **Mark Entire
    Page as Image** with confirmation before clearing existing areas), and **Ignored** (excluded
    from output and masked solid white when overlapping Text/Notes regions). Each Text/Notes area
    supports `Auto` or explicit per-area installed OCR language and explicit `1..K` reading order;
    at most one Image area or full page may be marked as **Cover** (setting a full-page Cover
    confirms before clearing existing areas on that page so full-page covers and areas never
    coexist).
  - Single-area, page-level **Recognize All** (recognizing all unrecognized and stale non-edited
    areas on the active page without touching manually edited text), and scoped **Recognize (OCR)**
    (Current / Selected / All / Range / Odd / Even, skipping Ignored pages and full-page Cover);
    docked collapsible **Verification Pane** (`side` / `bottom` / `hidden`, with compact icon-only
    dock/close controls in the header and a dedicated action strip below) displaying all Text/Notes
    areas on the active page in reading order with low-confidence word highlighting, live Hunspell
    **spell checking** (red wavy underlines and right-click suggestions, *Ignore all*, and *Add to
    dictionary* honoring per-area language and Settings dictionaries), conditional **`Recognized` /
    `Embedded`** underline tabs with read-only embedded PDF preview and **Copy Embedded Text**
    (shown only on pages with embedded PDF text), cross-area/cross-page **Next uncertain word**
    stepping, stale-edit indicators that preserve manual edits, and confirmation before
    re-recognizing user-edited text.
  - **Area Templates Library** stored across projects in `<Config>/ocr-templates.json` (portable
    and installed isolated) via the **Templates Manager** dialog (visual preview, direct bounds
    and property editor, fire-and-forget scoped Apply with Replace/Add, Rename, Delete, Load) and
    scoped **Clear Areas** with edited-text confirmation and single-step Undo.
  - Scan preprocessing across Current / Selected / All / Range / Odd / Even: **Rotate** (90°
    CW/CCW, 180°, Auto-rotate OSD), **Deskew** (Auto-deskew + Manual Straighten `-15°..+15°`),
    physical **Split Page in Two** (Vertical L->R / R->L or Horizontal Top->Bottom with
    auto-gutter detection or interactive **Manual Vertical Cut** / **Manual Horizontal Cut**
    guidelines splitting the page PNG and embedded PDF text layer into two independent UUID pages
    or cropping margins non-destructively; refuses pages with existing areas so area coordinates
    never lose sync, with single-step Undo), **Reset Page Transforms**, offline **Auto-Analyze
    Layout** (defaulting to *All pages* with session-sticky non-persistent scope, optional Ignored
    header/footer detection, and Replace/Skip/Cancel conflict dialog), and non-destructive **Scan
    Cleanup** filters (Background normalization, Despeckle, Brightness, Contrast, Invert).
  - Self-contained **`.fb2ocr`** ZIP64 project format (schema v2: `project.xml` DEFLATE +
    immutable `pages/<uuid>.png` lossless grayscale/RGB PNGs written uncompressed via ZIP `STORE`
    with 64 KiB raw pass-through on re-save + optional `pages/<uuid>.text.json` DEFLATE embedded
    text sidecars) openable via *File -> Open OCR Project...*, *File -> Open*, Recent Files,
    drag-and-drop, and CLI, with OS `.fb2ocr` file associations registered by Windows MSI, Linux
    `.deb`/`.rpm`/AppImage, and macOS `.dmg` installers (portable ZIP registers nothing). Reopening
    a saved `.fb2ocr` project restores the last viewed page, zoom/fit mode, and Verification Pane
    dock via `<Config>/ocr-project-views.json` without modifying or dirtying the project file, and
    **Save** disables cleanly whenever a saved project has no unsaved changes.
  - **Manual OCR import & view settings** (*Tools -> Settings -> OCR*): configures **Manual OCR
    page import resolution** — **Current** (default, preserving native scan DPI from PDFs, falling
    back to 300 DPI for vector pages, and keeping inserted images at native pixel dimensions without
    resampling) or **Fixed DPI** (`100–600` DPI) — and **Default page view** for new PDFs (**Fit
    Page** by default, **Fit Width**, or **100%**).
  - **Generate FB2** prompts to save unsaved `.fb2ocr` edits, guards empty zero-area projects
    (offering *Auto-analyze & recognize all pages*), shows a compact summary dialog with
    persistent cross-page *Rejoin hyphenated words* and *Merge split paragraphs across pages*
    options, reuses recognized/edited text without re-OCR, assembles valid UTF-8 FB2 2.1 in
    memory, and switches cleanly back to normal FB2 editing mode.
  - **AI Assistant** in Manual OCR mode (when enabled in Settings; completely absent with no
    toggle, context menu entries, or placeholder panel when disabled) exposes strictly 8 tools: 5
    Description tools (with coverpage guard) plus `list_ocr_page_areas`, `get_ocr_area_text`, and
    `set_ocr_area_text` supporting multi-area plain-text proofreading with one-step atomic Undo,
    Cancel discard, right-click & inline **Ask AI / Reference in AI** entry points (including
    selected text excerpts), attachable `+ Area` reference chips, quick-action chips (*Proofread
    area*, *Proofread page*, *Fill Description*), and zero image or PDF exposure.

### Changed

- **Menu bar clarity & radio indicators**: completely inapplicable top-level menus (*Add*, *Style*,
  *Scripts*) are now hidden in Manual OCR and Package modes (while *Tools* remains visible for
  Settings and Batch Converter), and mutually exclusive view and tool menu commands (*View ->
  Description / Body / Source / Styles / Page* and OCR tool choices) now display a radio dot (`●`)
  distinct from independent toggle checkmarks (`✓`).
- **Version check default**: *Tools -> Settings -> Other -> Version check* now defaults to *at every
  start* (`everyStart`) for fresh profiles and upgraded settings files without an explicit value
  (previously *once a month*); users can still switch to *once a day*, *once a week*, *once a
  month*, or *never* at any time.

## 0.0.16 - 2026-11-30

### In short

- Unified offline Document export to DOCX and ODT without Microsoft Word or LibreOffice
- Unified offline Document import for DOCX, legacy DOC, ODT, and RTF (bare or inside ZIP archives)
- Reversible DOCX and ODT round-trip restoring full FB2 metadata while preserving external edits
- Settings > Exports and Imports > Document, plus unified Batch Converter Document support
- Configurable TXT export Image placeholders option (None, caption text only, or [Image] placeholder)
- Batch Converter custom output filename patterns with metadata placeholders and transliteration

### Added

- Unified offline Document export (*File -> Export -> Export as Document...*, features 023 & 024)
  writes valid, unencrypted Microsoft Word (`.docx`) or OpenDocument Text (`.odt`, ODF 1.2)
  documents — or `<name>.zip` archives holding uncompressed `<name>.docx` / `<name>.odt` plus
  compressed `<name>.fbd` — without requiring Microsoft Word, LibreOffice, or any external runtime.
  The Save dialog offers two format filters (`*.docx`, `*.odt`), *Page size*, and an independent
  *Save in ZIP archive* checkbox (with an options fallback window when the native dialog omits them,
  plus explicit `.docx`/`.odt` extension override).
- Exported DOCX and ODT documents include centered cover pages (suppressing exact-match duplicate
  leading main-body covers by ID or SHA-256 while preserving distinct frontispieces), title page,
  annotation, pre-populated clickable native Table of Contents (*After title page*, *At the end*, or
  *None*, with zero startup update-fields prompt), centered footer page numbers suppressed on front
  matter, translated FB2 CSS rules with unsupported-rule summary reporting, native footnotes or
  endnotes plus a closing *Notes* section for unreferenced notes, revision history colophon, and
  standard Dublin Core document properties, verified by a hardened pre-write XML/media self-check.
- Unified offline Document import (*File -> Import -> Document File...*) converts bare and
  `.zip`-archived `.docx`, legacy `.doc` (clean-room Word 97–2003, best-effort Word 6.0/95, and
  RTF-disguised `.doc`), `.odt`, and `.rtf` files into clean, schema-valid UTF-8 FB2 2.1 books
  opening directly in Body view, building nested sections strictly from explicit headings and
  outline levels, accepting tracked insertions while omitting and counting tracked deletions and
  comments, converting OMML/MathML equations to readable plain text, preferring paired raster
  fallbacks for SVGs (with offline Chromium rasterization for standalone SVGs), flattening nested
  tables, applying companion `.fbd` metadata (auto-applying sibling `.fbd` on bare foreign documents
  and archive `.fbd` with conflict prompting when differing from an editor-exported DOCX/ODT),
  safely ignoring embedded macros (`vbaProject.bin`, ODT `Basic/`/`Scripts/`, OLE2 `Macros`/`VBA`)
  without execution, and clearly refusing encrypted documents, macro-enabled `.docm`, non-text ODF
  (`.ods`/`.odp`/`.ott`/`.fodt`), pre-Word-6 `.doc`, and content-empty files.
- Reversible DOCX and ODT round-trip embeds versioned SHA-256 content digests and FB2 restoration
  metadata (in a standard OOXML Custom XML Part for `.docx` and `<meta:user-defined>` properties in
  `meta.xml` for `.odt`, chunked at 32 KB when large) so re-importing untouched editor-exported
  files restores complete FB2 `<description>`, `<stylesheet>`, FBD Maker roles, Maxima Library
  identities, skipped covers, notes grouping, and structural hints, while externally edited Word or
  LibreOffice files preserve all user text and image edits alongside saved FB2 metadata.
- *Tools -> Settings -> Exports -> Document* configures *Default format* (`DOCX (.docx)` or
  `ODT (.odt)`), default page size (all 9 portrait sizes shared with PDF), proportional or custom
  margins, curated or custom named font family (default Georgia, without font embedding), text size
  (10–14 pt), Table of Contents placement, footnotes vs endnotes, and *Save in ZIP archive* with
  built-in defaults, per-field *Reset*, *Reset all*, full *Apply* dirty tracking, and per-book
  sticky Save dialog options.
- *Tools -> Settings -> Imports* now lists **Document** alongside PDF, EPUB, Markdown, TXT, and
  MOBI so the import format list matches *Settings -> Exports*.
- *Tools -> Batch Converter...* adds unified unattended Document support in both directions (*From
  FB2 -> Document* bare or ZIP+FBD with batch-only *Export settings...* switching DOCX/ODT and
  parallel Web Worker execution, and *To FB2 <- Document* discovering bare and zipped `.docx`,
  `.doc`, `.odt`, and `.rtf` under one unified *Document* checkbox with automatic FBD pairing and
  warning reporting).
- *Tools -> Batch Converter...* adds **Output file naming** and **Transliteration** controls across
  both *From FB2* and *To FB2* tabs (persisted in `batch-converter.json`): *Keep source file name*
  (default, preserving current behavior with *Transliteration* locked to *Auto*) or *Custom pattern*
  supporting metadata placeholders `%t%` (title), `%a%` (authors), `%s%` (series), `%sn%` (series
  number), `%l%` (language), and `%st%` (subtitle) with *No transliteration* (Unicode) or
  *Transliterate* (Cyrillic/Greek/diacritics to ASCII Latin), automatic cleanup of missing fields
  and empty brackets, live blocking of OS-disallowed characters in the pattern box, and full
  cross-platform filename sanitization.
- *Tools -> Settings -> Exports -> TXT* (and Batch Converter's TXT *Export settings...*) adds an
  **Image placeholders** dropdown controlling how illustrations appear in exported plain text:
  *Always (with [Image] placeholder)* (default), *Only with title or alternative text* (emitting
  plain caption text without brackets or label and omitting untitled images), or *None* (omitting
  regular illustrations cleanly with tidy spacing and skipping image-only paragraphs), while always
  preserving `#ch-...` special character Unicode glyphs and TXT header/notes round-trip.
- *File -> Open* now clearly refuses bare `.docx`/`.doc`/`.odt`/`.rtf` files and document-only
  `.zip` archives pointing to *File -> Import -> Document File...*, while continuing to open `.zip`
  archives pairing any document + `.fbd` seamlessly in FBD ZIP Package mode.
- Validation panel error rows now have a right-click *Copy error* context menu (and `Ctrl+C` /
  `Cmd+C` shortcut) that copies the full issue as a single plain-text line (severity, line, column,
  and message).

### Changed

- Schema validation (`schema.invalid`) now resolves exact 1-based UTF-16 columns for offending XML
  elements and attributes, and navigating to a positioned validation error in Source view places the
  caret directly on and highlights the offending tag or attribute (such as a nested `<p/>` or bad
  attribute) instead of highlighting the entire outer paragraph line.

## 0.0.15 - 2026-11-27

### In short

- Automatic offline OCR on scanned, mixed, and rotated PDF imports (Tesseract + Leptonica)
- Auto language detection across 10 bundled European packs plus custom OCR language folders
- Inline Use OCR option in PDF Import and persistent PDF OCR controls in Batch Converter
- Optional Maxima Library lookup integration for Description authors, series, and publishers
- Settings > Maxima Library verifies and stores encrypted Access Tokens locally
- FBD ZIP Package mode for non-FB2 books with FBD descriptions, auto covers, and context menu
- Import Description from ZIP archives, Startup mode, and description-only AI in packages
- Settings Apply dirty tracking and tab-bar arrows; opening FB2 always activates Body view

### Added

- Automatic offline PDF OCR (feature 020) runs inside the isolated `mfbe-pdf-reader` process using
  statically linked Tesseract 5.5.4 + Leptonica 1.87.0 with 10 bundled language packs (`eng`, `rus`,
  `ukr`, `deu`, `fra`, `spa`, `ita`, `pol`, `por`, `bel`) plus `osd.traineddata`, leaving clean
  searchable PDFs and editor-exported PDFs on the strict zero-OCR fast path.
- Recognizes full-page scanned PDFs, garbled text layers, 90/180/270-degree rotated and skewed
  scans, mixed searchable + scanned pages, bilingual pages, and text-bearing raster images embedded
  on searchable pages, while preserving distinct inline illustrations and falling back to page images
  on isolated unreadable pages.
- Automatic language and script detection identifies the active document and block languages without
  relying on inaccurate scanner metadata, and clearly refuses scans written in a disabled or
  uninstalled script.
- Settings > Imports > PDF adds the default Use OCR setting, and Settings > OCR manages automatic
  language detection, installed language packs (with multi-layer override precedence across custom
  folder, portable, user data, and bundled layers), custom `.traineddata` folders with README guide,
  and a direct link to higher-accuracy `tessdata_best` downloads.
- File > Import > PDF File... provides an inline Use OCR checkbox in the native open-file dialog on
  Windows, Linux, and macOS (and a quick options fallback where native accessory views are
  unavailable), reflecting and persisting the default setting.
- Tools > Batch Converter... (To FB2 tab) adds independent, persistent PDF OCR controls (Use OCR,
  auto-detect, and languages), runs parallel OCR safely with bounded worker concurrency, and reports
  recognized files in a dedicated OCR summary and saveable report section.
- Optional Maxima Library Lookup Service v2 integration (feature 021, disabled by default) adds a
  **Maxima Library integration** tab in Settings (default `https://www.maxima-library.com`) with
  strict HTTPS enforcement, encrypted Access Token storage (AES-256-GCM with per-install CSPRNG key
  and zero OS keyring popups), cancellable **Test integration** verification gating Apply/OK, and
  tab-leave revert of untested edits.
- Description view live lookup assists all 8 person roles, 3-tab Author Series (including nested
  sub-series filtering and focus jump), Publisher, and 2-tab Publisher Series with debounced search,
  pagination, keyboard navigation, blur exact-match verification, confirmed-badge restoration on file
  open with zero network calls, atomic undo-grouped `<custom-info info-type="maxima-identities">`
  synchronization, soft Source view highlighting in Light and Dark themes, and non-intrusive
  offline/rate-limit (`Retry-After`) handling.
- FBD ZIP Package editing mode (feature 022) enables creating, opening, editing, and saving `.zip`
  packages pairing one or more non-FB2 book files (`PDF`, `DjVu`, `EPUB`, `MOBI`, `TXT`, `DOC`,
  `DOCX`, `RTF`, `MD`, `ODT`, `HTML`, `CHM`, etc.) 1-to-1 with UTF-8 FB2 2.1 `<stem>.fbd`
  descriptors ready for Maxima Library upload.
- Toolbar **New** split button swaps icon and primary action between **New** (FB2) and **New
  Package** (matching the new **Startup mode** setting in *Tools -> Settings -> Other* on launch),
  while unified **File -> Open**, **Recent Files**, and command-line open auto-detect existing FBD
  ZIP packages (including body-less `.fbd` descriptors and preserving non-managed archive entries on
  in-place Save vs. clean output on Save As).
- Package mode focuses the workspace on the **Package Files** sidebar (with per-file cover
  thumbnail icons and a right-click menu to import descriptions, add/replace/clear covers, or
  remove files), **Description** (with Hybrid single-cover `cover.jpg`/`cover.png` management,
  Maxima Library lookup, and cover-clamped *Import Description*), read-only **Source**,
  **Validate**, **Settings** (including a dedicated **Package** tab controlling automatic cover
  extraction from EPUB and MOBI/AZW3 and first-page PDF cover rendering), **Batch Converter**, and
  description-only **AI Assistant** (strictly 5 description tools, thinking-lock, and per-entry idle
  conversations), seamlessly restoring full FB2 editing when switching back.
- *File -> Import -> Description from FictionBook file...* now supports `.fb2` and `.fbd` files
  inside `.zip` archives (defaulting to the combined `*.fb2;*.fbd;*.zip` filter, auto-loading
  single-entry archives, and prompting with the archive chooser when multiple entries are present).

### Fixed

- Opening, creating, or importing a book in FB2 editing mode now always activates the Body view
  (for example after leaving Package mode or Description view), while external on-disk reload
  preserves the active view.
- Settings dialog tab bar now uses standard `«` and `»` overflow shift buttons instead of a
  horizontal scrollbar when tabs exceed the dialog width.
- Settings dialog **Apply** button is now disabled when there are no unsaved changes across any tab
  (including Hotkeys, Maxima Library, and unordered checkbox lists), re-disables when edits are
  undone or applied, and scopes live dictionary/OCR folder rescans to actual folder-path changes
  while refreshing dictionaries whenever the Spelling dialog opens.
- PDF import page loading caps concurrent loopback fetches within Chromium's HTTP/1.1 socket pool,
  forwards cancellation signals, retries stalled loopback requests once instead of hanging,
  serializes reader process spawning, and prevents Windows handle inheritance across child
  processes.

## 0.0.14 - 2026-11-24

### In short

- Tools > Batch Converter... converts whole folders of books without touching the open book
- Export FB2 / FB2.ZIP collections to EPUB, MOBI / KF8, PDF, TXT, or Markdown (bare or ZIP)
- Import EPUB, MOBI / KF8, PDF, Markdown, and TXT folders (and ZIP archives with FBD) to FB2
- Parallel multi-core conversion up to CPU cores minus 1, with live per-worker progress and Cancel
- Unattended error resilience, in-memory Fix broken XML recovery, persistent settings, and reports
- Opening malformed FB2 files now offers Repair and open in memory alongside Source view and Cancel

### Added

- Tools > Batch Converter... (feature 019) runs unattended folder-wide conversions across two
  direction tabs (From FB2 to EPUB, MOBI / KF8, PDF, TXT, or Markdown; and To FB2 from selected
  EPUB, MOBI / KF8, PDF, Markdown, or TXT sources into UTF-8 FB2 / FB2.ZIP) without modifying the
  currently open document, Recent files, remembered positions, or global Settings.
- Supports recursive subfolder scanning, single-book and multi-book ZIP archives (including
  companion .fbd descriptions), in-place saving beside each source file (default), mirrored folder
  trees or flat destination output, Save output in ZIP archive right alongside format selection,
  and persistent Batch Converter settings in `batch-converter.json` (last closed dialog wins) with
  an independent, forward-compatible copy of global export format settings editable via OK / Apply.
- Fix broken XML checkbox (enabled by default on From FB2) repairs malformed FB2 XML in memory
  without altering source files and logs repaired items under Fixed in the report summary and
  details; when unchecked, broken XML files are skipped and logged under Skipped without prompts.
- Parallel conversion runs up to logical CPU cores minus 1 workers (with adjustable worker count,
  pooled Web Workers, parallel C++ XSD validation, and atomic per-target locking) beneath an
  overall progress bar and scrollable active-worker progress list.
- Strict modal progress lock with responsive Cancel (stopping queued work immediately and aborting
  in-flight conversions without partial files), per-file error isolation, atomic overwrite protection,
  and an end-of-run summary with Failed/Skipped/Fixed filtering and Save report... (including
  non-fatal conversion warnings).
- Opening a malformed FB2 file interactively now prompts to Repair and open in memory (marking the
  document modified while leaving the source file untouched until saved), Open in Source view, or
  Cancel.

### Fixed

- Opening a book from the command line or file association now marks the window ready as soon as
  the document is displayed so immediate menu clicks are never dropped.

## 0.0.13 - 2026-11-22

### In short

- File > Export > Export as MOBI... writes MOBI 7, joint MOBI 7 + KF8, and KF8 (AZW3) books
- File > Import > MOBI File... imports unencrypted MOBI, AZW3, AZW, and PRC books as new FB2 books
- The editor's own MOBI and KF8 files round-trip back to FB2 while protecting external edits
- Settings > Exports > MOBI sets MOBI export defaults, and Save in ZIP archive packs MOBI + FBD
- MOBI and EPUB exports include the book's revision history on a dedicated colophon page
- Opening a file with a wrong encoding header offers a live preview, encoding picker, and cleanup
- Source view now shows the open document's own encoding declaration after Save As and Open

### Added

- File > Export > Export as MOBI... (feature 018) writes unencrypted MOBI 7 (.mobi), joint MOBI 7 +
  KF8 (.mobi, default), and KF8 (.azw3) books with multi-fragment KF8 per-page splitting, native
  navigation index, configurable inline table of contents, cover thumbnail, revision-history
  colophon page, notes (with optional KF8 pop-up footnotes), and Save in ZIP archive (uncompressed
  MOBI/AZW3 + compressed FBD).
- File > Import > MOBI File... imports unencrypted MOBI 7 (uncompressed, PalmDOC, HuffCDIC; UTF-8
  and Windows-1252), joint MOBI 7 + KF8 (with automatic MOBI 7 fallback), KF8 (.azw3), and plain
  PalmDOC (.prc) books, directly or from ZIP archives with FBD support, and refuses DRM and KFX
  files; File > Open refuses MOBI files and points to the import.
- Reversible round-trip for the editor's own MOBI and KF8 exports via a verified embedded MFBE
  metadata record, with automatic fallback when the file was edited externally.
- Settings > Exports > MOBI configures format, inline table of contents placement, series in reader
  title, opening location, KF8 pop-up footnotes, and ZIP archive default; dialog choices stay with
  each open book.
- EPUB export writes the book's revision history on a dedicated colophon page (marked as colophon in
  the guide/navigation), and EPUB/MOBI import reads colophon history back into document-info history.
- On-load encoding mismatch dialog: when a FictionBook file's declared XML encoding does not match
  its actual bytes, detects candidate single-byte encodings statistically, shows a live paged text
  preview with an encoding selector, offers default-on cleanup of hidden/invalid characters (such as
  zero-width spaces, BOMs, soft hyphens, and U+FFFD) while leaving literal '?' intact, marks the
  document modified on Fix without auto-saving, and keeps the encoding.mismatch warning on line 1 in
  Validation until the file is saved.

### Fixed

- Source view now declares the open document's own encoding on line 1 (rather than always UTF-8 when
  Keep encoding is off) and refreshes immediately after Save As changes the encoding.

## 0.0.12 - 2026-11-20

### In short

- File > Import > PDF File... makes a new book of a PDF; the editor's own PDFs come back whole
- PDFs made from text give their text and pictures; scans with a text layer their recognised text
- Export as PDF can save a ZIP archive with the PDF and the book's FBD
- File > Export > Export as TXT... writes a book as plain text, in UTF-8 or its language's encodings
- File > Import > TXT File... makes a new book of a text file; the editor's own TXT keeps its notes
- Settings > Exports holds every export option's default; a book keeps the choices made for it
- Imports take an FBD lying beside the file, and keep nothing of the file they read
- PDF export fixes; Markdown notes written with superscript numbers become the book's notes

### Added

- File > Export > Export as TXT... (feature 017) writes the book as plain text: a title page, the text one
  paragraph per line with each note after the paragraph that refers to it, picture markers, the addresses of
  outside links, and a record of the description with a line naming the editor at the end. UTF-8, with or
  without the byte-order mark, or an encoding made for the book's language (29 in all); characters an
  encoding cannot write take a plain form, and a summary names them. Save in ZIP archive adds the book's FBD.
- File > Import > TXT File... makes a new book of a text file or of a TXT in a ZIP archive: the encoding read
  or judged, else asked; the paragraphs told from the file's layout; words broken at line ends joined. A TXT
  the editor wrote gives back its description and its notes. File > Open refuses a .txt and points to it.
- Settings > Exports has a page for every export (PDF, EPUB, Markdown, TXT) with the defaults of its dialog's
  options; the choices made in a dialog stay with the book until another book takes the window.
- The TXT, Markdown, EPUB and PDF imports take an FBD lying beside a file the editor did not make (the PDF
  import asks first); a TXT import also takes the FBD of its ZIP archive.
- File > Import > PDF File... imports a PDF, or a PDF inside a ZIP archive, as a new unsaved book, with a
  progress bar and Cancel; File > Open refuses a PDF and points to it. Recent files, the settings and the
  dialogs' folders stay as they were. The import is loaded the first time it is used.
- The editor's own PDFs give their book back from the record and hints the export stores: the description,
  bodies, sections, blocks, inline marks, ids, links, notes, stylesheets, JPEG pictures byte for byte and PNG
  pictures pixel for pixel. A PDF exported by 0.0.11 imports too.
- PDFs made by other programs give their text from their structure when they are tagged, else from their
  layout: headings by bookmarks and type sizes, paragraphs, running heads and page numbers left out, words
  broken at a line's end joined, bold and italic, pictures (JPEG, JPEG 2000, JBIG2, CCITT fax), tables,
  drawings as pictures, forms in labelled rows as tables. Cyrillic written with Latin-1 letters is put right.
- Scanned books with a text layer give that layer's text and their first page as the cover. A scan without a
  layer, or whose layer reads as garbage, is refused with the number of pages concerned.
- A ZIP archive may hold several PDFs and FBD files: the editor asks which PDF, and whether to take the
  description from the FBD of the PDF's name, or lists the FBDs with None; no question comes when the
  FBD repeats the editor's own description.
- Password-protected PDFs ask for their password, and those that forbid copying for their owner's password.
  Damaged and hostile PDFs end in a message; nothing in them runs. Comments, attached files, media and
  scripts are left out and counted.
- Export as PDF... offers Save in ZIP archive: the archive holds the PDF and the book's FBD, named after it.
- Whatever the PDF, the imported book is valid FB2: what the schema does not allow is set right and counted
  in the summary; genres outside the schema's list, which the editor allows, come back as written.
- The Markdown import makes notes of superscript numbers - a marker in the text and, after a thematic break,
  a paragraph beginning with it, as AI-written texts give them - where that is unambiguous (issue #16).
- A person with a first name but no last name is said plainly, in the Description and in the Validate list,
  and Fix beside the person adds the empty last name FB2 needs.

### Changed

- After any import the first Save As proposes the name made from the book's description, as for a new
  book; nothing of the imported file's name or folder is kept.
- The PDF and Markdown exports' dialogs propose the choices kept for the book, else the Settings' defaults.
- FB2 Open and Save use the WHATWG Encoding Standard's tables: windows-1251's 0x98 and five bytes of
  windows-1252 that Microsoft leaves undefined now read as control characters, as in browsers.
- PDFs read from their layout keep a hyphenated word whole ("north-east"), as tagged PDFs do.
- The Markdown import asks for a file's encoding less often: when only one reading of the file makes sense,
  it is taken without a question, as the TXT import does.
- The bundled libraries move to vcpkg's versions of 2026-11-18: Boost 1.92, zlib 1.4, OpenSSL 3.6.5, curl
  8.23, FreeType 2.15, libxml2 2.15.4, libarchive 3.8.9, uWebSockets 20.81 and Poppler 26.4.0 with the fix
  that lets it build with the newest Windows compiler.
- A book from a ZIP archive: Save As proposes the book as a FictionBook file beside the archive, its *Save as
  ZIP archive* box unticked as for any book, and the unsaved-changes question names the book with its archive.
- The save dialog's ZIP box: on Windows and macOS the name and the type follow it - the TXT and PDF exports'
  *Save in ZIP archive* and Save As's *Save as ZIP archive* alike - and choosing the ZIP archive type ticks it.
- The Markdown import leaves out a scene break (`---`) at the start or end of a chapter, where it separates
  nothing - chats end chapters with one - and its summary counts them; a break between paragraphs stays
  "* * *" (issue #16).

### Fixed

- The Settings dialog changed its size and its place with every tab: it keeps the size of the tallest page and
  its place now, and the word-exclusion and hotkey lists grow into the room the page leaves.
- The TXT and PDF exports replaced an existing file without a word when *Save in ZIP archive* had turned
  the name the save dialog checked into another (`book.txt` into `book.zip`): they ask first, as Save As does.
- A person with a first name but no last name kept being reported until any other edit of the description -
  a date's Fix, for one - wrote an empty last name behind your back; only the person's own Fix, or a last name
  typed, adds it now.
- Export as PDF... exports books whose notes are grouped in sections, books with zero-width non-joiners,
  and books with two notes bodies, which it refused.
- A block picture's title is printed under it as its caption.
- A paragraph continued onto the next page of a PDF is printed without its first-line indent.
- Export as PDF... exports books where a picture as tall as a page has a caption, or meets the rest of a long
  note on a page, which it refused after its own check.
- Validate places an error in a description field, such as a wrong date, on that field's line in the Source
  view instead of on the annotation's last paragraph.
- Choose a genre refuses a genre just added when it is added again right after.

## 0.0.11 - 2026-11-15

### In short

- Formulas of imported Markdown and EPUB books are drawn by MathJax 4, in its own look
- Windows builds prepare the compiler without Node.js 20; every build step runs on Node.js 24
- macOS builds compile against the SDK and the project's own libraries only, never Homebrew's headers
- Books export as searchable, archival PDF (PDF/A-2U) in nine page sizes, laid out as Preview shows
- The PDF has bookmarks, links, notes at the foot of their pages, and the whole description
- Settings > Exports: the PDF's page size, text font and size, margins; fonts from files or the system
- A book is validated as soon as it has loaded, and every export asks before writing an invalid book
- Own genre files, scripts and templates are found everywhere; own genres added; wrong dates fixed

### Added

- File > Export > Export as PDF... writes the book as Preview shows it, on pages of one of nine
  sizes chosen in the save dialog (A4, B5, A5, B6, A6, Legal, Letter, Executive, Statement): a cover
  page, a title page, the bodies, page numbers at the foot. The text is searchable and copyable,
  the structure tagged for screen readers, and the file is PDF/A-2U, checked by the editor before it
  is written. A progress bar with Cancel shows while it runs; a cancelled export writes nothing.
- Notes are printed at the foot of the page that refers to them, each leading back to its
  reference; notes nothing refers to come after the text. Bookmarks follow the book's sections;
  links inside the book lead to their targets.
- The PDF's metadata holds the whole description - title, authors, annotation, keywords, genres,
  language, date, publisher, translators, ISBN, and the series as Calibre reads it - with the
  editor's own record of the description and a few hints, so the book can be recreated later.
- The fonts Noto Serif, Noto Sans and DejaVu Sans Mono come with the editor for the PDF; a book's
  own fonts are replaced by the shipped family of the same kind, and characters none of them has
  are drawn with a system font and listed. A summary lists what the PDF could not keep as the book
  has it.
- The PDF's title page sets the authors and the title large, each series in brackets under the
  title, and the publisher and year at its foot; the annotation follows on a page of its own, and
  the document's revision history closes the book, both bookmarked.
- Settings > Exports, with a list of the formats: for PDF the default page size, the text font, the
  text size and the margins, each with its default and a Reset, the sizes shown in points and
  millimetres, and *Custom* for sizes of one's own. Fonts can be added from files or from the fonts
  installed on the computer; a font whose licence forbids embedding is refused, one that forbids
  subsetting is embedded whole. The page size chosen is kept for the open book.
- mfbe-core fonts list | add <file>: the fonts added for the PDF export, from the command line.
- The "+" beside an unknown genre on the Description page adds it to your own genres; *Choose a
  genre* adds genres of your own with *Add a genre of your own...*. They are written into
  `my.genres.tsv` in your genres folder, known at once to validation and the exports, and shown in
  their own colour with a *[your file]* marker.
- Genre files may give a genre's Ukrainian name as a fifth field; the "?" beside the genres folder
  and in *Choose a genre* explains the format with an example line.
- *Settings > Other* lists the files of your genres, scripts and template folders that the editor
  does not use, each with the reason (a misnamed file, a script folder without `script.json`, a
  genre file that is not UTF-8...).
- *Fix* beside each date of the description writes a value given in another format - with a time,
  with dots or slashes, with a month name - as year-month-day; a value that reads two ways offers
  both days.
- mfbe-core serve --portable-dir <folder>: the portable user folder, otherwise detected next to the
  program.
- Each default folder for your own additions - the data folder (the template) and its genres,
  scripts and dictionaries folders - holds a `readme.md` in English, Russian and Ukrainian that
  explains its file names and format; the portable ZIP ships them, the editor puts them into the
  other packages' folders and never replaces one already there.
- Genre codes are anything the FB2 2.1 schema allows - `boyar-anime`, capitals, Cyrillic, a single
  inner space - in genre files, the "+" of the Description page and *Add a genre of your own...*.

### Changed

- A book is validated as soon as it has loaded: the status bar shows *Valid* or the number of
  errors at once, instead of *not checked* until a click.
- Export as Markdown, Markdown ZIP, EPUB and PDF ask Save's question before writing a book with
  validation errors; *No* ends the export before its save dialog.

### Fixed

- *Broken sentences* (*Разрыв предложения*) asks nothing more once the hyphen question is answered
  *Yes*, as in FictionBook Editor 2.7.9: it only joins the words broken at line ends (issue #14).
- After a PDF export the editor ended no more on Windows when its window closed: its processes
  stayed in the background. The export's hidden print browser now closes with the editor, which
  ends in any case.
- Your own genre files and scripts looked as if they were not picked up: files with other names
  than the editor reads were passed over without a word, and a script put into a scripts folder
  while the editor ran stayed missing until a restart. Such files are now listed with the reason,
  and the Scripts menu reads its folders when it opens. The genres folder's tooltip no longer says
  your lists may replace the standard one: they only add to it.
- In the dark theme *Add a genre of your own...* and the "?" beside it looked disabled: they took
  the muted colour of the line they sit in.

## 0.0.10 - 2026-11-11

### In short

- Books export as EPUB 3.3 that passes EPUBCheck, and EPUB books import as new books
- Imported pictures become JPEG or PNG; formulas and drawings are drawn; a book's look becomes styles
- An EPUB the editor made imports back as the same book
- View > Show Book Styles draws the book's own stylesheets in the Body view while you edit
- The named-style tooltip names every style in effect, with the element's id

### Added

- File > Export > Export as EPUB... writes the book as an EPUB 3.3 book that passes the W3C's
  EPUBCheck: a cover page, a title page from the description, one page per chapter, the notes on a
  page of their own with links back, pictures with their captions, the stylesheets translated, the
  accessibility data and the parts older readers use. A progress bar with Cancel shows while it
  runs; an export changes nothing that is remembered.
- File > Import > EPUB File... makes a new book from an EPUB 2.0 to 3.3: sections from the
  headings, EPUB notes as FB2 notes, the description from the package. Pictures become JPEG or PNG,
  SVG drawings and MathML formulas are drawn, the book's classes become FB2 styles or named styles;
  fonts, audio, video, scripts and the other parts FB2 has no place for are listed. A DRM-protected
  or broken file is refused with a message, and nothing on the web is fetched.
- An EPUB the editor made imports back as the same book: its description, stylesheets, named
  styles, ids, bodies and notes. tests/epub/round-trip.mjs checks the round trip over a list of
  books.
- View > Show Book Styles, also on the Commands toolbar, draws the book's own stylesheets in the
  Body view while you edit; the editor's marks stay on top, and what would take editing away is held
  back. It starts off and is remembered; Fast mode wins.

### Changed

- The named-style tooltip names every style in effect where the pointer rests, the outermost
  first, says which one no stylesheet defines, and keeps the element's id on a line of its own;
  tables and cells are included.
- File > Open refuses an EPUB and points to File > Import > EPUB File....

## 0.0.9 - 2026-11-10

### In short

- The Document tree as in FictionBook Editor, with its Elements menu and tree scripts
- Books export as Markdown, in one file or a ZIP, and import back with their styles
- A Styles view for the book's stylesheets, and named styles in the Style menu
- Preview shows the book as an e-book reader does
- Regular expressions find escaped punctuation again; an invalid one says why
- An empty author keeps the book valid; a tree click in the Source view stays there
- A table that needs repair says what to do instead of being called irregular
- macOS builds for macOS 13 throughout; other build warnings fixed

### Added

- File > Export > Export as Markdown... writes the book as one Markdown file, its pictures
  embedded as JPEG pictures of at most 0.7 MB when the save dialog's Include pictures box is
  ticked; Export as Markdown ZIP... writes a ZIP archive with the Markdown file and the pictures
  as they are. A YAML header carries the whole description and the stylesheets, a title page
  follows; sections become headings, notes footnotes, tables Markdown or HTML tables, named styles
  spans with their look imitated. A progress bar with Cancel shows while it runs; a cancelled
  export writes no file, and an export changes nothing that is remembered.
- The Markdown import reads such a file back - the description from its header, the stylesheets,
  the named styles - and Markdown other tools wrote: Pandoc's header keys fill their FB2 fields,
  CSS from its header, from local css: files and from style blocks is translated to the book's
  elements, spans and blocks with a class become named styles. A stylesheet on the web is never
  fetched.
- Mermaid diagrams of an imported Markdown file become pictures, drawn offline and kept small (a
  JPEG or a PNG, whichever is smaller); the export writes them back as Mermaid blocks, and a
  diagram that cannot be drawn stays code and is listed after the import.
- Formulas of an imported Markdown file ($…$, $$…$$, math blocks) become small pictures drawn
  offline, in their lines or on their own; the export writes them back as written.
- Elements that have an id show it: a small #id tab in the Body view and a # badge on the
  tree's sections; View > Show Ids switches the marks off.
- View > Styles shows the book's stylesheets as groups of rules, one per selector, with a CSS
  editor completing standard properties and their keywords; Add selector..., Rename..., Remove and
  New stylesheet; selectors that match nothing in an FB2 book and properties that are not standard
  CSS are refused with the reason; a conflict between two stylesheets is marked and reported by
  Validate. Each change is one Undo step.
- Style > Named Style lists the stylesheets' classes: with text selected the style goes on each
  paragraph's selected part, else on the paragraph, verse, subtitle, text author, table or cell at
  the caret; Remove Named Style takes it away. The Body view's context menu has the same submenu.
- View > Preview (Shift+F5), a toolbar button beside Validate and a status bar button show the
  book as an e-book reader does, over the whole window, at the caret's element: links jump, Back
  returns, note references open their note, Esc returns to the editor as it was.
- The Document tree's menu bar has FictionBook Editor's Elements menu, choosing the kinds of rows
  shown (kept for the next start), and its Scripts menu: tree scripts list places as rows of the
  tree in their places, with their icons, until Clean. Script interface version 3 adds
  mfbe.tree.showRows and mfbe.tree.clearRows for scripts of the new kind treeRows.
- Validate warns when no author of the book has a name or a nickname.

### Changed

- The Document tree shows the rows FictionBook Editor showed: no title rows; subtitles, stanzas,
  pictures in the text, header cells and cells have rows; titles, epigraphs and quotes are shown
  when ticked in Elements. Rows holding stanzas, cells or what an annotation, a quote or an
  epigraph contains start closed, and * opens every row; subtitles, stanzas and cells have menus
  of their own; the tree's toolbar is below it.
- In the Source view a click or an arrow key on a tree row shows the element's opening tag there
  and keeps the focus in the tree; a double-click or Enter puts the focus into the Source view.
  The Body view does not move.
- The mark of a table that needs repair, its popover, the tree, Validate and Repair table no
  longer call it irregular: they say "Table needs repair: row 3 covers 2 of 3 columns".
- The tree sample script Paragraphs Without a Full Stop runs from the tree bar's Scripts menu
  again and lists the paragraphs as rows of the tree, as in FictionBook Editor; its id stays.
- macOS: the editor and every library it uses are built for macOS 13, and the build refuses a
  part built for a newer macOS.

### Fixed

- On Windows, saving a book or the settings failed when another program - an antivirus scan, a
  sync or backup tool - held the file open at that moment ("being used by another process"); the
  editor now retries the save for up to two seconds.
- After a Description edit, an author without a name was written as an empty `<author/>`, which
  the FB2 schema refuses; it is written as FictionBook Editor wrote it (issue #11).
- In regular expressions, an escaped punctuation mark such as `\—`, `\«` or `\-` found nothing in
  the Body view, the Source view and the description's fields (issue #12); an invalid expression
  said "Cannot find the string" instead of why.
- Export as FBD and Import description moved the folder File > Open starts in.
- A Markdown file whose header gave only a year as its date was imported as an invalid book.
- Windows: a corrupt picture could skip the picture decoder's and encoder's clean-up (compiler
  warning C4611); a few other build warnings are gone, and CI now fails on them.

## 0.0.8 - 2026-11-07

### In short

- Markdown files become books, with their pictures, footnotes and special characters
- Every control has a tooltip; the status bar describes the highlighted menu entry
- Pictures: a chooser for empty and missing ones, a white background, a switch for transparency
- The Document tree: a menu for each kind of row, Move Up and Move Down, clearer names
- Undo and Redo name the step; the Body view's menu acts on what was clicked
- A file that cannot be opened leaves the open book as it was, unsaved changes included
- The AI assistant: thinking effort in Settings; Claude in Anthropic's own interface, with caching
- The menus wait until the editor has started; a tree click brings the element to the top

### Added

- File > Import > Markdown File... makes a new book from a Markdown file - Markdown is imported,
  not opened, so File > Open and a drop refuse it like any file that is no book. Headings become
  sections - a single
  level-1 heading that opens the file becomes the book's title -, the front matter fills the
  description (title, authors, date, language, annotation, keywords, series, cover, genres),
  footnotes become notes as Style > Footnote... makes them, lists become marked paragraphs,
  quotes, code, tables and pictures keep their form. The file's local pictures are added; a
  picture on the web or a missing file stays a picture that names it. Emoji, check boxes and the
  other symbols readers' fonts may lack become small pictures drawn from the bundled Noto fonts.
  A summary lists what could not come over as written. The file's encoding is recognised - the
  editor asks only when it cannot tell -, and Save As proposes its name with `.fb2`.
- Every control has a tooltip saying what it is for; a greyed one also says when it becomes
  available. Toolbar buttons show the command's name, shortcut and description, and the status
  bar describes the highlighted entry of a menu.
- The picture chooser: a double-click on an empty picture, or on one whose file is missing or on
  the web, picks a picture of the book or a file; Change Picture... and Show Picture are in the
  context menus of the Body view, the Description fields and the cover.
- A picture with transparent areas has a switch in its corner that shows it on the page's own
  background instead of white, for the session.
- The Document tree's context menu has the entries of each kind of row - section, body, picture,
  table, title, epigraph, annotation, poem, quote -, among them Move Up and Move Down, which are
  also two new buttons of the tree's toolbar; its scripts act on the clicked row.
- Undo and Redo name the step they undo or redo - "Undo Merge Sections", "Redo Typing" - in the
  Edit menu, the toolbar's tooltips and the context menus.
- Settings > AI assistant: Thinking effort, beside the model - Model's default or the efforts the
  model offers; the chosen one goes with every request of the assistant and shows in its banner.
  The bundled free service's model offers Low, Medium and High; Claude models offer the levels
  Anthropic's list names.

### Changed

- While the editor starts, its window says so and the menus and toolbars wait until the start-up
  book is shown.
- Pictures are shown on a white background in both themes.
- A click on a row of the Document tree brings its element to the top of the Body view, its
  heading in full, whatever had the focus before.
- The tree's operations name what they do and the section they involve - Move Into «Chapter 1»,
  Move Out of «Part 1», Merge With «Chapter 3» - instead of Move Right, Move Left, Move With
  Children and Merge; Delete asks about the element by its name.
- The Body view's context menu names elements in words (Select paragraph, Select verse, Select
  history), and a right-click outside the selection first moves the caret to the clicked point.
- For a service on Anthropic's address the AI assistant speaks Anthropic's own interface, its
  Messages API, instead of the OpenAI-compatible one, which ignores the thinking effort; its requests
  use Anthropic's automatic prompt caching.
- The tree-command sample script Example 1 is called after what it does: Paragraphs Without a
  Full Stop...; its id stays, so its hotkey and toolbar button still find it.

### Fixed

- Opening a file that turned out not to be a book - not FictionBook, broken, or an archive
  without a book - closed the open book first, losing its unsaved changes and Undo history.
- A transparent picture was hard to make out on the dark theme.
- A click on a row of the Document tree did not always bring its element into view.
- The editor's core could stop when the window closed its connection while an answer was being
  written (Linux and macOS).

## 0.0.7 - 2026-11-06

### In short

- Several editor windows; books open from the file manager again
- Books in ZIP archives open and save; every save keeps a backup of the previous version
- Note text on hover; Ctrl+click follows links; Paste as plain text
- More in the status bar; attribute and value completion in the Source view
- Pictures: rename, placement at the caret, several files at once
- Spell check with English and Russian by default; safeguards for the footnote scripts
- Link targets list in the Links bar; cover picture view
- Option to start the editor after installation; busy pointer while the AI assistant works

### Added

- Several copies of the editor run side by side; a book opened from the file manager while the
  editor runs opens in the untouched window, or after a question in this window or a new one;
  a book already open is brought to the front instead of being opened twice.
- Spelling uses the book's dictionary, else the interface language's, plus the extra
  dictionaries ticked in Settings > View (English and Russian by default).
- The Links bar's Href box lists the book's jump destinations in book order at a link and its
  images at a picture; Style > Link lists the destinations in the same order. At a picture, a
  click on the box opens the list, with a preview of each picture and a button showing it
  enlarged.
- A click on the cover's thumbnail shows the cover; Choose... picks another one.
- The Windows installer's last page offers to launch the editor.
- While the AI assistant works, the pointer over the text, the banner and the status bar show
  a turning atom.
- Saving keeps the previous version of the book beside it as `<name>.bak` (Settings > Other,
  on by default); the save itself stays safe if the backup cannot be made.
- Books inside ZIP archives open by every route - File > Open, the file manager, the command
  line, dragging and Recent files; an archive with several books asks which one to open. Save
  As can put the book into a ZIP archive, and an archive's other files are never lost silently.
  File > Open shows FictionBook files, descriptors and ZIP archives together by default.
- Resting the pointer on a note mark shows the note's text; Ctrl+click (Cmd+click on macOS)
  follows a link, and Go to footnote or reference returns to the link.
- Edit > Paste as plain text (Ctrl+Shift+V) pastes the clipboard's text without formatting,
  links or pictures, also from the context menus.
- The status bar shows the position, the selection's counts, the character before the caret
  with its code and name, the encoding and the validity; a right-click chooses the panes.
- The Source view completes attributes and their values: ids after `#`, pictures, link types,
  alignments, genres and languages.
- A binary object can be renamed from the Binary objects list; every reference follows, and
  one Undo restores the old name.
- Add > Image puts the picture at the caret: before the paragraph, between its two halves,
  after it, or in place of an empty paragraph.
- Adding several binary objects adds each file on its own, then lists the files that failed
  and the pictures that will be converted on save.
- The AI assistant's address offers well-known services to fill it in: OpenAI, Anthropic,
  Google Gemini, xAI Grok and OpenRouter.

### Changed

- Add > Image asks whether to insert a picture from a file - the default - or an empty picture
  to fill in later, instead of "Insert clear image?".
- Saving an invalid book asks about its errors before Save As opens; No saves nothing.
- Tag completion in the Source view offers only the elements the schema allows at the cursor.

### Fixed

- A book double-clicked in the file manager while the editor ran was not opened.
- The footnote and comment scripts of 0.0.5 failed with a script error, or froze the editor, when
  a footnote was inserted between existing ones after earlier insertions in the same session. The
  cause was repeated internal element names, fixed in 0.0.6; this version adds safeguards, so that
  a repeat from any source is repaired and can no longer freeze the editor.
- The AI assistant could not list Anthropic's models: its version header was missing.

## 0.0.6 - 2026-11-01

### In short

- Improved table editing
- Ctrl+S saves the book; browser shortcuts no longer interfere
- Added the scripts of FictionBook Editor 2.7.9 and updated the existing ones
- Icons in the Scripts menu
- Pictures: full-size view and natural-size inline pictures
- The AI assistant can find, explain, run and change scripts

### Added

- *Add > Table* asks for the columns and for a header column besides the rows and a header
  row, and proposes the values last confirmed, also after a restart. The new table is
  rectangular, carries no attribute and takes the caret in its first cell, and the insertion is
  one undo step.
- A table can be inserted wherever FB2 allows one: at the caret, splitting the paragraph (its
  `id` stays with the first half), in place of an empty paragraph, after an empty subtitle, at
  the start of a section's text - after its title, epigraphs, heading picture and annotation -
  or after the poem, the cite or the table the caret is in. Where no table may stand - the
  title of a section that holds subsections, the body's title, a paragraph directly in the
  body's epigraph - *Add > Table*, its toolbar button and the context menu's *Table...* are
  unavailable with the reason "no table may stand here", and Alt+T does nothing.
- *Table...* in the Body view's context menu, judged at the clicked point: available where a
  table may stand there, it moves the caret there only when it runs.
- In the Source view *Add > Table*, Alt+T, its toolbar button and a *Table...* entry of the
  context menu insert the table's XML between two elements where the FB2 schema allows a
  table, laid out like its neighbours, with the cursor between the first cell's tags, as one
  undo step; inside text, inside a tag, where the schema allows no table or while the text is
  not well-formed XML (with the line of the first problem) the command is unavailable and says
  why.
- Tables gain *Insert row above* and *below*, *Insert column to the left* and *to the right*,
  *Delete row*, *Delete column*, *Move row up* and *down*, *Move column left* and *right*,
  *Duplicate row* and *Duplicate column*, in *Add > Table structure*, in the table's context menu
  (*Table structure*), as buttons offered in *Customize toolbar* and as commands a hotkey can be
  assigned to. They act on the caret's cell or on every row or column of a selected block, keep
  merged cells whole (a cell across an inserted line grows, one across a deleted line shrinks, a
  merged cell whose top row is deleted moves down with its content, and a row left without
  cells is removed), give new cells the kind, alignment and language of their neighbours, leave
  the irregular parts of a table as they are, and are one undo step each; an unavailable command
  says why, for example "Delete row: the table has only one row; use Delete table".
- Pictures in table cells: *Add > Inline image*, pasting an image and dropping image files put
  inline images into a cell (`td` or `th`) through the usual flow - the "Insert clear image?"
  prompt, the file choice, the binary object -, several dropped files in their order, each one
  undo step. *Add > Image* and *Add > Section image* say why they are unavailable in a cell
  ("a cell takes inline images only").
- A picture in a cell is shown at the size of its preview (at most 800 px wide; an SVG at its
  own size), scaled down with its proportions to the space its column gets and to 10 lines of
  Body text, never enlarged, and never narrower than the smallest of its own width, the height
  of an inline picture and the width its 10-line height allows - so a table never gets wider
  than the text area because of its pictures but by that much per column that holds pictures.
  Rows and columns without pictures look as before while the table has room. Placeholders and
  Fast Mode keep the same limits, and tables keep their height while the previews load.
  Pictures outside tables look as before.
- The Links bar's new *Alt text* field shows and edits the alternative text of a selected
  picture, inline or block, in a table cell or anywhere else; an empty value removes it, and
  each change is one undo step.
- Blocks of cells: dragging from one cell to another, a Shift+click on another cell of the same
  table and Shift+arrow keys across a cell's edge select a rectangular block of cells, widened to
  whole merged cells and highlighted as one. Delete and Backspace empty the block's cells and keep
  them; typing, also through an input method or a dead key, empties them and types into the
  block's top-left cell; Copy copies the block, and Cut copies and empties it. A copied block or
  table pasted into a cell overwrites the cells from there and adds the rows and columns it needs;
  pasted outside a table it becomes a new table where a table may stand, while the status bar says
  so where none may. Pasted cells lose an id the book already uses. Each step is one undo step.
- *Merge cells* and *Split cell*. *Merge cells* makes the selected block one cell, which keeps the
  top-left cell's kind (header or normal), id, style, language and alignment and takes the other
  cells' contents in reading order, separated by single spaces, with their formatting, links,
  note links and pictures; a merge over the whole width removes the rows it empties. When a link
  of the book points to a cell that the merge removes, the editor first asks, naming the number
  of such links, and *No* changes nothing. *Split cell* turns a merged cell into single cells, the
  top-left one keeping the content and the attributes and the others empty with the same kind,
  alignment and language. Both are in *Add > Table structure*, in the table's context menu
  (*Table structure*), as buttons offered in *Customize toolbar* and as commands a hotkey can be
  assigned to; each is one undo step, and an unavailable one says why, for example "Split cell:
  the cell is not merged".
- Header cells: *Toggle header cell* switches the caret's cell between a header cell and a normal
  cell (with a block selected, the cell the selection ends in); *Make header cells* and *Make
  normal cells* convert every cell of a selected block, or the caret's cell; *Toggle header row*
  and *Toggle header column* make every cell of the caret's row or column a header cell - or,
  when all of them already are, a normal cell -, act on every row or column of a selected block
  and on the top row or left column of a merged cell, and count a merged cell once. They are in
  the same menus as the other table commands - *Add > Table structure* and the table's context
  menu (*Table structure*) -, among the buttons offered in *Customize toolbar* and in the hotkey
  list; they change only the kind of a cell and keep its content and every attribute, and each
  is one undo step (a command with nothing to convert records none).
- The Table bar's *Cell language* field, with the editor's languages as suggestions. With a
  block of cells selected, *Cell style*, *Cell align*, *Cell valign* and *Cell language* apply
  to every selected cell and *Row align* to every row of the block, while *Cell ID*, *colspan*
  and *rowspan* apply to the cell where the selection ends; a field whose cells differ stays
  empty.
- Irregular tables - a row covering fewer columns than the others, overlapping spans, a span
  reaching past the last row - carry a round warning mark at their top-right corner in the Body
  view, with a tooltip naming the problems; a click opens a small popover listing them with
  *Repair table*, which is unavailable while a script or an assistant request runs. The Document
  Tree marks their entries, or the entry that contains them (a cite, a section annotation, the
  Annotation and History blocks). *Repair table* - in *Add > Table structure*, the table's context
  menu, the toolbar buttons offered in *Customize toolbar* and as a command a hotkey can be
  assigned to - makes the table regular without deleting any content, in one undo step, and is
  available only while the table is irregular. File > Validate lists each irregular table as a
  warning that names its problems and goes to the table on a double-click, and so do
  `mfbe-core validate` and `roundtrip`; the warning never blocks saving.
- Tables gain *Select table*, *Delete table*, *Paragraph before table* and *Paragraph after
  table*, in *Add > Table structure*, in the table's context menu, as buttons offered in
  *Customize toolbar* and as commands a hotkey can be assigned to. A selected table is copied,
  cut, deleted or replaced by typing as a whole, and *Delete table* puts the caret into the
  empty paragraph that takes the table's place, or else on the element that followed it; a
  paragraph can now be added before a table that starts its section and after one that ends it.
- Tables pasted from web pages, word processors and spreadsheets become FB2 tables with the same
  rows, columns, header cells, merged cells, alignment and supported formatting, irregular ones
  made regular, placed where a table may stand or pasted into a table's cells by position, and
  text pasted together with tables into a cell joins that cell. A table or block of cells copied
  in the editor reaches spreadsheets and word processors as a table and plain-text editors as
  tab-separated text.
- The book annotation, the source book's annotation and the history in the Description view
  work with tables as the Body view does: their context menu offers *Table…*, *Table structure*
  and, in a cell, *Inline image…*; *Add > Table*, *Add > Table structure* and *Add > Inline
  image* follow the focused field; the Table bar edits the field's table; Tab and Shift+Tab move
  between cells, a block of cells is selected with the mouse or the keyboard, pictures are
  pasted or dropped into cells, irregular tables carry their warning mark, and hotkeys assigned
  to table commands work there.
- The AI assistant edits tables reliably: the new tool `read_table` shows a table as a grid of
  rows and columns with merged cells resolved - every cell with its kind, place, spans, attributes
  and text, a large table in parts of whole rows - and `edit_table` changes a table with the
  editor's own table commands addressed by grid position (rows and columns inserted, deleted,
  moved and duplicated, cells merged and split, header cells, attributes, Repair table), so a
  table the assistant changes is the table the menu command gives and every request stays one
  undo step; a merge that would remove a cell a link points to is left to the user, whose command
  asks first. A block of cells selected in the Body view reaches the assistant as a block (the
  popup and the panel alike), a change that leaves a table irregular tells the assistant so it can
  repair it, and Validate lists the irregular tables. The assistant needs a core of API minor 5;
  a large table's change no longer sends its XML (the requests grow by at most 5% of the table).
- The picture view (issue #4): a click on a picture's thumbnail in the Description view's
  *Binary objects* list - or Enter on it - shows the picture at its own size over the editor. A
  picture larger than the window is shown whole first; a click or a key switches to its natural
  size, which scrolls, and back. Esc, the close button and a click outside close it. Binaries
  the editor cannot show as pictures have no view.
- Icons in the Scripts menu (issue #4): groups and scripts show their icons left of their names -
  FictionBook Editor 2.7.9's icons for the bundled ones - and the user's own groups and scripts
  that declare an icon show theirs, at 16 × 16 pixels as on the Scripts toolbar, which keeps
  offering every script that has an icon.
- Scripts can read and write the clipboard as plain text (reading only in a run the user
  started), save text or the book's binaries to files the user picks in a Save or folder dialog,
  show a report window with *Copy* and *Save as...*, and run another script of the menu as part
  of the same run - one undo step and one Cancel for the whole chain, at most 8 deep. Script
  forms gain a regular-expression field (script API version 2, `docs/scripting`).
- The AI assistant works with the scripts: it lists them by group or by words, explains what one
  does - its description, the FictionBook Editor script it comes from, its source - and runs the
  one the user asks for. When asked, it proposes a changed version in its proposal dialog; an
  approved change is saved in the assistant's own folder under the script's id and takes the
  original's place in the menu, with its hotkey, toolbar button and Last script, while the
  original files never change. A dated backup of the version in effect is kept before every
  change and can be restored, and deleting the assistant's copy brings back the one under it. A
  script the assistant started cannot read the clipboard.
- A user's script with the id of a bundled script replaces it in the Scripts menu, in its place.
- The scripts of FictionBook Editor 2.7.9 (issue #4): 228 scripts are new in the Scripts menu, in
  2.7.9's groups and order, among them new groups for citations, numbering, note markers, the
  description and automation - script lists and combos that run other scripts. Three scripts that
  need the editor's own page are not converted, and four that have nothing to do with editing the
  book - a quote phrase finder, a game and two obscene-word tools - are left out; the conversion
  notes (`docs/scripting/conversion-notes-279.md`) list them with their reasons.

### Changed

- The *Table structure* submenu moved from the Add menu to the Edit menu, since its commands edit
  a table rather than add anything (issue #6) It is unavailable, with the reason as its tooltip, while none of
  its commands is - outside a table, for example.
- *Table...* is no longer offered in the right-click menus of the Body view, the Source view and
  the description fields; a table is inserted through *Add → Table*, its toolbar button or its
  hotkey. A click in a table still offers *Table structure* there (issue #8).
- Table cells in the Body view and the description fields are at least 3em wide, so an empty
  cell or one holding a single character is as easy to click and type into as any other
  (issue #7).

- Builds of the 0.0.6 development line call themselves `0.0.6-rc` - in Help > About, in
  `mfbe --version` and `mfbe-core --version`, in the build id (`0.0.6-rc+<hash>`) and in the
  package file names (`MaximaFictionBookEditor-0.0.6-rc-win64.msi`, `mfbe_0.0.6-rc_amd64.deb`,
  ...) - and `0.0.6-rc.N` when built from a tag `v0.0.6-rc.N`, so that a test build is never
  taken for 0.0.5 or for the final 0.0.6. The deb and rpm packages have the version `0.0.6~rc`
  (`0.0.6~rc.N` from a tag), which dpkg and rpm sort before `0.0.6`, so the final 0.0.6 sorts
  after every test build. The fields that must be plain numbers carry `0.0.6`: the MSI's
  version, the Windows file version, the application manifest and the macOS bundle versions,
  which Apps & features and Finder's Get Info show. The MSI's product name carries the label
  (`MaximaFictionBookEditor 0.0.6-rc` in Apps & features and in the setup dialogs). An
  untagged AppImage embeds no update information and comes without a `.zsync` file, so it
  never updates itself; an AppImage built from a tag `v0.0.6-rc.N` follows every release, the
  next test build and the final alike.
- Help > Check for new version orders a pre-release before its final: `0.0.5` < `0.0.6-rc` <
  `0.0.6-rc.1` < ... < `0.0.6-rc.10` < `0.0.6`, with `rc.N` ordered by N as a number. A
  `+build` part is ignored, and a rebuild of the same version is still not newer. A test build
  therefore learns that its final is out, which 0.0.5's comparison of the numbers alone did not
  tell it (it read `0.0.6-rc.1` as `0.0.6.1`, newer than `0.0.6`); a final release is never
  offered a pre-release, since the check asks for the latest full release.
- A table cell's language (`xml:lang`) is kept and written as a known attribute of the cell:
  scripts see it as `attrs.lang`, where release 0.0.5 kept it in `unknownAttrs` under the key
  `{http://www.w3.org/XML/1998/namespace}lang`. An attribute given both ways - a known value
  and the same name in `unknownAttrs`, such as a span set by a script on a cell whose span text
  was not a number - is written once, the known value winning; 0.0.5 wrote it twice, and the
  saved file was not well-formed. Span values below 1 are kept exactly as written unless they
  are in plain decimal form (`0`, `-1`), so `00` or `-01` no longer become `0` or `-1`.
- With the caret at the start of a paragraph *Add > Table* puts the table before the
  paragraph; release 0.0.5 put it after.
- The row that Tab appends in a table's last cell copies the last row's cell kinds, alignments
  and languages - a header cell gives a header cell, a cell spanning rows from above is copied
  once - and is an undo step of its own; release 0.0.5 copied only the last row's own cells,
  as plain cells.
- The Body view's context menu is now the popup menu of the toolbars, the Source view and the
  Description fields: it is kept inside the window by its measured size, where release 0.0.5
  estimated it, its entries run by their underlined letters, and closing it without running an
  entry gives the focus back to where it was. A right-click leaves the caret where it is, in
  the Source view and in the Body view - there except in a table cell that does not hold the
  selection, where it first puts the caret into that cell; release 0.0.5 moved the caret to
  the pointer or not, depending on timing.
- A disabled table command or *Add > Table* - and *Add > Image* or *Add > Section image* in a
  table cell - names its reason in its tooltip, in the menus, the context menus and on its
  toolbar button, and, for keyboard and screen-reader users, in its accessible description:
  "Delete row: the table has only one row; use Delete table", or, while a script runs, "Merge
  cells: a script is running; wait until it ends", and likewise during a request to the AI
  assistant.
- A paste first replaces the selected text, also when it pastes a table; a selected table or
  picture is replaced by what is pasted. Text or paragraphs pasted into a table cell join that cell
  as one line instead of splitting the table. HTML copied from another ProseMirror-based editor no
  longer counts as the editor's own; only the editor's own clipboard data does.
- The Table bar refuses an id that is not a valid FB2 identifier or that another element of the
  book uses, and a language that is not a language tag, with the reason in the status bar,
  where release 0.0.5 wrote any value. An empty field removes the attribute, and each change is
  one undo step; a value equal to the current one records none.
- The Table bar's *colspan* and *rowspan* now merge cells and split them as *Merge cells* and
  *Split cell* would, asking first when a link would lose its target, and refuse a span past the
  table's last column or row, where they wrote the attribute alone and made rows irregular. Every
  table in the Body view keeps an 8 px right margin for the warning mark.
- HTML tables from other programs are no longer flattened into paragraphs where a table may
  stand (feature 001's edge case on pasting rich text), and when the clipboard holds an HTML
  table with text beside a picture of it, the table is pasted. Cut, Delete and Backspace on a
  selected table now work on a section's only table too, an empty paragraph taking its place.
- Pasting into the book annotation, the source book's annotation and the history of the
  Description view works as in the Body view, so a pasted paragraph no longer brings its
  language, id or style. Each table command and each table paste in these fields is one undo
  step, and typing after it starts a new one; Shift+Tab in a table's first cell moves the focus
  out of the field; Copy and Cut of a block of cells work in these fields.
- Settings file: `session.tableDialog` - the rows, columns, header row and header column last
  confirmed in the *Table* dialog - is new, and the Commands toolbar's stored layout may hold
  the 25 table buttons; a 0.0.5 settings file keeps every value and the new key takes its
  defaults (2 rows, 2 columns, no header row or column). `hotkeys.json` accepts the 24 table
  commands, none of which has a default chord. The core's API minor is 5; every change is
  additive.
- Ctrl+S (Cmd+S on macOS) always saves the book wherever File > Save is available - in every
  view, in the description's fields and on the Document Tree. It is a fixed shortcut of Save; F2
  stays Save's assignable shortcut, and a user's binding of Ctrl+S to another command is
  dropped.
- The browser engine the editor runs in no longer acts on the editor's own page: no key reloads,
  replaces or closes it, and the engine's save-page, print, find-bar and caret-browsing dialogs,
  its new windows and tabs, history, downloads, bookmarks, task manager and - outside developer
  runs - developer tools never appear. Where the editor has a key of its own (Ctrl+P, Ctrl+F,
  F5, F7, Ctrl+W) its command runs. Zoom (Ctrl+plus, Ctrl+minus, Ctrl+0, Ctrl+mouse wheel), full
  screen (F11), paste as plain text (Ctrl+Shift+V) and the editing keys of text fields stay.
- Every web page the interface opens - About's links, the AI assistant's terms, the release page
  of Help > Check for new version - opens in the system browser in one way, through the core.
- Every version's notes start with a short list of its main changes (*In short*), which the
  release text shows first.
- The 142 scripts converted from FictionBook Editor 2.7beta1 follow 2.7.9: 109 are brought up to
  their 2.7.9 versions - names, texts and behaviour -, 27 were already as in 2.7.9 and 6 without a
  2.7.9 counterpart stay. Every script and group has Ukrainian names and descriptions, scripts
  take their 2.7.9 places in the menu, and hotkeys, toolbar buttons and *Last script* keep
  working, as a script's id never changes. A script list written for 2.7.9 finds the scripts by
  their 2.7.9 paths.

### Fixed

- The copyright strings of the Windows file properties (*Copyright* under *Properties >
  Details*) and of the macOS application bundle name the project's licence - "Copyright (c)
  2026 Quark Zimmerman. GNU General Public License version 3 (GPL-3.0-only)." -, as Help >
  About does; both had kept the licence of 0.0.1.
- Carriage returns written in a book as `&#13;` (or `&#xD;`) no longer turn into line feeds
  when the book is saved: the text is written with `&#13;` again, in the body, the annotations
  and the other description fields alike, and reads back unchanged.
- Inline formatting keeps its language (`xml:lang` on `strong`, `emphasis`, `strikethrough`,
  `sub`, `sup`, `code` and named styles), and links keep their `xlink:type`, through opening,
  editing and saving; release 0.0.5 dropped both when a book was opened. Scripts see them as
  `attrs.lang` and `attrs.xlinkType` of the marks; changing a link's target or kind keeps its
  `xlink:type`. Other attributes of these elements are still dropped.
- Pictures and other inline items (unknown inline elements, comments, processing instructions)
  keep the link and the formatting around them through opening, editing and saving, in table
  cells and everywhere else: a picture that is a link (`<a l:href="#s1"><image .../></a>`), or a
  bold one, is written back as read, and bold or a link applied to a selected picture is saved.
  Release 0.0.5 dropped them when a book was opened, and wrote a picture at the end of a link
  outside it. File > Validate also reports a broken link on a picture alone, and
  `mfbe-core roundtrip` counts a lost link or formatting around a picture as a difference.
- Edit > Go to footnote or reference also finds a note reference made of a picture alone, in
  the part of the book on screen and in the rest of a long book.
- Nested formatting of one kind with another name or language is all kept - named styles (a
  `<style name="razryadka">` inside a `<style name="razmer">`), and `strong`, `emphasis`,
  `strikethrough`, `sub`, `sup` and `code` with another `xml:lang` - through opening, editing
  and saving, and written back nested as read; before, the inner one was dropped when a book
  was opened. Nested formatting that is equal to the outer one is still written once.
- Formatting with a name or a language - a named style, or `strong` ... `code` with an
  `xml:lang` - is written around the link it covers (`<style name="2"><a l:href="#n_5"
  type="note">[5]</a></style>`), where release 0.0.5 moved it inside the link and so saved
  valid books as invalid FB2 (the schema allows formatting inside a link only without
  attributes). Such formatting over part of a link is extended over the whole link, and of two
  names or two languages over parts of one link the first one wins; formatting without a name
  or language stays inside the link, and a style without a name is written there as `<style>`.
  The text on screen shows an extension once the book is read again; `mfbe-core validate` and
  `roundtrip` no longer report `schema.invalid` for such books.
- The bundled scripts that rewrite paragraphs through the original editor's HTML notation
  (*General clean-up*, *Broken sentences*, the five interactive clean-ups and *Drama: mark
  speaker names*) keep the language of formatting - nested formatting with two languages
  included -, a link's `xlink:type` and the link and formatting around pictures; *Remove style
  tags* also removes nested named styles and the styles around pictures.
- A field of the Links bar or the Table bar committed its value a second time when Enter
  moved the focus out of it - a selected block picture's new *Href* took two undo steps - and
  committed the typed value after Escape; Enter now commits once and Escape restores the field.
- The Body view shows cell alignment as written: `valign="middle"` and `"bottom"` on a cell, and
  an `align` on a header cell or on its row, were hidden by the default rules, which put every
  cell's text at the top and centred every header cell. Header cells stay centred unless the
  cell or its row sets an alignment.
- New elements that the AI assistant or a script creates no longer take the internal ids of
  elements that an earlier request or script run created - nor, within one request, those of
  the elements the assistant and the scripts it runs created before: every request and every
  script run counts on from the highest such id in the book. Release 0.0.5 counted each from
  `sc_1`, so a later assistant change could land on the wrong element.
- *Customize toolbar*, opened while the editor reloaded its scripts, offers the buttons of
  the scripts the reload adds; before, it kept the list it had when it opened.
- Cancel (or Escape) during a request to the AI assistant now always ends it without a
  change: a cancel while the request's changes were being validated for the commit - in the
  Body view, in the Source view or for an edit asked in the Ask AI popup - could still apply
  them with an undo entry, and a cancel before the core had started the exchange did not stop
  it; a cancel while the request is being prepared now ends it before anything is sent.
- The Body view no longer loses a selection on a busy computer: keys typed right after a
  click that put the focus into the text (Home, Shift+End) could be undone, a menu, a toolbar
  button, a hotkey or a script could still see the selection from before the one just made,
  and a click made just as the spelling marks of a newly opened book arrived could put the
  caret at the start of the book.
- A picture still selected when the Body view comes back from the Description or the Source
  view is shown selected again - the commands acted on it while it did not look selected -
  and the first click on it no longer puts the caret at the start of the book.
- The right-click menu of the Commands toolbar (*Customize toolbar...*) no longer closes as
  soon as it opens after a request to the AI assistant: opening it moved the panes below it
  by a pixel, which scrolled the assistant's activity list, and a scroll closes a popup menu.
- A menu of the menu bar taller than the room below the bar - the *Scripts* menu with many
  script groups - ends inside the window: its padding and border reached a few pixels below
  the window's bottom, so opening the menu scrolled the whole window up by those pixels.
- Ctrl+S offered to save the editor's page as HTML instead of saving the book (issue #5).
- Inline pictures outside table cells were shown as specks about 20 pixels across (issue #4).
  They are shown at their natural size - that of the editor's preview, at most 800 pixels wide -
  scaled down only to the width of the text and never enlarged, and a picture taller than its
  line makes the line taller; in the description's annotation and history too. Pictures in table
  cells and Fast Mode's placeholders are unchanged.
- About's links and the *Yes* of the version check, which opens the release page, did nothing in
  the desktop editor; they open the system browser.
- A picture whose binary was added later - for a reference that had none - or removed and added
  again showed as missing in the Body view until the view was switched; it shows at once.
- A script that replaced a whole formatted word - a symbol table inserting over an emphasised
  word, for example - dropped the word's formatting; the new text keeps it, as typing does.
- 222 defects of the classic scripts, found while converting or rechecking them, are fixed where
  their intent was clear; the conversion notes list each one with the open questions.
- An edit typed while the book was being saved was lost when the save finished, and the book was
  marked saved; the edit now stays and the book stays modified until it is saved again.

## 0.0.5 - 2026-10-23

### In short

- The AI assistant, with free services or your own
- Ask AI about the selection in the Body and Source views
- The assistant lists, explains and runs scripts
- Every request is one undo step and is checked against the schema

### Added

- The AI assistant (feature 005). Settings gains an **AI assistant** page with three choices:
  *Disabled* - the default, so the assistant works only after a service has been chosen
  there -; *Free service (no registration)* with a drop-down of the bundled services that need
  no account and no key, each shown as "name - model" with its limits note in the interface
  language and a link to its terms: OVHcloud AI Endpoints (`gpt-oss-120b`, first, the entry
  the choice starts with) and Pollinations (`openai-fast`); and *My own service and key*.
  *Test connection* sends one small request and reports "answered (model)" or the failure in
  the service's own words. The services come from a list file: the bundled `ai-services.json`
  is always read, never modified by the editor, and a copy of the user's own in the data folder
  (the `user` folder of a portable copy) - created by *Edit list*, applied by *Reload list* -
  adds entries, overrides a bundled entry with the same id (a stale address is corrected without
  an update) or hides one; a malformed user file is reported on the page, entry by entry, and
  the bundled list stays in use. The choice travels with a portable copy. Two further entries
  bundled during development were dropped at the release-day check of 2026-10-23: Kilo Gateway
  (its free tier withdrew the verified model and the replacement answered unstably) and LLM7.io
  (its tool-call round trip answered 502 from the origin at the second exchange in two runs;
  the proof-reading alone passed).
- The first-use notice. Before anything leaves the computer for a hosted service - the first
  request, *Test connection* or *Fetch models* - a notice names the service, says that the
  instruction and the parts of the book the assistant reads will be sent to it, links to its
  terms and offers Yes / No; Yes is remembered per service (and per host, so a list entry that
  redirects a bundled id asks again), the settings page lists the agreements with *Withdraw*,
  No sends nothing. A server on the user's own computer is never asked about; a plain `http`
  address that is not on this computer is accepted with a warning that the text travels
  unencrypted, repeated in the notice.
- The assistant panel. A panel on the right of the view - its width set by a divider and
  remembered in `session.aiPanelWidth`, its visibility in `session.aiPanelVisible`: open at the
  first start and back at every start as it was left. View > AI Assistant (Ctrl+Shift+A,
  Cmd+Shift+A on macOS), a button in the toolbar's View group and the panel's close box show
  and hide it in every mode. While the assistant is *Disabled* the panel is inert - its
  controls greyed, no conversation, a notice that the assistant is disabled with a link that
  opens the settings page - and nothing of the feature is loaded or contacted. With a service
  chosen the visible panel is live, at once when OK is pressed and without a restart: the
  service and model in use and a link to the settings page, the conversation, an activity list
  naming what the assistant did (the parts of the book it read, the changes it made, the
  scripts it ran, the validations, the waits), the phase and the elapsed time while a request
  runs, and the instruction field (Enter sends, Shift+Enter inserts a newline; Send becomes
  Stop; Clear; Undo). Hiding a live panel turns the assistant off, drops the conversation
  (never written to disk) and leaves the editor in its ordinary flow, after a question when a
  request runs. A text answer is shown without a change; an unsure assistant asks back and the
  next instruction continues the conversation; the history is trimmed from the oldest turn
  when it outgrows the service's context, and the panel says so.
- The end line of a request names the count and the place of its changes - "Done: 2 changes
  in the body text", "Done: 1 change in the Description view (book title)", or both - with the
  number of exchanges and the elapsed time. An answer that called no change is marked as words
  only, never as "Done", and when its words claim a change that no operation made the line
  carries the note that none was made - the book is as it was. The assistant is also told that
  a change exists only when an operation confirmed it, and that the book's title means the
  title in the description and the body's own title alike.
- *Ask AI...* in the context menu of the Body view and of the Source view (Ctrl+K) while the
  assistant is on: a popup next to the selection shows how much is selected and which service
  answers, takes one instruction and replaces the selection with the result - emphasis and
  footnote links kept where the service kept them, the replacement selected, *Done* with
  *Undo*; without a selection the paragraph at the caret is the context. A question gets its
  answer in the popup with *Continue in panel*; Escape cancels a running request and leaves
  the document as it was; an outside click closes an idle popup. In the Source view the
  selected XML travels as XML, and the returned XML is applied only when the document stays
  well-formed and valid with it; a selection that cuts into a binary, the stylesheet, the XML
  declaration or the root tag is refused.
- The catalogue of operations: the editor offers the model its operations as an MCP catalogue
  (Model Context Protocol - the open standard by which AI programs discover another program's
  tools), built with the official MCP TypeScript SDK and running inside the editor's own page;
  nothing listens for other programs. 22 tools - the working context, the outline, parts of
  the book, the selection, the description, search, validation and the FB2 schema for reading;
  the selection, a node, a text, every occurrence of a text and the description for changing;
  the scripts for listing, reading, running, proposing and reloading - plus the FB2 schema, the
  script API description, the scripting guide and the bundled example script as resources, and
  two prompts. Oversize material - a selection, a tool result, the history - is split along
  block or outline boundaries within the same request and the same undo step, pre-emptively
  where the service's context length is known and on the service's refusal otherwise; images
  travel as their tags, never as data; the model's regular expressions run in a worker with a
  2-second budget.
- The validity hook: every change the assistant proposes is applied to a working copy and
  checked against the FB2 2.1 schema first - and by the editor's own element rules before the
  round trip. A change that adds a schema error the document did not have before the request
  is refused with the errors (element and position) returned to the model; the third refusal
  of the same change ends the request with nothing of it applied and the errors shown; the
  commit of a request is checked once more as a whole. Pre-existing errors of the book are
  reported as before and never block an unrelated change. The model may read the whole schema
  or one element's content model.
- Scripts through the assistant. The assistant lists the scripts of the effective layers, reads
  their files and runs one nested in its request exactly as the Scripts menu would - the
  script's own dialogs appear, captioned with its name and "run by the AI assistant", its
  changes are validated like every other change and belong to the request's one undo step,
  Cancel on the banner cancels script and request together, a failed script is rolled back and
  the request goes on. It proposes complete script packages: a dialog shows every file in full
  and the target folder and offers *Write*, *Write and run* and *Don't write*; nothing is
  written before the choice, a written script lands in the user scripts folder under the group
  `90_assistant` (ids `assistant/<name>`), is in the Scripts menu at once and has the rights
  and limits of every user script; a bundled script is never modified - a change to one is
  proposed as a new user script - and a script written in the conversation runs only when the
  user asked for it.
- *My own service and key*: the address of any service speaking the OpenAI chat-completions
  format, a key and a model, with *Fetch models* offering the list the service returns (a typed
  name accepted when it lists none) and *Test connection* on the unsaved draft - nothing is
  stored before OK. Red text says the connection is not tested; a successful test turns it
  green with the model's name; an edit of the address, the key or the model turns it red
  again, and the same values are green again when the page is reopened (the record is tied to
  the triple and the core refuses a forged one). A model server on the user's own computer
  (llama.cpp, Ollama, LM Studio; `http://127.0.0.1:11434/v1`) is such a service with an empty
  key: no notice, no network beyond the computer. The key is stored with the settings so that a
  portable copy takes it along, shown masked, replaced by `•••` wherever a service echoes it
  and never written to the diagnostics log; a wrong or missing key is reported in the service's
  own words with a link to the settings page.
- *Disabled* - the default: the editor starts with it, and choosing it again later (OK) brings
  the same state back without a restart and after one: *Ask AI...*, its hotkey, the popup and
  the first-use notice are gone, no request leaves the editor and no code of the feature is
  loaded or runs. What stays is the panel's place: View > AI Assistant, Ctrl+Shift+A and the
  toolbar button still show and hide the panel, inert then and pointing to the settings page.
  Choosing *Free service* or *My own service and key* makes a visible panel live at once and
  brings *Ask AI...* back. Chosen while a request runs, the editor asks whether to stop it
  first.
- Every dialog can be moved by its title bar - with the mouse, a pen or a finger - within the
  window: Settings, the message boxes, the AI popup and the first-use notice, the script
  proposal and the scripts' own dialogs alike (Find and Replace could be moved before). A
  dialog keeps its place while it is open and never leaves the window (a smaller window pulls
  it back in); a moved dialog opens centred again the next time, Find and Replace where they
  were closed, as before; nothing is stored about where a dialog was left. The keyboard -
  Escape, Enter, Tab, the accelerators - works as before.
- Limits and slow services: a service's "wait" - a 429, a 402 or a 503 that names the wait -
  is waited out with a visible, cancellable countdown and the request retried, up to 5 minutes
  per request, and a service that reports its remaining quota in its headers is paced before
  it refuses; a longer wait (a daily quota) ends the request with the advice to try later or
  choose another service. Answers arrive whole with their elapsed time shown; a cut-off answer
  is shown as such and never applied. The document is locked during a request as during a
  script run, with the banner naming the service and model, the current operation, the
  elapsed time and Cancel; Stop reacts within a tenth of a second.
- New libraries: libcurl 8.21.0 (the curl licence) with OpenSSL 3.6.3 on Linux and macOS and
  the system's Schannel on Windows, statically linked in the core, which now sends the
  assistant's requests itself; the MCP TypeScript SDK (`@modelcontextprotocol/server` and
  `@modelcontextprotocol/client` 2.3.1, Apache-2.0) and the schema library zod 4.6.7 in the
  interface, confined to a lazily loaded chunk (`ai-assistant-*.js`) that is requested only when
  the assistant is turned on for the first time; the Mozilla CA certificate bundle (MPL-2.0,
  an aggregated data file with its notice next to it, `resources/certs/`, refreshed by
  `tools/refresh-cacert.py`) in the Linux packages only, as the last fallback of certificate
  verification - Help > About shows its notice there. `THIRD-PARTY-NOTICES.md` lists every one
  of them.
- Core API minor 4 (additive): the `ai.*` family (`ai.services`, `ai.reloadServices`,
  `ai.createUserServices`, and the jobs `ai.complete`, `ai.models`, `ai.test` with the
  phases `connecting` / `waiting` / `receiving`), `app.openUrl`, `doc.fragmentToXml` /
  `doc.fragmentFromXml`, `schema.text`, `scripts.write`, the `ai` settings group,
  `session.aiPanelWidth` and `session.aiPanelVisible`, the error codes 1200-1203 and the test
  hooks `test.aiRequests`, `test.resetAiRequests`, `test.setAiResolve`, `test.setAiTimeouts`
  (hooks-enabled builds only). Service failures are results, never RPC errors, so that a
  service's words never reach the diagnostics log; the core logs a failed request as
  `ai.<kind>` with the method, the kind of target, the host and the status only, and never a
  limit wait or a redirect.

### Changed

- The editor's network use. 0.0.4 made exactly one kind of network request, the check for a new
  version; 0.0.5 makes exactly two - that check, unchanged, and the AI assistant's requests to
  the service chosen in Settings, made only on the user's action (sending an instruction while
  the assistant is on, pressing *Test connection* or *Fetch models*), only after the recorded
  agreement for a hosted service, never while the assistant is off and never under *Disabled*
  (constitution 3.1.1, requester decision of 2026-10-22). The requests carry the instruction,
  the conversation of the session, the working context and the results of the operations the
  model asked for - never image data, never the whole book on the editor's initiative, never
  identifiers, settings or usage data - with the headers `Content-Type`, `Accept`,
  `User-Agent: MaximaFictionBookEditor/<version>` and `Authorization` only when a key is
  configured. The core takes its proxy from the environment (`https_proxy`, `http_proxy`,
  `all_proxy`, `no_proxy` and their upper-case forms; loopback always direct), verifies
  certificates through the system store on Windows (Schannel) and macOS (SecTrust) and on
  Linux through `SSL_CERT_FILE` or `CURL_CA_BUNDLE`, the distribution's bundle or, last, the
  shipped Mozilla bundle; verification is never relaxed, TLS 1.2 is the minimum, only `http`
  and `https` are reachable, no redirect is followed (a 3xx is reported and the user corrects
  the address), a request body is capped at 8 MiB and a response at 16 MiB.
- The script run lock is generalised into a run session shared by script runs and AI requests:
  the quiet lock of 0.0.3 - typing, pasting and the document-changing commands refused, the
  banner above the document in every view, the status-bar line, Cancel - now has a holder of
  either kind, the banner shows the script's name or the service and model with the current
  operation, one session at a time holds the lock so that a script cannot start during an AI
  request and vice versa, and every session ends either in a commit recorded as one undo entry
  or in a discard that restores the document and its modified flag. Exit and the window's close
  button ask whether to cancel the running request as they ask about a running script. No
  script's behaviour changes.
- The Commands toolbar's View group gains the AI Assistant button after the three view buttons.
  A customised toolbar layout stored by an earlier release does not gain it by itself:
  *Customize Toolbar* adds it and *Reset* restores the default order with it; the button shows
  and hides the panel in every mode, under *Disabled* too. The two hotkey tables gain
  Ctrl+Shift+A (View > AI Assistant) and Ctrl+K (Ask AI...), rebindable like every other;
  Ctrl+Shift+A shows and hides the panel in every mode, while Ctrl+K does nothing under
  *Disabled* and is absent from the Hotkeys page then.
- Settings file: the `ai` group (`ai.mode` with the default `disabled`, `ai.freeServiceId`
  with the default `ovhcloud`, `ai.custom.address` / `ai.custom.key` / `ai.custom.model`,
  `ai.customVerified`, `ai.agreements`), `session.aiPanelWidth` (360) and
  `session.aiPanelVisible` (`true`: the panel is open at the first start and written, like
  `session.treeVisible`, when it is hidden or shown) are new; a 0.0.4 settings file keeps every
  value and the new keys take their defaults. The core's API minor is 4; every change is
  additive.

## 0.0.4 - 2026-10-21

### In short

- The Document Tree pane can be resized
- Other persons in the Description view
- Description import from another book and export as FBD
- A proposed file name for new books
- Annotation and history back at the top of the Body view
- The caret and the selection carried between the Body and Source views
- Restore position and the keyboard layout switch fixed

### Added

- The Document Tree pane can be made narrower or wider: a divider between the pane and the
  view area - the Body, Description or Source view, whichever is shown - is dragged with the
  mouse, both sides are laid out again as it moves, the pane never goes under 160 px and the
  view never under 320 px, and the width is kept for the next start (`session.treeWidth`,
  260 px until you change it). View > Document Tree hides the pane and the divider together
  and brings them back at the same width. Resizing is not a change to the book and works
  while a script runs.
- Other persons in the Description view. The title-info group gains, after Translators, an
  "Other persons" list - empty for a new document - where a person is added with a role
  chosen from the six the Maxima Library knows (Illustrator, Editor, Compiler, Designer,
  Commentator, About the author) and the three names, and removed again; the Authors and
  Translators lists are unchanged. The entries are written exactly as the library and the
  Maxima FBD Maker write them - one `custom-info` element per person with the library's
  `info-type` and `Last_name First_name Middle_name` text, no `.` added to a one-letter
  name - so a book made with the editor arrives in the library with its roles; a file's
  existing entries are shown in the list and written back character for character while
  the list is not edited, and the library's record-number entries (`mlseriesid` and the
  like) stay plain Custom info rows. A person without a last name is marked, since the
  library would read the first name as the last name.
- File > Import > Description from FictionBook file...: imports the description of another
  `.fbd` or `.fb2` file into the open document. The file is read exactly as Open reads a
  book (every encoding, 2.0 or 2.1, with or without a body; a malformed file or a file that
  is not a FictionBook document is refused with a message and nothing changes). Into a
  freshly created document whose description has not been touched everything is imported
  at once; otherwise a dialog lists the entries found - genres, authors, book title,
  annotation, keywords, date, cover (with a small picture), language, source language,
  translators, sequences, other persons, source title info, document info, publish info
  and the custom info rows - each with an unticked checkbox and its value, and Import,
  disabled while nothing is ticked, replaces exactly the ticked entries, each list as a
  whole. The import is one undo step, the status bar counts the entries, the active view
  stays, and image data crosses inside the editor's core - the same cover imported twice
  is stored once.
- File > Export > Export as FBD...: writes the description of the open document, as it is
  in the editor at that moment, as a stand-alone FBD file - the whole description with the
  cover and the other images it refers to, and one empty section in place of the text, so
  the file passes FB2 2.1 validation. Always UTF-8, validated first with Save's own "export
  anyway?" question, written atomically, never over the open document's own file; the open
  document, its file and its Recent Files entry stay as they were.
- A proposed file name. Save As (and Export as FBD) for a document that has never been
  saved proposes "Last name First name - Book title" in the book's own letters - the first
  author when there are several, "Untitled" in the interface language when there is neither
  title nor author - cleaned of the characters no file system accepts, cut to 120
  characters and 200 bytes, and handed to the system's dialog as Unicode on every platform,
  so a Cyrillic name comes out with the same letters on a Windows with a German locale. The
  encoding asked for in the dialog applies to the document's content alone, as before.
- Settings > Other > Open File > "Switch keyboard layout when a document is opened" with the
  layout chosen from the system's list: every time a document is opened - at start, with
  File > New, Open, Recent Files, a double-click or a dropped file, the restart after a
  language change, the reload of a changed book - the editor switches its own window to
  that layout. The original FictionBook Editor switched once at start-up; a tester whose
  system starts with a German layout asked for the switch on open. Only a layout the system
  already offers is ever activated, nothing is installed or changed in the system, and a
  layout removed later is shown as "(not installed)" and ignored. Works on Windows and under
  X11 on Linux; in a Wayland session, where the system offers an application no way to
  switch the layout, the option is shown greyed out with the note "The system offers no way
  to switch the layout" (requester decision D2 of 2026-10-20; the desktop's own switch of
  GNOME and KDE is a candidate for a later release); macOS best effort.

### Changed

- The annotation and the history are back at the top of the Body view and in the Document
  Tree, where the original FictionBook Editor had them. Two framed blocks captioned
  "Annotation" and "History" sit above the first body - the same text as the Description
  view's annotation and history fields, which stay as a second place to edit it - and the
  tree lists them above the bodies, with View and View Source. Typing, Find, Replace, the
  Words tool, spelling and Undo cover the blocks like the body; a selection across a block
  boundary can be copied but not deleted or cut; a block can hold paragraphs, subtitles,
  empty lines, poems, cites and tables but no section; an annotation or history that is
  present but empty in the file is kept exactly as read until one of its two editors is
  used (0.0.3 dropped it on save), and a block that was never in the file is not written
  while it stays empty.
- The browser engine's own spell checker is switched off everywhere, so no mark appears in
  the Description view or in any dialog or text box, whatever dictionaries the system has:
  the editor's own checker - its dictionaries, its marks, its Spelling dialog - covers the
  book's text in the Body view, the annotation and history blocks included, and nothing
  else. The Spelling command and the "Highlight misspelled words" toggle stay available in
  every view as before, and the dialog checks the Body text wherever it is started.
- "Restore position" reworked. The place is remembered on every route that leaves a
  document - New, Open, Recent Files, a file forwarded by the system, every save, Exit, the
  window's close button, the restart, the reload of a changed book - and restored on every
  route that opens one, in the Body view without switching the active view, scrolled into
  view. It is kept by the element's place in the document and the character offset, so it
  survives a visit to the Source view and the next start, in `positions.json` - a record of
  its own beside Recent Files holding the 100 files most recently remembered (0.0.3 kept it
  in the ten-entry Recent Files list, under session-bound identifiers that a Source visit or
  a restart invalidated) - and compared as the platform compares file names. A file that
  changed meanwhile puts the caret in the paragraph now at that place, or at the start.
  Clear Recent Files is unchanged. The core's `doc.caret` method is deprecated in favour of
  `doc.position` (API minor 3; a legacy `caret` in `recent.json` is converted once).
- The caret and the selection travel between the Body and the Source view. Switching to
  Source puts the caret, or the selected range, on the same characters of the XML and
  scrolls them into view; switching back selects the same text in the Body view, also after
  the Source text was edited (the position is mapped through the text actually parsed). A
  place without a Body equivalent - the prolog, the description, a binary - lands at the
  start of the document. The mapping is recorded by the core while it writes or parses the
  Source text and costs about a millisecond on a 10 MB book.
- Settings file: `session.treeWidth`, `other.switchKeyboardLayout`, `other.keyboardLayoutId`
  and `other.keyboardLayoutName` are new; a 0.0.3 settings file keeps every value and the
  new keys take their defaults. The core's API minor is 3; every change is additive.

### Fixed

- Titles and subtitles are centred in the Body view (tester's complaint 1). The Body view's
  generic paragraph rule, of the same weight as the title rule and written after it, won the
  cascade, so body, section and poem titles - and titles inside epigraphs and cites - were
  justified and indented like ordinary paragraphs; subtitles were centred already. The same
  defect had defeated the rule for the lines of a stanza, which are left-aligned again with
  no gap between them (requester decision of 2026-10-20); nothing else in the rendering
  changes, in either theme and with any body font.
- A text selected in the Body view, and the caret, are no longer lost when switching to the
  Source view (complaint 2) - see "The caret and the selection travel" above. The Source
  round trip after a Body edit also keeps the selection on the right node: the core's
  snapshot of the document is refreshed when the Source text is produced, so the remap of
  the next parse follows the model the text was made from (requester decision of
  2026-10-20).
- Spell checking no longer marks words in the Description view (complaint 3) - English words
  in a Russian book's publisher or keywords, for instance - see "The browser engine's own
  spell checker" above.
- The setting that switches the keyboard layout when a file is opened, which the tester
  remembered from the original, exists again (complaint 4) - see "Switch keyboard layout
  when a document is opened" above.
- "Restore position" restores the position (complaint 5) - see "Restore position reworked"
  above. Two defects found on the way are fixed with it: a caret placed while another view
  was active was not scrolled into view when the Body view was next shown, and the session
  settings written shortly before Exit (the pane width among them) could be lost because the
  debounced save had not run; the quit flow now flushes it.

## 0.0.3 - 2026-10-17

### In short

- Ukrainian interface and spelling dictionary
- Spelling dictionaries from a folder
- Scheduled check for a new version
- Desktop shortcut option in the Windows installer
- Tag completion in the Source view
- A running script is clearly shown
- The window reopens where it was closed

### Added

- Ukrainian interface, as the original offered: Settings > View lists System default, English,
  Russian and Ukrainian, and a first start on a Ukrainian system is in Ukrainian. Every menu,
  dialog, tooltip, message, file-type name, genre name, language name and symbol name exists in
  Ukrainian - the original editor's own Ukrainian wording wherever it had the text, the rest
  translated from the Russian texts - with access keys unique in every menu and dialog; the
  desktop shell's own right-click menu and the save dialog's encoding label follow. Script
  groups named in Ukrainian in their `group.json` show that name; the bundled scripts' own
  messages, prompts and forms stay as the scripts have them (English under the Ukrainian
  interface), while the buttons and captions the editor adds are Ukrainian. The automated
  parity check covers the three catalogues.
- Built-in Ukrainian spelling dictionary (`uk_UA`, the dict_uk dictionary): books in Ukrainian
  are checked, suggestions offered, words with the apostrophe handled, in every package without
  a download. The dictionary is run-time data the editor only reads and ships as an aggregate
  with its Mozilla Public License 1.1 notice, shown in Help > About like the other notices.
- Spelling dictionaries from a folder. Settings > View shows the dictionaries folder - the
  per-user folder of an installed editor, the `dictionaries` subfolder of the `user` folder of
  a portable one, or a folder of your own - with "Open dictionaries folder", which creates it
  when needed; a Hunspell `.aff`/`.dic` pair copied there (the dictionaries LibreOffice and
  Firefox use, any encoding the editor reads: UTF-8, UTF-16, Windows-1251/1252, ISO-8859-1/2/5/15,
  KOI8-R) is in effect after Apply or the next start, without administrator rights. The list
  "Dictionaries in effect" names every dictionary with its origin and every file the editor
  could not use with the reason - a missing partner file, an unreadable file, an encoding it
  cannot convert, a pair whose tag a built-in dictionary already has (built-in dictionaries are
  never replaced). Help > About lists every dictionary in effect with its origin and notice.
- Check for a new version on a schedule: Settings > Other > Version check offers at every
  start, once a day, once a week, once a month (the default, also for settings files of 0.0.2)
  and never. When the chosen interval has passed since the last answered check, the editor
  makes the same single request as Help > Check for new version in the background once the
  window is usable, and speaks up only when a newer version exists - after any open dialog,
  never over a script run or a file dialog; the latest version and a failed check are silent,
  and a failed check is retried at the next start. The manual command works as before; both
  record when they got an answer, in the per-user settings or the portable `user` folder.
- Windows installer: "Create a shortcut on the desktop", ticked by default as in the original's
  installer; the shortcut carries the editor's name and icon, goes to the desktop of all users,
  is removed by uninstalling, and an upgrade keeps the choice. Unattended installations choose
  with `INSTALLDESKTOPSHORTCUT=1` or `=0` (`msiexec /i <msi> /qn INSTALLDESKTOPSHORTCUT=0`).
- Tag completion in the Source view: after `<` the editor offers the FB2 elements the schema
  allows inside the enclosing element (every element where the enclosing one cannot be
  determined, the root element only at the root); after `</` only the elements open at the
  cursor and not yet closed, innermost first, each completing to the whole closing tag. Enter
  and Tab accept, Esc dismisses, typing filters, Ctrl+Space (the "Complete tag" hotkey,
  rebindable in the Hotkeys settings) asks on demand; nothing is offered inside comments,
  processing instructions, CDATA, attribute values or binary data. The "Tag completion" switch
  of Settings > View > XML source editor turns it off. In a 10 MB book the list appears well
  within its 300 ms budget (about 130 ms on the development host) and typing stays responsive.

### Changed

- A running script is unmistakable. A banner above the document - in every view, with the
  status bar shown or hidden - shows the script's name, the elapsed time, the progress it
  reports ("phase - done/total (NN %)", or the bare count without a total), a moving busy sign
  and Cancel; the status-bar line of 0.0.2 stays. The document is under a quiet lock: nothing
  is greyed and the places the script highlights stay visible, but typing, pasting, dragging
  and deleting are refused in the Body, Source and Description views and in the Document Tree,
  and every command that changes the document, switches the view, opens or saves a file (New,
  Open, Recent files, Reload, Save, Save As) or opens Settings or the Hotkeys configuration is
  unavailable; no second script can start. Reading, scrolling, selecting, copying, Find, Find
  Next, the incremental search, the Help menu, About and Exit stay available, and the pointer
  shows the busy state only while the script computes, not while it waits in its own dialog.
  When the run ends the status bar says "finished in N s", and a run longer than 5 seconds also
  ends with a short notice in the work area that disappears by itself and never takes the
  focus. Exit and closing the window during a run first ask whether to cancel the script. The
  scripting guide describes what is available while a script runs; no bundled script's
  behaviour changes.
- Closing the window by its title-bar button (or a system shutdown) runs exactly the Exit
  flow: the cancel-script prompt while a script runs, then "Save changes to X?" - Yes saves and
  closes, No closes without saving, Cancel keeps the editor open with nothing lost. A close
  request that arrives behind an open dialog (New/Open prompt, Settings, a file dialog) is
  ignored until that dialog is finished, like a native window behind its modal dialog.
- "Restart now?" after a language change restarts the editor, as the original did. Yes - after
  the usual save prompt, whose Cancel abandons the restart - closes the editor and starts the
  same program again from the same place with its own start-up options, the same data folder
  (a portable copy stays portable), the open document, the same window position and size
  (maximised if it was) and the new language; a new document never saved is not carried over.
  The new copy starts only after the old one has fully exited. When the editor cannot start
  itself again it says so and stays open. In 0.0.2 Yes only closed the editor.
- Dates follow the system's regional settings. "Today" in the Description view writes today's
  date into the date value as `YYYY-MM-DD` and into the date text in the long date form of the
  operating system's regional settings without the day of the week - "17 октября 2026 г." on a
  Russian Windows, "17 жовтня 2026 р." on a Ukrainian one, "October 17, 2026" on a US-English
  one, "17 октября 2026" on a Russian Linux - replacing whatever both fields held (0.0.2 kept an
  existing text and wrote English month names). The document date the editor fills in when it
  loads a document with an empty date is written the same way. When the system has no regional
  settings the interface language's long form is used. The text stays free text, saved as
  written.
- Licence policy: run-time data files the editor only reads and never combines into the
  program - spelling dictionaries - are aggregates: their licence must allow free
  redistribution with notice (the Ukrainian dictionary's MPL 1.1 does), the licence check lists
  them in their own section of `THIRD-PARTY-NOTICES.md`, and their notice ships next to the file
  and is shown in Help > About.
- Menus stay inside the window: a submenu that does not fit to the right of its item (the
  Scripts groups under the longer Ukrainian labels, already the case in Russian at 1280 px)
  opens to the left, a menu that does not fit below moves up and scrolls when the window is
  too small, and the Document Tree's context menu is placed by its measured height.
- Room for longer labels, found by a screenshot pass over every screen in the three languages:
  the Settings > Other checkbox labels, the Hotkeys page with the scripts group, the About
  dialog's "Open log folder" button beside a long log path, the Customize Toolbar lists and the
  Words dialog's count column no longer run into their neighbours or clip; labels wrap or end in
  an ellipsis inside their column, the Customize Toolbar dialog is as wide as Settings.

### Fixed

- The window opens where it was closed. 0.0.2 recorded the window position and size at every
  change but never applied them, so every start opened a centred 1200 x 800 window; the
  placement - maximised state included, as the original restored its window placement - is now
  applied at every start and clamped to the visible screen.
- Closing the window by its title-bar button no longer skips the editor's quit flow: in 0.0.2
  unsaved changes were lost without a prompt and a running script was torn down silently.
- A book whose language has a region the dictionaries do not know (`de-AT`, `pt-BR`) is checked
  with the dictionary of its language (`de_DE`); 0.0.2 found no dictionary for it.
- A dictionary whose `.aff` names an encoding the editor cannot convert is reported in Settings
  as unusable instead of being read as UTF-8 (0.0.2 fell back silently, with a line in the
  log); a removed or replaced dictionary file is dropped when Settings are applied instead of
  staying in use from the cache.

## 0.0.2 - 2026-10-15

### In short

- Check for a new version from the Help menu
- Toolbars customised as in the original
- Your own blank book template
- A new untitled document at start-up
- Published under the GNU General Public License version 3
- Fixes to start-up on Windows, menus, Find and Replace, and file dialogs

### Added

- Help > Check for new version...: asks the project's release page for the latest published
  release and names a newer one, offering its page in the system browser; otherwise "You have
  the latest version", and "Can't connect to server" when the answer does not come. This is
  the editor's only network request, made only when the command is chosen. The About dialog
  links to Maxima Library.
- Toolbars are customised as in the original: a right-click on the Commands or the Scripts
  toolbar offers "Customize toolbar...", which adds, removes and orders the buttons and
  separators and restores the original layout; a button also moves when dragged with Shift
  held, or leaves the toolbar when dropped off it, and a double-click on the toolbar opens the
  dialog. Each toolbar keeps its layout for the next start. The Scripts toolbar starts with
  "Last script" alone, as the original's, and offers every script with an icon by its name.
- A `blank.fb2` of the user's own - in the template folder chosen in Settings > Other, the
  per-user data folder or the portable folder - is the template of new documents, as written,
  without administrator rights; one that cannot be used is named and the built-in template
  used. Settings > Other shows the template in effect and opens its folder.

### Changed

- Like the original, the editor shows a new, untitled document at start-up when no file is
  named, and File > New gives the same: the original's blank document, element for element
  (0.0.1 started with an empty window and used a rewritten template). As the original did,
  the editor fills in the document id (new documents), version, program used and document
  date when a document is created or opened, without marking it modified.
- Licence: the editor is now published under the GNU General Public License version 3
  (GPL-3.0-only), the licence of the original FictionBook Editor, whose scripts, icons, genre
  and symbol lists and blank document it includes (0.0.1 was published under the MIT
  licence). The original's copyright notices and contributor list ship as `CONTRIBUTORS.txt`
  and are shown in Help > About with the GPL notices, the bundled scripts carry their
  authors' notices again, and the packages include the licence text of every third-party
  component under `share/doc/mfbe/licenses/`.
- The portable Windows package keeps everything it stores - settings, recent files, logs, the
  browser cache, the custom dictionary and the user's own template, genres, scripts and
  dictionaries - in its `bin\user` folder and nothing in the user's profile, so the copy moves
  with its folder, to another computer or onto a USB stick; the installed package is unchanged.
  The settings a 0.0.1 portable copy kept in the profile are not carried over.

### Fixed

- Windows: the editor, installed or portable, no longer ends at start-up when the user's
  profile folder or the program's folder has letters outside English - every Cyrillic user
  name on Russian Windows. The shipped `mfbe.exe` lacked the editor's manifest, so Windows ran
  it with the legacy code page and the folder names were converted wrongly; the manifest is
  now in the executable and every conversion between file names and text is explicit. Started
  as administrator, the installed editor no longer leaves a `debug.log` in its program folder.
- Every menu item is readable without moving the pointer over it. The items of submenus -
  every Scripts group, File > Recent Files - and of the Body context menu took the colours of
  the item or view around them, white on white or the Body's text colour; menus now carry
  their own colours, also in the dark theme and with Windows contrast themes.
- Find and Replace in the Body view select each match in the text and scroll it into view; in
  0.0.1 a search only seemed to move the Document Tree. As in the original, the dialogs stay
  open beside the text: they move by their title, the document stays usable while they are
  open, and the next one opens where the last one was closed. A search starts from the
  selection and continues from the other end with a beep; Replace and Replace All stay
  undoable, also in large books; the Source view uses the same dialogs.
- Non-breaking spaces look like ordinary spaces by default, as in the original; 0.0.1 marked
  each one with a degree sign drawn over the next word. The markers to choose are the
  original's (□ ▫ ◦), drawn in place in paragraphs, verses, epigraphs, titles, the annotation,
  the history and the Source view, and they copy, paste and search as the character does. A
  degree sign stored by 0.0.1 reads as the plain space.
- Scripts: the bundled clean-up scripts run in seconds again. General clean-up takes about a
  second on a typical 1 MB book instead of about 8 seconds, and about five seconds on a 10 MB
  book. Each change a script made used to go through the editor and the whole book one at a
  time; a run now works on its own copy of the book, which replaces the book once at the end.
  While a script runs, the status bar shows its progress and a Cancel button, which also works
  while the script is asking a question. The book cannot be edited until the run ends. Cancel
  and script errors leave the book exactly as it was, and one Undo takes back the whole run
  however many changes it made (in 0.0.1 a large run could not be undone completely).
- File dialogs offer book files again. File > Open lists only FictionBook books, with
  "FictionBook files (*.fb2)" selected and "FictionBook descriptors (*.fbd)" and "All files
  (*.*)" one click away. Save As and the image, cover, binary object, "Save image as" and
  custom dictionary dialogs offer the original editor's file types too, named in the interface
  language, and `BOOK.FB2` counts as a book. Save As opens on the book's own file - a new book
  in the folder last used, or in Documents - with the encoding choice inside the dialog again
  and the book's encoding selected; the dictionary dialog proposes the current dictionary.
  While a file dialog is open the editor takes no input, as behind any dialog. The dialogs
  0.0.1 took from its browser engine dropped named file types and listed every file; the
  editor now shows the operating system's own dialogs (Windows, GTK on Linux, macOS).
- A file dialog left open for more than 30 seconds no longer makes opening or saving fail.
  The interface gave up waiting for the dialog's answer after 30 seconds; it now waits until
  the dialog is closed.
- No right-click offers web-page options (save image, open in a new tab, reload, inspect and
  the like). Each place shows the original's menu for it - the Body menu in the Body view and
  in the Description fields, the source editor's edit menu in the Source view, the edit menu
  of a text box in text boxes - or nothing; toolbar icons can no longer be dragged or selected
  as pictures.
- Paste from the menus works in the desktop editor: Edit > Paste, its toolbar button and the
  right-click menus waited for a browser permission that was never given, so in 0.0.1 Edit >
  Paste in the Body view did nothing. As in the original, Edit > Cut, Copy and Paste and their
  toolbar buttons also act on the Source view and on the Description view's fields; 0.0.1
  kept them disabled there.

## 0.0.1 - first public build

### In short

- The first public build of Maxima Fiction Book Editor
- System, light or dark theme
- A portable ZIP for Windows next to the installer
- The original's scripts in a sandbox

A complete re-implementation of the classic FictionBook Editor for Windows 10/11,
Linux (Ubuntu 22.04+, X11 and Wayland) and macOS (best effort), with the same
three views (Description, Body, Source), Document Tree, menus, dialogs,
hotkeys, spell checking (English and Russian), the Words tool and user scripts.

### Added since the first build

- Settings > View > Theme: *System* (follows the operating system), *Light* or *Dark*;
  the whole interface, the Body view and the Source editor switch immediately.
- Files that are not FictionBook documents (plain text, other XML, binary files) are
  refused with a message instead of being loaded; malformed FictionBook files still open in
  the Source view for repair. The Open dialog proposes `*.fb2` first, then `*.fbd`, then
  all files.
- Windows: the executable carries the editor's icon and version information (Start menu,
  search, taskbar, Open with); the installer installs into Program Files for all users.
- Windows: a portable ZIP next to the installer: unzip it anywhere and start `bin\mfbe.exe`;
  no installation or administrator rights needed.

### Fixed since the first build

- Linux: the editor no longer stops at start-up with "munmap_chunk(): invalid pointer" on
  desktops whose GTK theme uses PNG images (Linux Mint's Mint-Y themes, for example); the
  `.deb`, `.rpm` and AppImage were all affected.
- Linux: the editor looks for its libraries only in its own folder, never in the folder it is
  started from.
- Windows: the editor no longer needs the Microsoft Visual C++ Redistributable; on PCs without
  it, it could not start ("VCRUNTIME140.dll was not found").

### Behaviour that differs from the original editor

- Files are written as FictionBook 2.1 in UTF-8 by default (or the encoding
  chosen when saving); description elements are normalised to the 2.1 order.
- Images are stored as JPEG or PNG only: other formats are converted when the
  book is saved (JPEG quality and PNG-for-transparency rules are settings).
- Unknown elements and attributes are preserved and shown as read-only
  "unknown element" blocks in the Body view; they can be edited in Source.
- Scripts run in a sandbox with a documented `mfbe` API (ES2023 modules);
  they cannot reach the file system, the network, the clipboard or the editor
  window. Bundled scripts are read-only; user scripts live in the user folder
  and are purely additive.
- The genre list is extensible through `*.genres.tsv` files in the user
  folders; the standard list is always present and never changed.
- No autosave/crash recovery, no `.fb2.zip` support, no update checker, no CHM
  help, no keyboard-layout switching, no plugin (COM) interface and no
  Explorer shell extension in this release.

### Legacy scripts

147 scripts of the original distribution were ported (142 packages); five were
dropped because they need capabilities the sandbox does not grant (clipboard,
file system, IE-specific redraw, a drag-and-drop tree editor superseded by the
Document Tree, and a reading mode that belongs to the viewer). The details per
script are in `docs/scripting/conversion-notes.md`.

### Known limitations

- Linux: on systems that restrict unprivileged user namespaces (Ubuntu 24.04+),
  the AppImage runs without the Chromium sandbox and says so in the error log;
  the `.deb`/`.rpm` packages ship an AppArmor profile and the SUID helper
  instead.
- macOS packages are unsigned: see `docs/installing.md` for the one-time
  "Open Anyway" step.
- Windows and macOS packages are built by CI only; the Linux build is the one
  exercised end to end on the development host.
