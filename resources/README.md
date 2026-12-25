# Bundled resources

Data files installed next to the executables (`share/mfbe/resources`, see
`CMakeLists.txt`). Every file here is either a byte-exact copy of an upstream
file or generated from one by a script in `tools/`; nothing is hand-edited.
Text files are UTF-8 without BOM with LF line endings, except where a file is
deliberately kept byte-exact (noted below).

Upstream sources:

* **FBE** - the original FictionBook Editor 2.7 sources (local reference
  checkout: `/root/maxfbeditor/reference/fictionbookeditor/FBE`).
* **fb2** - the FictionBook 2.1 schema repository (BSD 2-clause; see
  `schema/SOURCE.txt`). Local reference checkout: `/root/maxfbeditor/reference/fb2`.
* **LibreOffice dictionaries** - <https://github.com/LibreOffice/dictionaries>,
  commit `67032ee957631908098a72edf48dc81cac27e369`.
* **curl CA extract** - <https://curl.se/docs/caextract.html>: Mozilla's root store
  (`certdata.txt`) in PEM form, published by the curl project as
  <https://curl.se/ca/cacert.pem> with its digest file `cacert.pem.sha256`.

| Path | Source | Licence | Regeneration |
|---|---|---|---|
| `schema/FictionBook.xsd`, `FictionBookGenres.xsd`, `FictionBookLang.xsd`, `FictionBookLinks.xsd`, `FictionNotes.xsd` | fb2 repository, byte-exact copies (FictionNotes.xsd keeps its upstream CRLF endings) | BSD 2-clause (`schema/LICENSE.md`, also embedded in FictionBook.xsd) | `cp` from the fb2 checkout, see `schema/SOURCE.txt` (commit + sha256 list) |
| `schema/LICENSE.md` | fb2 repository `LICENSE.md` | - | same |
| `schema/SOURCE.txt` | written for this project | - | update commit hash and checksums when the schema is refreshed |
| `ui/src/views/source/fb2Elements.json` (in the UI sources, bundled into `ui/dist`, not installed here) | derived from `schema/FictionBook.xsd` and its imports: every element name with the child elements its content model allows (flattened, 65 elements) - the Source view's tag completion table (feature 003) - and, since feature 005, its attributes and whether it may hold text (the assistant's `get_schema` tool; the core builds the same children/text data for `doc.fragmentFromXml`) | project licence; derived from the BSD 2-clause schema (notice in `schema/LICENSE.md`) | `python3 tools/fb2-schema-elements.py` after refreshing the schema; CI runs it with `--check` |
| `genres/names.en.txt` | FBE `genres.txt` (English genre names, 16 categories, 140 lines, 127 distinct codes) | GPL-3.0-only (original editor) | `python3 tools/resources-import/import_genres.py` |
| `genres/names.ru.txt` | FBE `genres.rus.txt` (Russian names; structure and membership taken from `genres.txt`) | GPL-3.0-only (original editor) | same |
| `genres/names.uk.txt` | FBE `genres.ukr.txt` (Ukrainian names, 156 lines, UTF-8; structure and membership taken from `genres.txt`; `geo_guides`, which the Ukrainian list lacks, is named in the script's `UK_MISSING_NAMES` table) | GPL-3.0-only (original editor) | same |
| `genres/names.extra.uk.txt` | rows of the hand-maintained `names.extra.ru.txt` with the Ukrainian names of the script's `UK_EXTRA_NAMES` table (translated from the Russian supplement, `genres.ukr.txt` as the glossary) | project licence | same |
| `genres/categories.tsv` | derived from the three genre lists: `key<TAB>title_en<TAB>title_ru<TAB>title_uk` | GPL-3.0-only (original editor) | same |
| `genres/categories.extra.tsv`, `names.extra.en.txt`, `names.extra.ru.txt` | written for this project (categories and names of the schema codes the original lists do not name; `categories.extra.tsv` carries the `title_uk` column the script reads) | project licence | hand-maintained |
| `genres/missing-names.txt` | codes of `schema/FictionBookGenres.xsd` (186) that neither FBE list names (65) | - | same |
| `symbols.ini` | FBE `symbols.ini` (windows-1251) converted to UTF-8, header added | GPL-3.0-only (original editor) | `python3 tools/resources-import/import_symbols.py` |
| `blank.fb2` | FBE `blank.fb2` (windows-1251) converted to UTF-8; only the XML declaration's encoding differs | GPL-3.0-only (original editor) | hand-maintained template; check with `python3 -c "import xml.dom.minidom,sys; xml.dom.minidom.parse(sys.argv[1])" resources/blank.fb2` |
| `ai-services.json` | written for this project (feature 005, AI assistant): the bundled list of free AI services - id, name, address, model, terms or privacy link, limits note in three languages, context length - in the format of `specs/005-ai-assistant/contracts/resource-formats.md` §A; never modified by the editor (a user's copy in `<Data>` overrides it entry by entry) | project licence | hand-maintained; re-verified on release day by `tools/ai-services-check.mjs` |
| `certs/cacert.pem` | curl CA extract: Mozilla's CA certificate data as extracted and published by the curl project, <https://curl.se/ca/cacert.pem>, byte-exact (the date, size, root count and SHA-256 of the shipped copy are recorded in `certs/cacert.NOTICE.txt`); the last fallback of the core's TLS verification on Linux, used only when neither the environment nor the distribution provides a CA bundle (feature 005, `resource-formats.md` §C); **installed with the Linux packages only** - Windows (Schannel) and macOS (SecTrust) use the system stores and `CMakeLists.txt` excludes `certs/` there | MPL-2.0 (aggregated data read at run time, never combined into the program; notice in `certs/cacert.NOTICE.txt`, full text in `certs/MPL-2.0.txt`) | `python3 tools/refresh-cacert.py` (downloads `cacert.pem` and `cacert.pem.sha256` from curl.se, verifies the digest, rewrites the bundle and the notice; then `python3 tools/licence-check.py`) |
| `certs/cacert.NOTICE.txt` | written for this project, generated: what the file is, the licence statement, the provenance of the shipped copy (URL, Mozilla date, size, SHA-256), the Linux-only rule, the refresh recipe; shown in Help > About on Linux | - | `python3 tools/refresh-cacert.py` |
| `certs/MPL-2.0.txt` | the Mozilla Public License, version 2.0, verbatim (<https://www.mozilla.org/MPL/2.0/>; SHA-256 `fab3dd6bdab226f1c08630b1dd917e11fcb4ec5e1e020e2c16f83a0a13863e85`), the licence of the certificate data; exported with the third-party licence texts to `share/doc/mfbe/licenses/` | - | static copy, never changes |
| `icons/` | FBE `res/*.bmp`, `res/*.ico` converted to PNG and split by the `TOOLBAR` button order of FBE `FBE.rc`; `.ico` originals copied | GPL-3.0-only (original editor) | `python3 tools/resources-import/import_icons.py` (ImageMagick 7); mapping in `icons/README.md` |
| `fonts/Noto*.ttf` | static instances from the Noto project's builds (<https://github.com/notofonts/notofonts.github.io>, pinned commit), Noto Serif and Noto Sans in four styles and the Georgian and Armenian families in regular and bold; the PDF export's fonts (feature 014) | OFL-1.1 (aggregated data read at run time and embedded as subsets in exported PDFs; notice in `fonts/OFL.txt`) | `python3 tools/fonts/fetch-fonts.py` (verifies every file's SHA-256; `--update` after a deliberate change of source) |
| `fonts/DejaVuSansMono*.ttf` | DejaVu fonts 2.37 release, the four Sans Mono styles; the PDF export's monospace font | Bitstream-Vera (aggregated data; notice in `fonts/DejaVu-LICENSE.txt`) | same |
| `fonts/OFL.txt`, `fonts/DejaVu-LICENSE.txt`, `fonts/fonts.json` | the licence texts, and the families' index (ids, kinds, scripts, styles, licences) written by the tool | - | same |
| `dictionaries/en_US.aff`, `en_US.dic`, `en_US.txt` | LibreOffice `en/en_US.aff`, `en/en_US.dic`, `en/README_en_US.txt`, byte-exact | SCOWL permissive licence + Ispell BSD / WordNet / public-domain parts, see `en_US.txt` | `curl` of the pinned raw URLs in `dictionaries/SOURCES.txt` |
| `dictionaries/ru_RU.aff`, `ru_RU.dic`, `ru_RU.txt` | LibreOffice `ru_RU/ru_RU.aff`, `ru_RU/ru_RU.dic`, `ru_RU/README_ru_RU.txt`, byte-exact | BSD-style, see `ru_RU.txt` | same |
| `dictionaries/SOURCES.txt` | written for this project | - | update SHA, sizes and checksums on refresh |
| `ocr/eng.traineddata`, `rus.traineddata`, `ukr.traineddata`, `deu.traineddata`, `fra.traineddata`, `spa.traineddata`, `ita.traineddata`, `por.traineddata`, `pol.traineddata`, `bel.traineddata`, `osd.traineddata` | Tesseract `tessdata_best` (10 high-accuracy & trainable languages) and `tessdata` (`osd.traineddata`), pinned commits in `ocr/SOURCES.txt` | Apache-2.0 (aggregated runtime OCR data read by `mfbe-pdf-reader`; notice in `ocr/LICENSE.txt`) | download from pinned URLs in `ocr/SOURCES.txt` and verify SHA-256 sums |
| `ocr/LICENSE.txt`, `ocr/SOURCES.txt` | Apache-2.0 text from `tesseract-ocr/tessdata_best` and pinned provenance list | - | same |
| `audio/about.mp3` | Audio track extracted from <https://www.youtube.com/watch?v=N81FRn_PYe0> ("Zog nit keyn mol", transcoded to mono 22.05 kHz 32 kbps MP3); played by the OS built-in audio player when Help > About is open | public-domain (aggregated runtime audio data; notice in `audio/NOTICE.txt`) | transcode with `ffmpeg -vn -ac 1 -ar 22050 -c:a libmp3lame -b:a 32k` and update SHA-256 in `audio/NOTICE.txt` |
| `audio/NOTICE.txt` | provenance and public-domain notice for `audio/about.mp3` | - | update SHA-256 if `audio/about.mp3` changes |
| `tools/import_genres.py`, `tools/import_symbols.py`, `tools/import_icons.py` | written for this project (Python 3, ImageMagick 7) | project licence | - |
| `CMakeLists.txt` | project | project licence | installs this directory (`README.md`, `CMakeLists.txt` and the provenance files excluded; `certs/` excluded on Windows and macOS) |

## Formats

* `genres/names.*.txt`: `category<TAB>code<TAB>name`, `#` comments; category
  and genre order follow the original lists; a code may appear under several
  categories (cross-listing), possibly with a category-specific name.
* `genres/categories.tsv`: `key<TAB>title_en<TAB>title_ru<TAB>title_uk` with a
  header row; keys are the code prefix of the category's first genre (`sf`,
  `det`, `prose`, `love`, `adv`, `child`, `poetry`, `antique`, `sci`, `comp`,
  `ref`, `nonf`, `religion`, `humor`, `home`) plus `economics` for "Economy,
  Business"; `categories.extra.tsv` has the same columns for the supplement's
  categories.
* `symbols.ini`: `[symbols]` section, `symN = <decimal code point>`,
  `symN_9 = <English label>`, `symN_25 = <Russian label>` (9/25 are the Windows
  LANG_ENGLISH / LANG_RUSSIAN ids of the original).
* `blank.fb2`: the template of new documents, the original's field for field
  (blank wherever the original is blank); the document id, version, program used
  and date are filled in by the core on every load. A user's `blank.fb2` in the
  Settings template folder, `<Data>` or the portable folder replaces it for new
  documents. The shell finds the resources folder by this file name.

## Known upstream discrepancies (kept or normalised by the scripts)

* `genres.txt`: `geo_guides,` has a stray comma (stripped); `accounting` is
  separated by a TAB instead of a space; "Misk" is normalised to "Misc" in
  seven names. Six named codes are not in the 2.1 schema: `adv_indian`,
  `det_maniac`, `economics_ref`, `prose_contemporary`, `sci_psychology`,
  `sf_epic` (kept in the name lists, they appear in real-world files).
* `genres.rus.txt`: `real_estate` / `paper_work` Russian names contained a
  leaked English word (corrected); genre order differs from `genres.txt` in
  "Prose" and "Poetry, Dramaturgy" (`genres.txt` order kept); every code of
  `genres.txt` has a Russian name (no English fallback was needed).
* `genres.ukr.txt`: same order differences as the Russian list; `geo_guides`
  is missing ("Home, Family"), named by the script's table instead; the
  "SF, Fantasy" category is titled "Химерна" and `antique_russian`
  "Давньоукраїнська література" - the original's Ukrainian texts, kept
  verbatim as the specification asks.
* `symbols.ini`: `sym2` (8226 = U+2022 BULLET) is labelled "Quotation mark",
  `sym1_9` misspells "acute" - kept verbatim.
* `Toolbar.bmp` has 33 cells but `IDR_MAINFRAME` defines 31 buttons; the two
  spare cells are kept as `icons/toolbar24/unused-cell-3[12].png`.
* FBE uses `FBE2.ico` as `IDR_MAINFRAME` (application icon) and `FBE.ico` as
  `IDI_OLDICON`; the `app/mfbe-*.png` set is rendered from `FBE.ico` as
  specified by the task, both `.ico` files are kept.
