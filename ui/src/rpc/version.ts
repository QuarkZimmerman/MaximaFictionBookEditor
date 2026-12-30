/**
 * The RPC contract's version and revision (rpc-api.md §6), in a module of their own with no imports, so
 * that the journeys read them too (tests/e2e/00-smoke.spec.ts) - one value for the interface and its tests.
 * `@/rpc/types` re-exports them.
 */

export const RPC_API_VERSION = 1;
/**
 * Additive contract revision within RPC_API_VERSION (`app.info().apiMinor`; absent = 0). The
 * revision this UI was written for (29 since feature 032: `MaximaLookupSearchResult` optional
 * `total`/`totalPages`, `MaximaPublisherItem` optional `shortDescription`,
 * `MaximaAuthorSeriesItem` optional `isDuplicateName`/`hasBooks`/`ancestors`/`seriesAuthors`/`totalAuthorCount`,
 * and `MaximaPublisherSeriesItem` optional `publishers[].{shortDescription,url}`/`unset`/`isDuplicateName`/`hasBooks`;
 * 28 since feature 031: `MaximaPersonItem` optional
 * `shortDescription`; 27 since feature 030: `maximaLookup.search` `kind: 'person'`
 * optional `groupByRole` and `MaximaPersonItem` optional `matchedRole`/`isPrimaryRole`;
 * 26 since feature 029: `app.info.appImage`, extended
 * `app.latestRelease` asset fields, `app.updateAppImage`, `test.setAppImageConfig`, `ocr.*`
 * typography detection toggles, `ocrEditor.linkSuperscriptNotes`, `.fb2ocr` v4 semantic roles,
 * inline style spans, font style calibration, and errors `1143`–`1148`;
 * 25 since feature 027: `ocr.importPack`, `ocrAccuracy.*`,
 * `ocrProject.*` font training/export/install/fork/substitutions, `ocr.report` precision/knownPacks,
 * `ocrProject.open` `loadedSchemaVersion`/`upgradedFromOlderFormat`, and errors `1135`–`1142`;
 * 24 since feature 026: `ocrProject.createEmpty`,
 * `ocrProject.inspectImportSource`, `ocrProject.insertBatch`, `ocrProject.applyDescriptionSource`;
 * 23 since feature 025: `ocrProject.*`, `ocrTemplates.*`,
 * `pdfImport.read` `stopBeforeOcr`, `pdfImport.decideOcr`, `doc.open` `ocrProjectDetected`,
 * `/ocr-project/:sessionId/render`, `ocrEditor.*` settings, and errors `1128`–`1134`;
 * 22 since feature 024: `dialog.saveFile` `selectedFilter`,
 * `docx.write.begin` `format`, `docxImport.begin` `format` for DOCX/ODT/DOC/RTF + virtual IR/media,
 * `doc.open` `odt`/`doc`/`rtf` refusals, `docx.defaultFormat`, `txt.imagePlaceholders`, and unified
 * Batch `"docx"` discovery for `.docx`/`.doc`/`.odt`/`.rtf`; 21 since feature 023: `docx.write.*`, `docxImport.*`, routes
 * `/docx-write/{token}/parts` and `/docx-import/{token}/part`, `docx.*` settings, Batch `"docx"`,
 * `doc.open` `docx`/`docxInArchive` refusals, and errors `1125`–`1127`; 20 since feature 022;
 * 19 since feature 021: `maximaLibrary` settings and
 * `maximaLookup.{status,revealToken,test,saveConfig,search,exists}`; 18 since feature 020: `ocr.report`, `resources.openOcrFolder`,
 * `resources.passedOver` `kind: "ocr"`, `dialog.openFile` `checks`, `pdfImport.inspect` `ocr`,
 * `pdfImport.read` `ocr` summary, `imports.*`/`ocr.*` settings, and `batch.*` OCR persistence;
 * 17 since feature 019: `batch.*`, `app.info.cpuCores`,
 * `doc.open`/`doc.save` `ephemeral`, `dialog.pickFolder.folder`, `pdf.export.abort` `cancelPrint`,
 * `test.setCpuCores`, and error `1120`; 16 since feature 018: `mobi.write.*`, `mobiImport.*`, the
 * routes `/mobi-write/{token}/...` and `/mobi-import/{token}/...`, `dialog.saveFile` `selects`,
 * `mobi.*` settings, and errors `1117`–`1119`; 15 since feature 017: `txt.*` and `txtImport.*`;
 * 14 since feature 016: `pdfImport.*`, the routes
 * `/pdf-import/{token}/...` and `pdf.export.begin`'s `zip`; 13 since feature 015: `resources.addGenre`,
 * `resources.passedOver`, `scripts.list` scanning again after a change; 12 since feature 014: the `pdf.export.*` and `pdf.fonts.*` methods,
 * the routes `/pdf/{token}/part/{n}`, `/pdf/{token}/print/{n}` and `/pdf/fonts/...`, the settings `pdf.*`,
 * `test.printRequests` and `test.completePrint`; 11 since feature 012: `epub.open`, `epub.close`, the
 * `epub.write.*` methods, the binary routes `/epub/{token}/{entry}` and `/epub-write/{token}/{name}`,
 * the errors `epubRefused` and `epubWriteFailed`; 10 since feature 011: `export.markdown`, `styles.check`,
 * the dialogs' `role`, the issue codes `description.emptyAuthor`,
 * `style.conflict` and `style.unreadable`, `test.slowJobs`; 9 since feature 010: `import.readMarkdown`, `template.xml`,
 * `doc.newFromXml`, `binary.add`'s `imagesOnly`, `BinaryMeta.transparent`, the models' `efforts`
 * of `ai.models`, the service list's known models, `test.holdStartup`; 8 since feature 009: books in ZIP archives - `doc.open` with
 * `entry` and `needsChoice`, `Document.source`, `files.inspect`, the archive errors - backups and
 * ZIP saves through `doc.save`, the Save As dialog's ZIP checkbox, `binary.rename`, and the
 * settings `other.keepBackup` and `view.statusBarPanes`; 7 since feature 008: the open requests
 * between copies -
 * `app.openRequest`, `app.openRequestAck`, `app.openInNewCopy`, `app.bookHolder`,
 * `app.activateCopy`, `app.copyState`, `app.activated` - and the settings `other.openFromOutside`
 * and `view.spellExtraDictionaries`; 6 since feature 007: the scripts' `legacy.sourceVersion`,
 * `origin` and `overrides`, the group icon route, package isolation, `files.saveText` and
 * `files.saveBinaries`, the script backups; 5 since feature 006: the cell's and the marks'
 * languages, marks on inline atoms, the writer's link rule, `session.tableDialog`); it accepts
 * any core answering minor >= 1 (rpc-api.md §6) - the client performs no minor check at connect
 * time and gates nothing on 8; the AI assistant (feature 005) reads `app.info().apiMinor` itself
 * and requires >= 5 since feature 006 (`AI_REQUIRED_API_MINOR` in `ui/src/ai/index.ts`; 4
 * before).
 */
export const RPC_API_MINOR = 29;
