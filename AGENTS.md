# Maxima Fiction Book Editor — guidance for AI agents and contributors

Read first: `.specify/memory/constitution.md` (workspace `~/maxfbeditor`, version 3.5.0) — six
principles (specification first with the original as reference, headless testability, native
core behind a versioned contract, round-trip safety, fenced scripting, GPL-3.0 licensing /
fully offline with exactly three disabled-by-default opt-in exceptions: the version check,
the AI assistant the user turns on in feature 005, and the Maxima Library Lookup Service v2
integration in feature 021). Fenced scripting (principle V, 3.2.0): a script has no file system,
network, other processes, storage, nested workers or editor HTML of its own; the editor does four
things at its request (feature 007): (a) plain-text clipboard read and write, reading only in a
run the user started, (b) saving text, or the open book's binaries, to files the user picks in a
Save or folder dialog, (c) a display-only report window, (d) running another script of the menu
as part of the same run (one undo step, one Cancel, at most 8 deep). The design artifacts live in `~/maxfbeditor/specs/<feature>/` (spec,
plan, research, data-model, `contracts/` = the JSON-RPC, document-model, script API, resource
formats and CLI contracts; feature 001 holds the base contracts, later features their additive
changes).
Original FictionBook Editor sources: `~/maxfbeditor/reference/` — a reference and source of
examples where a specification points to it or leaves a behaviour open; since 2026-10-17 the
editor no longer needs to match the original (requester decision, constitution 3.0.0).

## Layout

| Path | Owner | Notes |
|------|-------|-------|
| `core/` | C++20 library `mfbe_core` + `mfbe-core` executable | no UI, no CEF; talks JSON-RPC over loopback |
| `core/src/ocr/` | offline OCR catalog & language table (feature 020) | layered `.traineddata` lookup (`resources::Kind::ocr`: custom folder -> user/portable -> bundled; higher layer overrides lower layer), binary header validation, `ocr.report`; never links Tesseract/Leptonica |
| `core/src/pdf/reader/` | isolated PDF reader child `mfbe-pdf-reader` (features 016, 020, 025) | Poppler + Leptonica + OpenMP-free/curl-free Tesseract (linked exclusively here, never in `mfbe_core`/`mfbe-core`); strict zero-OCR fast path on text-only and editor-exported PDFs; `--stop-before-ocr` interactive import handshake and persistent `--interactive` NDJSON worker for Manual OCR mode |
| `core/src/archive/streaming_zip_writer.cpp` | shared streaming ZIP64 atomic writer (features 022, 025) | 64 KiB zero-copy raw pass-through and sibling atomic replace shared by FBD ZIP packages and `.fb2ocr` projects |
| `core/src/ocr_project/` | Manual OCR project engine (feature 025) | `.fb2ocr` hardened XML/ZIP container (`project.xml` DEFLATE + `source.pdf` STORE), `OcrInteractiveWorker` crash-recovery controller, `OcrProjectSession`/`OcrProjectRegistry` with `<= 128 MiB` disk LRU render cache, `OcrFb2Assembler`, `OcrTemplatesStore`, and `ocrProject.*`/`ocrTemplates.*` RPC + `/ocr-project/:sessionId/render` HTTP route |
| `ports/tesseract/` | vcpkg overlay port for Tesseract (feature 020) | builds offline Tesseract with `-DOPENMP_BUILD=OFF` and `DISABLE_CURL=ON` so Windows `/MT` builds need no `vcomp140.dll` and OCR never opens a network socket |
| `core/src/net/` | outbound HTTP client (`libcurl`) | the core's only outbound path (features 005, 021); transport policy never relaxed (no redirects, verification on, TLS 1.2+, `http`/`https`, env proxies with loopback direct); a service failure is a result, never an `RpcError` |
| `core/src/lookup/` | Maxima Library Lookup Service v2 integration (feature 021) | disabled by default; uniform AES-256-GCM encrypted read-only token store (`<Data>/maxima-lookup-token.json` + `<Data>/maxima-lookup.key` `0600`, Windows CNG `bcrypt` / OpenSSL `EVP`), v2 HTTP client over `mfbe::net::perform`, server-side test gate, and 4-thread async lookup worker pool |
| `core/src/package/` | FBD ZIP Package engine (feature 022) | payload file validation (FB2/FBD/archive/duplicate-stem refusal), top-level ZIP inspection & auto-detection, streaming atomic ZIP writer (raw pass-through for unchanged payloads and non-managed entries on in-place Save), and `FbdPackageSession` / `package.*` RPC handlers |
| `core/src/docx/` | DOCX container, security sniffer, reader & atomic writer (feature 023) | OLE2 `.doc` vs encrypted `.docx` sniffing, `.docm` refusal, stray macro stripping (`vbaProject.bin`), zip-bomb & traversal limits, `libxml2` `XML_PARSE_NONET` pre-write self-check, atomic `.docx` (XML deflate + media store) and `<stem>.zip` (`.docx` store + `.fbd` deflate) writer, and `docx.write.*` / `docxImport.*` RPC + HTTP routes |
| `app/` | CEF shell `mfbe` | thin: window, dialogs, launch args |
| `ui/` | TypeScript/React/Vite | ProseMirror body editor, CodeMirror source view |
| `ui/src/features/docx/` | DOCX export, import & reversible round-trip (feature 023) | lazy chunks `docx-export` (`export/`), `docx-import` (`import/`), and `docx-shared` (`shared/`) isolated from startup and `epub`/`mobi`/`pdf` chunks (`tests/unit/docx/chunk.test.ts`); static commands, options dialog, `docxSettingsSchema.ts`, and `DocxPage.tsx` stay in the main bundle |
| `ui/src/features/package/` + `ui/src/views/package/` | FBD ZIP Package editing mode (feature 022) | central `packageModePolicy` allow-list gate, `packageSessionModel`, `packageCoverSync` (Hybrid single `cover.<ext>` enforcement), `PackageFilesSidebar`, `PackageActiveFileBar`, `NewSplitButton`, and `packageCommands` lifecycle bridge |
| `ui/src/features/ocr/` + `ui/src/views/ocr/` | Interactive Manual OCR Editor mode (feature 025) | lazy `ocr-editor` chunk (`features/ocr/workspace/` + `views/ocr/`, `tests/unit/ocr/chunk.test.ts`); static seams `ocrModePolicy`, `ocrSessionModel`, `ocrPreviewUrls`, `index.ts`, and `views/description/OcrCoverPreview.tsx`; `OcrModeChoiceDialog.tsx` lives inside `pdf-import` to prevent cross-chunk static imports |
| `ui/src/features/help/` | offline localized Help viewer, search engine & version check (feature 028) | lazy chunks `help-viewer` (`viewer/`), `help-search` (`search.ts`), and `help-data-{en,ru,uk}` (`virtual:mfbe-help/*` compiled from `help/`) completely independent of `ai-assistant`; static entry (`index.ts`, `versionCheck.ts`) stays in the main bundle (`tests/unit/help/chunk.test.ts`) |
| `help/` | bundled trilingual (`en`, `ru`, `uk`) Help knowledge base (feature 028) | `manifest.json` + compact `<= 4096`-byte Markdown topics parsed by `tools/help/parser.mjs` and verified by `node tools/help-check.mjs` (CI hard gate) |
| `ui/src/ai/` | the AI assistant (feature 005) | chunk rule: `index.ts`, `address.ts`, `testHooks.ts`, `agreements.ts` are static (main bundle); **everything else** in the folder, plus the MCP SDK and zod, is the lazy `ai-assistant` chunk (`ui/vite.config.ts` folder rule, `tests/unit/ai/chunk.test.ts`) - never import a chunk module statically from outside the folder; the settings page `ui/src/dialogs/settings/AiPage.tsx` stays outside |
| `ui/src/editor/table/` | the table engine (feature 006) | the grid (`grid.ts`), the block of cells, the plans - pure functions of a table - and their commit (`commitTableEdit`: one transaction that replaces only the changed rows, one undo step); imports from `ui/src/model/` and `ui/src/editor/` only, so the Body view, the description fields, the paste router and the assistant share the plans; `testing/fuzz.ts` is reached by the test hooks through a dynamic import only - never import it statically |
| `ui/src/features/tables/` | the table commands (feature 006) | the command table, the edit target of the Body view and the description fields, the Table dialog, the context-menu section, the irregular-table marks and their popover, the link-target question, the Source view's *Add → Table*, the test hooks |
| `app/src/engine_commands.*` | the browser engine's command gate and the navigation guard (feature 007) | in `mfbe_shell_logic`; every engine command is allowed, developer-only (DevTools) or blocked, deny by default; the main frame never leaves the application once loaded; an external link goes to the system browser |
| `core/src/server/handlers/files_handlers.cpp` | `files.saveText` / `files.saveBinaries` (feature 007) | the native Save / folder dialog, atomic writes; a script never sees a path - the folder stays in the core behind a per-document token |
| `core/src/resources/script_backups.*` | dated backups of replaced scripts (feature 007) | `<Data>/script-backups/<id>/<time>/`, outside every scripts root; `scripts.backups.list` / `restore` |
| `ui/src/model/binaryUrls.ts` | the one builder of the binaries' addresses (feature 007) | preview, original bytes and upload, with the token, and the size a preview has; nobody writes the routes by hand |
| `ui/src/editor/pictures.css` + `ui/src/editor/plugins/pictureLayout.ts` | how every picture shows (feature 007) | one stylesheet (imported by `styles.css`) and one plugin (`fb-starts-with-picture`); pictures in table cells keep feature 006's rules there |
| `ui/src/features/images/PictureView.tsx` | the picture view of a Binary objects thumbnail (feature 007) | the dialog service's `viewer` kind; rules in `pictureViewModel.ts` |
| `core/src/session/copy_registry.*`, `core/src/session/copy_launch.*`, `app/src/copy_bridge.*` | copies of the editor (feature 008) | slots under OS locks (`<Data>/copies/<n>.lock`, engine profile `cef` / `cef-<n>`), copy records, the relay payload `--mfbe-request` read alone from a relayed line, the receiving copy (untouched, else used last; a heartbeat older than 5 s = not responding), the new window's place; the shell decides before any engine or core starts |
| `ui/src/model/uniqueIds.ts` | element names unique at every moment (feature 008) | `ensureUniqueNodeIds` at the store boundary, repairs to `ui_r<N>`, logged once (`ui.nodeIdRepaired`) |
| `ui/src/app/HrefCombo.tsx`, `ui/src/features/linkTargets.ts` | the Links bar's Href list (feature 008) | jump destinations of the whole model in book order at a link, the book's images at a picture; *Style > Link* uses the same collector |
| `ui/src/app/aiBusy.ts`, `ui/src/app/AiAtom.tsx` | the assistant's busy pointer and atom (feature 008) | frames `ui/public/cursors/` from `tools/draw_ai_cursor.py`; kept outside `ui/src/ai/` (chunk rule) |
| `ui/src/scripting/ReportWindow.tsx` | the report window of `mfbe.ui.report` (feature 007) | HTML in a frame that runs no script and loads nothing; Copy, Save as… |
| `scripts/` | bundled user scripts | installed into the package — never put tooling here |
| `tools/` | developer tooling | never shipped |
| `resources/` | schema, genres, dictionaries, `ocr/` (10 bundled `tessdata_best` packs, `osd.traineddata`, Apache-2.0 notice; `user-readme/ocr.md`), symbols, templates, messages, the AI service list `ai-services.json`, `certs/` (the Mozilla CA bundle + notice, Linux packages only) | installed |
| `tests/` | Catch2 tests, fixtures, corpus tooling, benchmarks | |
| `packaging/` | WiX / AppImage / deb-rpm / macOS | |

## Build and test (Linux host)

```bash
export VCPKG_ROOT=~/maxfbeditor/vcpkg
cmake --preset linux-core-debug && cmake --build --preset linux-core-debug   # core + tests, no CEF (the first configure also builds OpenSSL and curl, ~1 min)
ctest --preset linux-core-debug                                               # Catch2; the TLS case (test_tls_ca.cpp) needs OpenSSL - linked by tests/core/CMakeLists.txt on Linux/macOS, skipped on Windows (Schannel)
ctest --preset linux-core-debug -L corpus                                     # corpus round trip (slow)
python3 tests/corpus/sample.py --containing "<table" --count 300 --seed 6 --out tests/corpus/sample-tables-6-300.txt   # the table stratum (feature 006; about 8 minutes); the inline stratum's recipe in tests/corpus/README.md; both lists local and git-ignored
tests/corpus/run.sh <list> --core build/linux-core-release/bin/mfbe-core      # the corpus gate over one list (sample-1-50.txt, sample-tables-6-300.txt, sample-inline-marks.txt) - run before an rc tag
cmake --preset linux-app-debug && cmake --build --preset linux-app-debug     # + CEF shell (downloads CEF once)
tools/ci/shell-tests-xkb.sh ctest --preset linux-app-debug -L shell          # shell unit tests on an Xvfb with two XKB groups (keyboard layout)
python3 tests/fixtures/books/make-fixtures.py                                 # regenerates the committed book fixtures (only when one must change)
cd ui && npm ci && npm run typecheck && npm run lint && npm test && npm run build
cd ui && MFBE_FUZZ_SEED=<n> npx vitest run tests/unit/editor/table/fuzz.test.ts   # one seed of the table fuzz (SC-003) instead of the five seeds and the regression seeds
cd ui && npx playwright test --grep-invert @perf                              # e2e, headless, starts mfbe-core AND the AI stand-in (tests/e2e/fixtures/ai-standin.mjs) itself - no journey contacts a real service; the AI journeys need the real core (MFBE_CORE_BIN=../build/linux-core-debug/bin/mfbe-core), else they skip
cd ui && npx playwright test --grep @platform                                 # the journeys the Windows/macOS legs run too (feature 005: us1-ai-settings and us8-ai-own-key; feature 006: test 7 of us3-table-images-layout and the context-menu part of table-command-access - no locale-gen, LC_ALL, chmod or /tmp assumptions in them)
cd ui && MFBE_CORE_BIN=../build/linux-core-release/bin/mfbe-core npx playwright test --grep @perf --workers=1  # timed journeys on the Release core, perf-tables (the table commands, SC-005) among them
cd ui && MFBE_CORE_BIN=../build/linux-core-debug/bin/mfbe-core MFBE_E2E_TABLE_SHOTS=1 npx playwright test us3-table-images-layout  # pictures in table cells: test 7 attaches its contact sheets (evidence, never compared; CI's Linux leg sets the variable)
node ui/tests/e2e/fixtures/ai-standin.mjs --port 8787                         # the AI service stand-in by hand (loopback only; scenarios over POST /__standin/scenario, record under /__standin/requests)
MFBE_SMOKE_REAL_UI=1 MFBE_SMOKE_COPIES=1 tools/shell-smoke.sh               # feature 008: two copies, the relay, the question, a frozen copy, a killed copy (tools/shell-smoke-copies.mjs drives CDP)
MFBE_SMOKE_REAL_UI=1 MFBE_SMOKE_NOTES_SEQUENCE=1 tools/shell-smoke.sh       # feature 008: the 0.0.5 footnote sequence through the real Scripts menu
node tests/scripts/run-script.mjs <package> <book> --steps '<json>' …        # feature 008: a sequence of runs in one session, element names checked after each
python3 tools/draw_ai_cursor.py [--check]                                     # feature 008: the assistant's busy pointer frames (ui/public/cursors/)
tools/shell-smoke.sh                                                          # CEF shell under Xvfb + CDP (MFBE_SMOKE_CLOSE=1, MFBE_SMOKE_RESTART=1, MFBE_SMOKE_SAVE_AS=1 variants; MFBE_SMOKE_ABOUT=1 checks that About shows the version label and build id of `mfbe --version`; with MFBE_SMOKE_REAL_UI=1 and MFBE_SMOKE_OPEN_FILE the table-layout mode MFBE_SMOKE_TABLE_LAYOUT=1 on tests/fixtures/books/tables-images.fb2 and the table-marks mode MFBE_SMOKE_TABLE_MARKS=1 on tests/fixtures/books/tables.fb2)
MFBE_SMOKE_REAL_UI=1 MFBE_SMOKE_OPEN_FILE=tests/fixtures/books/modern-utf8.fb2 MFBE_SMOKE_ENGINE_KEYS=1 tools/shell-smoke.sh   # the browser engine's own keys (feature 007): key sets save, reload, navigate, close, windows, dialogs, kept, devtools, links, popups (window.open; test-hook shells only); needs openbox, xdotool, xprop; MFBE_SMOKE_ENGINE_KEYS_OBSERVE=1 reports what the gate logged instead of failing
tests/scripts/run-all.sh [--group NN]                                         # the script equivalence suite (snapshots per group); --group makes it that group's gate
node tests/scripts/run-script.mjs <package> <book> [--list-nodes] [--select …] [--answer …] [--clipboard …] [--save-as …] --snapshot <file>   # one script run headless; --list-nodes prints the book's node ids
python3 tests/scripts/tools/check-notices.py [--package <dir>] [--update]    # the scripts keep their originals' notices (notices.json; --package checks against the original directly)
python3 tools/legacy-script-audit.py --recheck | --diff <package> | --apply-updates | --self-test   # the intake of FictionBook Editor 2.7.9 scripts: inventory-279.json, the pairing, the diff of a package against its 2.7.9 original, per-group inventory updates
python3 tools/release-notes-scripts.py [--write | --check]                   # the release notes' scripts section from the inventory (conversion-notes-279.md § Summary)
python3 tools/changelog-check.py                                              # every CHANGELOG.md version starts with its "### In short" list (tools/changelog-in-short.py <X.Y.Z> prints one; the Release workflow uses it)
tools/format.sh [--check]
python3 tools/path-conversion-check.py && python3 tools/path-portability-check.py  # explicit path/text conversions; file names that survive Windows/macOS checkouts
python3 tools/fb2-schema-elements.py --check                                  # Source-view completion table current with resources/schema
node tools/i18n-check.mjs --languages en,ru,uk --strict-identical --accelerators   # catalogue parity (CI runs it this strict)
node tools/i18n-literals.mjs                                                  # no user-visible literal outside the catalogues
node tools/help-check.mjs                                                     # built-in Help corpus schema, en/ru/uk parity, <= 4096 B chunks, 100% menu & Settings coverage (CI hard gate)
python3 tools/licence-check.py --check                                        # THIRD-PARTY-NOTICES.md current; also rejects prose that pairs the X11-family three-letter licence name with "licence" (README, AGENTS, docs/**, packaging/**, i18n)
python3 tools/version-check.py --self-test && python3 tools/version-check.py --check   # the version files agree with the label of CMakeLists.txt (CI's lint job runs both); --tag <tag> prints a release tag's forms, --tag "" the untagged ones
python3 tools/resources-import/draw_table_icons.py --check                    # the 25 table icon pairs equal the drawing - by hand, CI does not run it
python3 tools/refresh-cacert.py                                               # CA bundle refresh: downloads cacert.pem + digest from curl.se, rewrites resources/certs/ (then licence-check); network - by hand only
node tools/ai-services-check.mjs                                              # RELEASE DAY ONLY: contacts the real bundled services (resources/ai-services.json) - never run by CI or a test; its table goes into docs/releases/<version>.md
```

Run the core headless for manual/MCP testing:
`build/linux-core-debug/bin/mfbe-core serve --test-hooks --data-dir /tmp/mfbe --ui ui/dist`
→ prints `{"port":…,"token":…}`; open `http://127.0.0.1:<port>/?token=<token>`.

## Conventions

- C++: C++20, `.clang-format` (4 spaces, 100 cols), headers in `core/include/mfbe/`, sources in
  `core/src/<area>/`; errors through `mfbe::log` (errors-only log, never book text).
- Paths and text: convert only with `platform::path_from_utf8` / `utf8_from_path` /
  `utf8_error_message` (`mfbe/utf8_paths.hpp`) - Windows converts implicit ones through the
  legacy code page; `tools/path-conversion-check.py` rejects them (`// path-text: <reason>`
  marks a deliberate one).
- Stored data: only in the folders of `platform::Dirs` (core) and `userDirs()` (shell) - the
  per-user folders for an installed copy, never its program folder; everything in the `user`
  folder of a portable copy, so the copy moves with its folder (constitution, data locations;
  resource-formats contract §1, §1a). The AI assistant stores exactly four things there and
  nothing else (resource-formats §F): the user's service list `<Data>/ai-services.json`, the
  `ai` settings keys in `settings.json` (the custom key included - masked on the page, never
  logged), the scripts it writes under `<Data>/scripts/90_assistant/` and the dated backups of
  the scripts its writes replaced, `<Data>/script-backups/` (feature 007); conversations are
  never written to disk.
- Scripts (feature 007): every bundled script is an independent program - a package carries its
  own copies of the helpers it uses and imports nothing from another package (identical copies
  are fine). A script's `id` is stable: hotkeys, the Scripts toolbar and Last script name scripts
  by id, so a renamed or moved package keeps it (its folder may move with FictionBook Editor
  2.7.9's group, its id never changes); a script of a higher layer with the same id replaces the
  lower one in its group and place. `tests/scripts/audit/inventory-279.json` is the one record
  of every classic script's state.
- Releases (feature 007, FR-075; requester, 2026-11-27, hard rule; updated 2026-12-20): every
  version's section of `CHANGELOG.md` starts with `### In short` - one line per major change for
  users, 1 to 8 lines of at most 100 characters, no links or code - which the Release workflow
  puts at the top of the release text. Never split or group release changes by `-rc.N` iterations
  (and never write only incremental RC-to-RC deltas) in `CHANGELOG.md`, GitHub Release notes, or
  release/pre-release announcements: always present one complete, consolidated list of all changes
  since the previous official released version. When releasing a new version, also review
  `README.md` and update it only when top-level highlights or major capabilities change — keep
  `README.md` stable and free of small changes or version-specific release callouts (those belong
  in `CHANGELOG.md`).
- TS: strict, 2 spaces, Prettier; every interactive element has a stable `data-testid`;
  all user-visible strings go through i18n (`en.json`/`ru.json`/`uk.json` must stay in parity,
  and the feature catalogues `<feature>.<lang>.json`; `tools/i18n-check.mjs --languages`
  checks any set of languages, `en,ru,uk` by default).
- Network (constitution VI, 3.1.1): exactly two things use it - the version check (shell) and
  the AI assistant's requests, which the **core** sends through `net::HttpClient`
  (`core/src/net/`); the UI never contacts a service, nothing is sent at start-up or on the
  editor's initiative, a service failure is a result (`AiOutcome`), never an `RpcError`, and
  the log takes `ai.<kind>` with `{method, targetKind, host, status?}` only - never an
  instruction, a conversation, book text, a key or a service's words. No test or tool run by
  CI contacts a real service: journeys use the loopback stand-in
  `ui/tests/e2e/fixtures/ai-standin.mjs` (`test.setAiResolve` gives it a hosted name,
  `test.setAiTimeouts` the time-out case), Catch2 the in-process servers of `tests/core/`;
  `tools/ai-services-check.mjs` is the one exception, run by hand on the release day.
- Contract first: change `specs/.../contracts/*` before changing RPC handlers or the UI client
  (feature 005 adds `ai-catalogue.md` for the tools, resources and prompts of
  `ui/src/ai/catalogue.ts` and `ai-service-protocol.md` for the wire handling of
  `ui/src/ai/protocol.ts` and the core client). Feature 006's table grid
  (`specs/006-table-editing/contracts/document-model.md` §4) is normative for
  `ui/src/editor/table/grid.ts` and `core/src/model/table_grid.cpp`; a change to it and the
  matching change to `tests/fixtures/tables/grid-vectors.json`, which pins both, land in one
  commit.
- Tests first for each user story (Playwright journey + Catch2 where the core is involved).
- Commit messages: imperative, explain why; never commit secrets. Commit at natural
  checkpoints (a completed task or user story, a finished Spec Kit phase).
- Definition of done (requester, 2026-10-19, hard rule): nothing is done, finished or released
  while any test or any GitHub workflow run on the commit has failed or is still running -
  every workflow (CI, Release, Docs build replay), every operating system of its matrix; a
  failing test is fixed, never dismissed as "not a gate" or "flaky". Check all runs of the
  commit before reporting (`gh run list --commit <sha>` or the Actions API with `head_sha=`);
  tag a release only on a commit whose runs are all green and call it released only when the
  Release workflow and all other runs on the tagged commit have passed. The requester tests
  fixes from the CI run's `packages-*` artifacts (or a `-rc` pre-release tag) before the final
  tag - never from a release published for that purpose.
- No scope beyond the specifications without the requester's approval (a request in a feature
  description is that approval); the original editor is a reference, not a target to match.
- Built-in Help maintenance (feature 028, FR-013 — hard rule): every change that adds, removes,
  renames, or alters a user-visible command, menu item, dialog, Settings section/subtab, OCR
  workflow, Batch Converter option, or AI capability MUST update `help/manifest.json` and the
  corresponding topic files in all three languages (`help/en/`, `help/ru/`, `help/uk/`, each
  compiled chunk `<= 4096` UTF-8 bytes) in the same change and pass `node tools/help-check.mjs`.
- Batch Converter non-interactive invariant (features 019, 020): *Tools -> Batch Converter...* MUST
  NEVER ask interactive questions or display pop-up dialogs/prompts during a run for any condition
  (including passwords, copy-restricted PDFs, OCR language detection, disabled/missing OCR packs,
  low confidence, or broken XML); unconvertible items fail or skip individually into the report
  while the batch continues unattended.
- Licence: GPL-3.0-only (the original editor's); keep the original's notices
  (`CONTRIBUTORS.txt`, the scripts' author notices, checked by
  `tests/scripts/tools/check-notices.py`); a new dependency must pass `tools/licence-check.py`
  (then commit the regenerated `THIRD-PARTY-NOTICES.md`); run-time data the editor only reads
  (dictionaries, the CA bundle) is an aggregate with its notice next to the file and a
  `resources/README.md` row; in prose write "curl licence" and never put the X11-family
  three-letter licence name next to the word "licence" - the check fails CI on it.
