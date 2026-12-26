# Using Maxima Fiction Book Editor

Short notes on features that are not obvious from the menus. Installing and the command line:
[installing.md](installing.md).

## Several books at once

Start the editor again to open a second window with a new document; each window is a copy of
its own, with its own book and undo history. A book opened from the file manager while the
editor runs goes to the window you used last: an untouched new document takes it at once,
otherwise the window asks whether to open it there or in a new window (*New window* is the
default). A book that is already open is never opened twice - its window comes to the front.
*Settings > Other* remembers how a book from outside should open.

## Backups

Saving over a book keeps its previous version beside it as `<name>.bak` - one backup, replaced
by the next save. *Settings > Other > Keep Backup Copy of the Previous Version (.bak)* turns
it off. When
the backup cannot be made the book is still saved, and the status bar says so.

A book with validation errors is saved only after a question; when saving opens *Save As*, the
question comes first, so *No* ends the save without choosing a file. The exports ask the same
question before their save dialog - *File > Export > Export as Markdown…*, *Export as Markdown
ZIP…*, *Export as EPUB…*, *Export as PDF…*, *Export as TXT…*, *Export as MOBI…* and *Export as
Document…* -, and *No* ends the export without choosing a file; *Export as FBD…* asks it about the
description it writes.

## Books in ZIP archives

A `.zip` (or `.fb2.zip`) opens like a book, by every route: *File > Open*, the file manager,
the command line, dragging it onto the window and *Recent files*. An archive with several books
asks which one to open; each book of an archive has its own entry in *Recent files*, and the
window title shows the book with its archive. The editor never writes into an archive behind
your back: saving a book from an archive always opens *Save As*, which proposes the book as a
FictionBook file beside the archive, as for any book. Its *Save as ZIP archive* box, ticked, puts it
into a ZIP archive instead; replacing an archive that holds other files asks first, so nothing in it
is lost without a word. *File > Open* shows FictionBook
files, descriptors and ZIP archives together by default (*Book files*).

## Notes and links

Resting the pointer on a note mark for half a second shows the note's text in a tooltip.
Ctrl+click (Cmd+click on macOS) on a link follows it: a link inside the book jumps there, a web
address opens in the system's browser. *Edit > Go to footnote or reference* (Ctrl+Backspace,
Cmd+Backspace on macOS) then returns to the link the jump started from.

## Paste as plain text

*Edit > Paste as plain text* (Ctrl+Shift+V, Cmd+Shift+V on macOS) pastes only the clipboard's
text: lines become paragraphs, without formatting, links, pictures or tables, in one undo step.
It is also in the context menus, next to *Paste*.

## The status bar

Besides the message, the element path and INS/OVR, the status bar shows the line and column (in
the Source view), the counts of the selection, the character before the caret - its code such as
`U+00A0` and `&#160;` with its name or script (a double-click copies the code) -, the book's
encoding and the result of the last validation. A book is validated as soon as it has loaded, so
the pane shows *Valid* or the number of errors at once; after a change it says *not checked* until
the next validation, and a click on it validates. A right-click on the status bar chooses the panes
shown.

## Completion in the Source view

After an element name and a space the Source view offers that element's attributes; accepting
one writes `name=""` and offers its values: after `#` the book's ids or pictures, alignments,
link types, genres and languages. Ctrl+Space opens the list where it applies. *Settings > View >
Completion in the Source view (tags, attributes, values)* turns it off.

## Spelling

The Body view is checked against the dictionary of the book's language (`title-info/lang`), or
the interface language's when the book's has none, plus the dictionaries ticked under *Also
use* in *Settings > View* - English and Russian by default. A word counts as correct when any
of these dictionaries knows it. The Spelling dialog can change the set for the session.

## The Links bar's Href list

With the caret in a link, the arrow of the *Href* («Ссылка») box lists every place of the book
a link can lead to - sections, footnotes, comments, every element with an id - in book order;
with a picture selected it lists the book's images. Alt+Down or F4 open the list, typing
narrows it, Enter or a click applies the choice as one undo step. Typing any address still
works. *Style > Link…* lists the same places in the same order. With a picture selected, a click
on the box opens the list too: each picture shows a preview, and the button beside it shows the
picture enlarged.

To give an empty picture its image, or a picture another one:

1. Make sure the Links bar is shown (*View > Links Bar*).
2. Click the picture in the Body view; an empty picture is the dashed box reading `#undefined`.
   The *Href* box then shows its reference.
3. Click the *Href* box: the book's pictures are listed with their previews.
4. Click the one to show; *Edit > Undo* brings the previous one back.

A picture that is not in the book yet is added first with *Add > Add Binary Object…*.

## Pictures

In the Description view a click on the cover's thumbnail shows the cover at its natural size;
*Choose…* beside it picks another one. A thumbnail of the Binary objects list shows its picture
the same way. *Add > Image* asks whether to insert a picture from a file - the default - or an
empty picture to fill in later.

An empty picture, and one whose file is missing or on the web, shows what it is and how to fill
it: a double-click opens the picture chooser - the book's pictures with a filter, *From file…*
for a new one, and a larger view of the chosen picture. *Change Picture…* and *Show Picture* do
the same from the context menus of the Body view, the Description fields and the cover. Only
pictures the editor can read are added from a file, whatever their names.

Pictures are shown on a white background in both themes, as most readers show them. A picture
with transparent areas has a small switch in its corner that shows it on the page's own background
instead; the choice lasts until the book is closed and is never stored.

## The AI assistant's address

In *Settings > AI assistant*, the button beside your own service's address lists well-known
services - OpenAI, Anthropic, Google Gemini, xAI Grok and OpenRouter - to fill it in; the address
stays editable, and the one typed is the one saved.

*Rename…* on a row of the Binary objects list gives a picture a new id: a letter or `_` first,
then letters, digits, `.`, `-` and `_`, and no other element of the book may have it. Every
reference follows - the text, tables, the annotation and the cover - and one Undo gives the old
id back.

*Add > Image* puts the picture where the caret is: at the start of a paragraph before it,
inside it between its two halves, at its end after it, and in place of an empty paragraph.
*Add > Add Binary Object…* with several files adds each one on its own; when some fail, or are in a
format that is converted to JPEG or PNG on save, a summary lists them.

## The AI assistant at work

While the assistant works on a request, the pointer over the document shows a small atom with
turning electrons, and the banner above the text and the status bar show the same atom: the
book cannot be edited until the answer arrives, but reading, scrolling, selecting, copying and
Find still work. The atom stands still when the system asks for reduced motion.

## Starting

While the editor starts, the status bar says *Starting…* and the menus, toolbars and shortcuts
wait: they work once the start-up book - the file given on the command line, or a new book - is
shown. A message the start-up brings, a file that could not be opened for instance, comes first.

## Tooltips

Every button, field, list and checkbox says what it is for when the pointer rests on it, and a
greyed one also says when it becomes available ("Available when the caret is in a section").
Toolbar buttons show the command's name, its shortcut and what it does. In a menu, the status bar
describes the highlighted entry; it shows its usual text again when the menu closes. Screen
readers read the same texts.

## The Body view's context menu

The *Select …* entries name the elements around the caret in words - paragraph, verse, stanza,
poem, quote, cell, section, notes, history. A right-click outside the selection first moves the
caret to the clicked point, so the menu acts on what was clicked; a right-click on a picture
selects it; a right-click inside the selection keeps it.

## The Document tree

The tree shows the book as FictionBook Editor did: rows for the bodies and sections, the book's
Annotation and History, a section's annotation, pictures (in the text too), poems and their stanzas,
subtitles (three blue stars) and tables with their header cells and cells. Titles, epigraphs and
quotes have no rows at first; a row stands under the row of the nearest element above it that has
one. A section's row is captioned with its title, a subtitle's and a cell's with their own text, a
poem's, a quote's or an annotation's with their first words - one line, cut with "…" when long, the
whole caption in the tooltip.

The tree's own menu bar, above the rows, has *Elements* and *Scripts*. *Elements* ticks the kinds of
rows to show - section, body, picture, annotation, history, poem, stanza, title, epigraph, quote,
subtitle, table, header cell, cell -, each entry naming its FB2 element in its tooltip; a change shows
at once, the Body view is untouched, and the choices are kept for the next start. The toolbar - Move
Up, Move Down, Move Right, Move With Children, Move Left, Merge, Delete - is below the tree.

Rows that hold stanzas, cells or what an annotation, a quote or an epigraph contains start closed;
bodies and sections start open. `*` opens every row; when the caret moves into a closed row's element,
its row opens.

A click on a row - or the arrow keys, Enter, a double-click, *Go To* - brings its element to the
top of the Body view with its heading in full; near the end of the book it goes as far up as the
book allows. The tree keeps the focus. In the Source view a click or an arrow key shows the
element's opening tag there and the focus stays in the tree; a double-click or Enter does the same
and puts the focus into the Source view. Edits not yet applied stay as they are, and the Body view
does not move.

The tree's context menu has the entries of the clicked row's kind: for a section *Move Up* and
*Move Down*, which swap it, with its subsections, with the section before or after it, *Move
Into*, *Move Out of*, *Merge With*, *Add ▸*, *Delete Section…* and *Scripts ▸*; for a picture
*Change Picture…*, *Show Picture*, *Save Image As…* and *Delete Picture*; for a table *Table
Properties…* and *Delete Table*; for a body *Delete Body…*. Each operation names the section it
involves - *Move Into «Chapter 1»* - and its tooltip says the result. *Move Up* and *Move Down*
are also on the tree's toolbar. The tree's scripts act on the clicked row. A subtitle's and a stanza's
menu have *Go To*, *Go To Source* and *Delete Subtitle* or *Delete Stanza* - greyed, with the reason,
on a poem's only stanza -, a cell's *Go To* and *Go To Source*.

### Tree scripts

The tree bar's *Scripts* menu lists the tree scripts with their icons, then *Clean*. Choosing one runs
it: the places it finds appear as rows of the tree, each in its place under the nearest row above it,
with the script's icon and its caption; a click on such a row goes to its place. The book does not
change, and the rows are never saved. They stay until *Clean*, the row's own *Clean* (its right-click
menu also has *Go To* and *Go To Source*), the script's next run, or until their element is deleted;
another book clears them. Choosing a script with Ctrl held first removes the other scripts' rows. The
sample *Paragraphs Without a Full Stop* lists the paragraphs that contain no full stop. Tree scripts
are script packages like the Scripts menu's, in the same folders (*Scripts > Open scripts folder*);
the scripting guide (`docs/scripting/en.md`) says how to add or write one.

## Markdown files

*File > Import > Markdown File…* makes a new book from a `.md` or `.markdown` file; the Markdown file
itself is never changed. Markdown is imported, not opened: *File > Open*, a drop onto the window and
the command line refuse a Markdown file like any file that is not a book. The book is new and
unsaved; *Save As* proposes the Markdown file's name with `.fb2` in its folder. The open book
closes only once the new one is ready, after the usual question about unsaved changes.

- Headings become sections, nested by their levels; a single level-1 heading that opens the file
  becomes the book's title. Text before the first heading, or between a heading and its first
  subheading, goes into an untitled section, as FB2 requires. A heading's `{#id}` becomes its
  section's id; links to headings lead to their sections.
- Emphasis, strong, strikethrough, inline code, `~sub~` and `^sup^` keep their styles; links stay
  links; footnotes become notes in a notes body, as *Style > Footnote…* makes them.
- Notes written with superscript numbers, as AI-written texts give them - "tourists¹" in the text and,
  after a horizontal rule, a paragraph beginning with "¹" - become notes too, when every such paragraph
  after the rule is a note and each number stands exactly once in the text before it; anything else stays
  as it is written.
- Lists become paragraphs that begin with a bullet, their number or a check box; quotes become
  quotes, code blocks code paragraphs line by line, a horizontal rule a subtitle "* * *", tables
  tables with their header cells and alignment.
- The front matter (a YAML block at the top) fills the description: `title`, `author` or
  `authors`, `date`, `lang`, `description` or `summary`, `keywords` or `tags`, `series` with
  `series_index`, `cover`, `genres` (FB2 genre codes). The rest comes from the template, as
  *File > New* makes it.
- Pictures named by a path or a `file:` address, and `data:` pictures, are added to the book; a
  picture on the web is never downloaded and stays a picture naming its address, like a missing
  file - double-click it to choose one.
- Emoji, check boxes, stars and the other symbols readers' fonts may lack become small pictures
  drawn from the bundled Noto fonts, one per distinct character, with the character as their
  alternative text; GitHub's emoji codes such as `:white_check_mark:` too. Letters of every script
  stay text. Private-use characters (icon fonts) are left out.
- A ```` ```mermaid ```` block - a flowchart, a sequence or class diagram and the other Mermaid
  diagrams - becomes a picture where the block stood, drawn by the editor itself without the
  internet: on white, at most twice its own size and at most 1600 px wide, kept as a JPEG or a PNG,
  whichever file is smaller. The diagram's text travels inside the picture file, so *Export as
  Markdown* writes the block back. A block that cannot be drawn stays code and is listed after the
  import; in a quote or a note, where FB2 has no pictures of their own, it stays code too.
- Formulas - `$…$` in a line, `$$…$$` and ```` ```math ```` as a block, as GitHub writes them -
  become pictures drawn by the editor without the internet: one in a line a small picture in that
  line, a block one a picture of its own. A price such as "$5 or $10" and an escaped `\$` stay text.
  The formula's TeX travels inside the picture (and is its alternative text), so *Export as Markdown*
  writes it back; one that cannot be drawn stays as written and is listed after the import.
- A file in UTF-8 or UTF-16 is read directly, one in an older encoding (windows-1251, KOI8-R,
  CP866 and others) is recognised from its text; the editor asks only when it cannot tell.

What could not come over as written - pictures not added, links to headings that do not exist,
HTML tags left out, characters left out - is listed after the import; otherwise the status bar
says what came in.

### Exporting as Markdown

*File > Export > Export as Markdown…* writes the book as one Markdown file; *Export as Markdown ZIP…*
writes a ZIP archive holding the Markdown file and an `images` folder with the pictures as they are.
For the one file, the save dialog asks whether to include the pictures (the box is ticked every
time): they are embedded as JPEG pictures of at most 0.7 MB - a JPEG within that size as it is,
others converted on white, their resolution reduced while too big. An export is a copy made once:
it is no save, nothing remembers it (recent files, folders), and the book stays as it was.

- A YAML header carries the description: `title`, `author`, `translator`, `genres`, `description`
  (the annotation), `keywords`, `date`, `lang`, `src_lang`, `series` with `series_index`, `cover`,
  the source book's, the document's and the publisher's information (`source`, `document`,
  `publish`), the custom information (`custom`) and the stylesheets (`stylesheets`, and Pandoc's
  `header-includes` for other tools). A title page follows: the cover, the book's title, its series
  under it, the authors, a rule.
- Sections become headings by their depth (at most six levels), notes footnotes, quotes, epigraphs
  and annotations quotes, poems their lines with line breaks, subtitles bold lines, a subtitle of
  stars a rule, an empty line a paragraph of a no-break space; strikethrough is `~~`, subscript and
  superscript HTML. Tables are Markdown tables, or HTML tables when cells are merged.
- Named styles stay as `<span class="…">`, with the look the stylesheet gives them imitated in
  Markdown (italic, bold, strikethrough, code) for viewers that ignore the stylesheet.

The export shows a progress bar with *Cancel*; a cancelled export writes no file, and the window
waits for the export before it closes. What could not come over is listed. A one-file export larger
than the 128 MB the import reads is noted: export it as a ZIP to import it again.

Imported again, an exported file gives the book back: the description comes from the header, not
from the title page, which is skipped with the cover; the stylesheets and named styles come back, the
spans losing their imitated look. Markdown other tools wrote comes in too: Pandoc's `abstract`,
`subject`, `publisher`, `identifier`, `cover-image` and `rights` fill their FB2 fields; CSS from
`header-includes`, from local files the header's `css:` names and from `<style>` blocks is translated
to the book's elements (`blockquote` becomes `cite`, `em` `emphasis`, headings `title`; classes and ids
stay); spans and blocks with a class - `<span class>`, `<div class>`, `[text]{.x}`, `::: {.x}` - become
named styles. A stylesheet on the web is never fetched; what the import could not use is listed.

## EPUB books

*File > Export > Export as EPUB…* writes the book as an EPUB 3.3 book; *File > Import > EPUB File…*
makes a new book from an EPUB. Both are copies made once: neither is a save or an open, nothing
remembers them (recent files, folders, settings), and *File > Open* refuses an EPUB, pointing to the
import. Each shows its progress with *Cancel*, and the window does not close while one runs.

### Exporting as EPUB

The save dialog proposes the book's name with `.epub` in its folder. The book is written as the window
has it, edits in the Source view included, and stays as it was.

- A cover page from the description's cover, a title page with the book's title, series, authors and
  annotation, then one page per chapter of the main body - a long chapter is divided between its
  subsections or paragraphs -, the other bodies, the notes on a page of their own (each note with a
  link back to its first reference), and when the document carries a revision history, a closing
  colophon page with the document version and revision history (`epub:type="colophon"`, bookmarked
  *Revision history*).
- Sections, titles, epigraphs, quotes, poems, subtitles, text authors, tables and the inline styles keep
  their structure. Pictures keep their bytes and their alternative text; a block picture's title becomes
  its caption. Links inside the book lead to their targets; links to the web stay as they are.
- The book's stylesheets are translated for EPUB readers over a plain base look; named styles become
  classes of the same names.
- The words the export adds - "Cover", "Title page", "Contents", "Notes" - are in the book's language
  for English, Russian and Ukrainian, else in English.
- The EPUB passes the W3C's EPUBCheck without an error or a warning. It also carries the parts older
  readers use (an NCX table of contents and a guide) and its accessibility data: the schema.org fields
  and a summary saying whether every picture has a text alternative.
- What the export had to fill in - a missing title, language or identifier - and the pictures it left
  out are listed after it; otherwise the status bar says where the file went.

### Importing an EPUB book

The import asks about unsaved changes as *Open* does. The new book is unsaved; *Save As* proposes the
EPUB's name with `.fb2`.

- EPUB 2.0 to 3.3 are read, with the older OEB and DTBook pages they may hold. A book protected by DRM
  is refused with a message; font obfuscation is not DRM. A file that is not a ZIP, a password ZIP, a ZIP
  bomb or a book naming files outside itself is refused with its reason or read without those files;
  nothing outside the EPUB is read and nothing on the web is fetched.
- The reading order gives the text's order, headings give the sections, the table of contents titles the
  pages without a heading. A cover page and a title page that only repeat the description become the
  description and the cover, not text. EPUB 3's and EPUB 2's notes become FB2 notes.
- The description comes from the package: title, authors and translators, language, series, subjects
  (genres where they match), the annotation, the publisher and the ISBN. The roles the Maxima site and
  the FBD Maker know (an editor, an illustrator…) become the custom information they read; other people
  are listed.
- Pictures become JPEG or PNG only: JPEG and PNG as they are; GIF, WebP, BMP and TIFF converted - PNG
  when transparent or of 256 colours or fewer, else JPEG at the quality of *Settings > Other*; SVG
  pictures and drawings are drawn, and an SVG that only frames a picture gives that picture itself; AVIF
  is decoded. A picture of more than 100 megapixels is left out.
- MathML formulas become pictures drawn by the editor, with their text as the alternative; one that
  cannot be drawn keeps its text. Emoji and symbols readers' fonts may lack become small pictures, as in
  the Markdown import.
- The book's classes: italic, bold, struck, raised, lowered or monospaced text becomes those FB2 styles;
  a look FB2 cannot express - centring, small capitals, a size, a colour - becomes a named style with its
  rule in the book's stylesheet; the class most paragraphs carry gives the stylesheet's paragraph rule
  instead of a style on every paragraph.
- Left out and listed: embedded fonts, audio and video (their text and poster picture stay), scripts
  (never run), forms, read-aloud synchronisation, page-number markers and the page list, and the
  positions of fixed-layout pages, whose text and pictures come in reading order.

### Exporting and importing again

A book exported to EPUB and imported again comes back with its text, sections, styles, links, notes,
tables, pictures (byte for byte, with their titles), description, stylesheets and named styles, apart
from these differences:

- the title page and the cover page come back as the description and the cover, not as text;
- ids the export had to change to make them unique keep their new form;
- chapters the export divided into pages are joined again;
- parts of a book that FB2's schema does not allow come back in a valid form;
- pictures nothing in the book shows are not exported, so they do not come back;
- a link to a place the book does not hold comes back as its text.

## PDF export

*File > Export > Export as PDF…* writes the book as a PDF: the book as Preview shows it, on pages of the
size chosen in the save dialog. Like an EPUB export it is a copy made once: the book stays as it was,
and nothing but the chosen page size is remembered - for the open book only, until another book
replaces it. The export is loaded the first time it is used, never at start-up. It shows its progress
with *Cancel*; a cancelled export writes nothing.

### The page size

The save dialog lists nine sizes, *A4*, *B5*, *A5*, *B6* and *A6*, then *Legal*, *Letter*, *Executive*
and *Statement*. It proposes the size the open book was last exported in, else the default of
*Settings > Exports*, format PDF (A4 out of the box). Where the system's save dialog cannot show the list, the
editor asks for the size in a window of its own after the dialog.

### Save in ZIP archive

The save dialog also offers *Save in ZIP archive*, as the book's last PDF export left it, else as
*Settings > Exports* has it. Ticked, the export writes a ZIP
archive instead of the PDF, named `.zip`: it holds the PDF and an FBD file with the book's description and
its cover pictures, as *Export as FBD…* writes it, both named after the archive. Importing that archive
gives the book back without a question. Where the system's save dialog cannot show the box, the editor's
own window asks for it with the page size.

On Windows and macOS the name and the type in the save dialog follow the box: ticked, the name ends in `.zip`
and the ZIP archive type is selected; unticked, the name and type go back; choosing the ZIP archive type ticks
the box. Linux's save dialog tells the editor its boxes only when it closes, so there the name changes after
it - and when a file of the new name exists, the editor asks before replacing it, on every system. The TXT
export's box and Save As's *Save as ZIP archive* work the same way.

### What the PDF holds

- A cover page with the description's cover picture, and a title page as printed books set it: the
  authors and the title large in its upper part, each series in brackets under the title, the
  publisher and the year small at its foot. The annotation follows on a page of its own, without a
  heading (bookmarked *Annotation*). Then the book's bodies as the Body view shows them (the cover
  Preview draws at the top is not printed again): each body and each top-level section after a
  body's first on a new page, so a body's own title shares its page with the first section. The
  document's history ends the book (bookmarked *Revision history*). The page numbers are at the
  foot.
- Notes at the foot of the page that refers to them, under a short rule, each beginning with its title
  and leading back to the reference. A note referred to twice is printed once. Notes nothing refers to
  come after the text.
- Bookmarks: the cover page, the title page, the annotation, the titled sections, nested as the book
  nests them, and the revision history.
  Links inside the book lead to their targets; links to the web stay as written.
- Searchable text: every word can be found and copied, ligatures read as their letters. The structure
  is tagged (headings, paragraphs, pictures with their alternative text, tables, links) for screen
  readers.
- The whole description in the PDF's metadata: title, authors, annotation, keywords, genres, language,
  date, publisher, translators, ISBN, and the series as Calibre reads it. The editor also records the
  description itself and a few hints, so that the book can be recreated from its PDF later.
- The file is archival: PDF/A-2U, checked by the editor before it is written.
- A picture's title is printed under it as its caption. A paragraph that goes on onto the next page goes
  on there without its first-line indent.

The words the export adds - the cover's description, the notes' heading - are in the book's language
(English, Russian or Ukrainian, else English).

### Fonts

The text is printed in the text font of *Settings > Exports* (PDF; Noto Serif out of the box); code in
DejaVu Sans Mono. A font the book's stylesheet names is replaced by the shipped family of the same kind,
so titles set in a sans-serif font stay sans-serif. Characters no shipped font has are drawn with a
system font, and the summary lists them.

### When the export finishes

A summary lists what the PDF could not keep as the book has it: pictures left out (no data, not a
picture, more than 100 megapixels), links to ids the book does not have (written as text), ids used
twice (kept by their first place), a missing title (the file's name is used) or language. A book of
more than 20,000 pages, or more than 100,000 notes, is refused before printing.

### Settings > Exports

*Format* at the top chooses the export whose settings are shown: PDF, EPUB, Markdown or TXT. Every option an
export's dialog offers has its default here. The defaults serve a book's first export; the choices made in the
dialog then stay with that book until another book is opened, imported or made, or the editor closes. They are
never stored.

- **PDF:** the page and fonts below, and *Save in ZIP archive*.
- **Markdown:** *Include pictures*, for the one-file export.
- **TXT:** the encoding - always UTF-8, or by the book's language with one encoding each for English, Russian,
  Ukrainian and other books -, *Byte-order mark in UTF-8 files* and *Save in ZIP archive*.

The PDF page:

- *Default page size*, *Text font*, *Text size* (smaller, standard, larger, custom) and *Margins*
  (narrow, standard, wide, custom). Beside the text size and the margins their value for the default
  page size is shown, in points and millimetres; with *Custom* that value can be typed (6 to 24 pt,
  5 to 50 mm) and holds for every page size. Beside each its default is shown, with *Reset*; *Reset
  all* puts the page back.
- *Add font from file…* adds a TrueType or OpenType font file (from a collection, the face you choose);
  *Add installed font…* one of the computer's fonts. A font whose licence forbids embedding is refused
  with the reason; one that forbids subsetting is embedded whole. The editor keeps its own copy, in its
  data folder (a portable copy: in `user/fonts/`), so the original may be moved or deleted. *Remove*
  removes an added font; Noto Serif then becomes the text font again.

## PDF import

*File > Import > PDF File…* makes a new book of a PDF, or of a PDF inside a ZIP archive. The window's
book is replaced as by *File > New* - with the usual question when it has unsaved changes - and the new
book is unsaved, with no file of its own: Recent files, the settings and the folders the dialogs start
in stay as they were. *File > Open* refuses a PDF and points here. The import is loaded the first time it
is used and shows its progress with *Cancel*, which leaves the window's book as it was.

What comes back depends on where the PDF came from:

- **A PDF the editor exported** gives its book back as it was: the description, every body, section,
  block, inline mark, id, link, note and stylesheet, JPEG pictures byte for byte and PNG pictures pixel for
  pixel. What a PDF cannot hold is listed in the summary - for instance notes that come back ungrouped.
- **A PDF made from text** by another program gives its text: from its structure when it is tagged and
  its tags hold all its text in the order its pages read; else, and for the pages its tags leave out, from
  its layout - columns one after the other (around pictures too), headings by the bookmarks and the type
  sizes, paragraphs by indents and spacing,
  running heads and page numbers left out, words broken at a line's end joined (with a soft hyphen always,
  with a plain one when the dictionaries know the word), bold and italic, pictures, tables and drawings
  (as pictures). Its document information gives the description. Cyrillic written with Latin-1 letters is
  put right.
- **A scanned book with a text layer** (recognised by a program such as ABBYY FineReader or Acrobat) gives
  its layer's text, with its recognition errors as they are; the first page's picture becomes the cover,
  and the other page pictures are left out. A scan without a text layer, or whose layer is garbage, is
  refused with the number of pages concerned: the editor does no text recognition.

Whatever the PDF, the book comes in as valid FB2: what the FB2 schema does not allow - a book that was not
valid when it was exported, say - is set right (paragraphs beside subsections get a section of their own,
a title's stray parts become its lines), and the summary counts it. Genres outside the schema's list, which
the editor allows, come back as written.

A ZIP archive may hold several PDFs (the editor asks which) and FBD files. When it holds an FBD with the
PDF's name, the editor asks whether to take the book's description from it, naming it; when none has the
name, it lists them with *None*. For the editor's own PDF the question names both descriptions, and none is
asked when they are the same. An FBD that cannot be read is named with its problem, and the PDF's
description is used.

A PDF protected by a password asks for it, and again after a wrong one; one that forbids copying its text
asks for its owner's password. Damaged and hostile files end in a message - nothing in a PDF runs, and
nothing is fetched. Comments, attached files, sounds, videos and scripts are left out and counted in the
summary.

## TXT files

### Exporting as TXT

*File > Export > Export as TXT…* writes the book as plain text. The Save dialog offers the encoding - UTF-8,
and the encodings made for the book's language (Russian: windows-1251, KOI8-R, IBM866, ISO-8859-5, KOI8-U,
x-mac-cyrillic; Ukrainian: windows-1251, KOI8-U, x-mac-cyrillic; English: windows-1252, ISO-8859-1,
ISO-8859-15, macintosh; any other language: all 29) - *Byte-order mark* and *Save in ZIP archive*. Where the
system's dialog cannot show them, the editor's own window asks right after it.

- The file opens with a title page: the title, each series in brackets, the authors, then the annotation.
- The text follows, one paragraph per line; titles, subtitles, verses and table rows on lines of their own,
  table cells separated by tabs. How illustrations appear is controlled by *Settings > Exports > TXT > Image
  placeholders*: *Always (with [Image] placeholder)* (default, emitting *[Image: …]* or *[Image]*), *Only with
  title or alternative text* (emitting plain caption text without brackets or label, omitting untitled images),
  or *None* (omitting regular illustrations cleanly with tidy spacing and skipping image-only paragraphs).
  Special character pictures (`#ch-...`) always emit their Unicode characters, and links inside the book give
  their text while links outside it give their address.
- Each note follows the paragraph that first refers to it, between *--- Note 1 ---* and a line of dashes; the
  reference reads *[1]*.
- A record of the description closes the file - title, series, people, genres, languages, the publication -
  and a line naming the editor and its version. Its labels are always English; the words inside the text
  (*Note*, *Image*) are in the book's language. Header metadata and inline notes stay intact so TXT round-trip
  continues working under all three image placeholder settings.
- Characters an encoding cannot write take a plain form (quotes, dashes, the ellipsis, No.) or a question
  mark; a summary names them. Lines end with CR LF.
- *Save in ZIP archive* writes the TXT and an FBD with the book's description and cover in one archive.

### Importing a TXT file

*File > Import > TXT File…* makes a new book of a text file, or of a TXT in a ZIP archive (an archive with
several asks which).

- The encoding is read from a byte-order mark, else UTF-8, else judged from the words; when it cannot be
  told, the editor asks, the likeliest encodings first.
- The paragraphs are told from the file's layout: blank lines between wrapped paragraphs, an indent at each
  paragraph's start, or one paragraph per line. Words broken at a line's end are joined when the spelling
  dictionaries know the joined word.
- The book is one body; its title is the file's name, the rest of the description the template's.
- A TXT the editor wrote comes back with its description and its notes, linked from their references.
- An FBD gives the whole description, cover included, without a question: in an archive, the one paired with
  the TXT or named after it (else the list, with *None*); beside a TXT, the one with its name.
- Binary files, empty files, files over 128 MB and FictionBook books are refused; *File > Open* refuses a
  `.txt` and names this command.

### After an import

An import keeps nothing of the file it read: the book is a new one, as *File > New* makes it, and its first
*Save As* proposes the name made from its description, as for any new book. The Markdown, EPUB, PDF, TXT, MOBI and Document imports also take an FBD lying beside a file the editor
did not make (the PDF import asks first); the editor's own files keep the description they carry.

## MOBI and KF8 files

### Exporting as MOBI

*File > Export > Export as MOBI…* writes the book as an unencrypted Kindle / Mobipocket e-book. The Save
dialog offers *Format* and *Save in ZIP archive* (where the system dialog cannot show them, the editor asks
in a small options dialog right after).

- **Formats**: *MOBI 7 + KF8 (joint .mobi)* (default) packing both MOBI 7 and KF8 in one file with pictures
  stored once for broadest out-of-the-box support across old and modern readers; *MOBI 7 (.mobi)* for older
  readers alone; or *KF8 (.azw3)* for modern Kindle readers with translated CSS stylesheets.
- **Book pages and navigation**: a single cover image (through the reader's native cover metadata, never
  duplicated inline), a printed-book title page (authors, title, series, and publisher/year when present),
  the annotation on a page of its own right after the title page (bookmarked *Annotation*), a native device
  navigation index (always written, even when the inline HTML table of contents is set to *None*; otherwise
  the inline table of contents appears *After title page* [default] or *At the end*), the book's bodies and
  notes, and a closing *Revision history* page with the document version and revision history when present.
- **Cover and pictures**: cover images are converted to baseline JPEG and paired with a cover thumbnail for
  reader shelves; non-JPEG/PNG pictures are converted automatically and oversized pictures are scaled to stay
  within reader limits.
- **Notes**: classic MOBI 7 always emits bidirectional jump-to-end links; KF8 (and the KF8 half of joint
  files) emits Kindle pop-up footnotes when *Pop-up footnotes (KF8)* is enabled, or plain jump-to-end links
  when switched off.
- **Series in reader title and opening location**: *Settings > Exports > MOBI* defaults to adding the series
  and number (`Series #3 — Title`) to the title shown in the reader's library list (or *Number before title*,
  or *Off*) without altering the title page or round-trip title, and can open the book at the *Title page*
  or the *Start of main text*.
- **Save in ZIP archive**: packs `<name>.mobi` or `<name>.azw3` uncompressed (ZIP store, since MOBI text is
  already compressed) together with `<name>.fbd` compressed (ZIP deflate) into `<name>.zip`.

### Importing a MOBI, AZW3, AZW, or PRC file

*File > Import > MOBI File…* makes a new unsaved FB2 book from an unencrypted `.mobi`, `.azw3`, `.azw`, or
`.prc` file, directly or inside a ZIP archive (archives holding several books ask which one to import).

- **Supported formats**: MOBI 7 (uncompressed, PalmDOC, and HuffCDIC; UTF-8 and Windows-1252), joint MOBI 7 +
  KF8 (reading KF8 first and falling back automatically to MOBI 7 if the KF8 part is damaged), standalone KF8
  (`.azw3`), and plain PalmDOC (`.prc`). Third-party FB2 converter marks, KF8 stylesheets, vector SVGs, and
  MathML formulas are translated to valid FB2 2.1 with JPEG/PNG pictures only.
- **Reversible round-trip**: files written by this editor carry a verified embedded `MFBE` metadata record
  (ignored cleanly by reading apps) so re-importing them restores the full original description, stylesheets,
  named styles, bodies, notes, attributes, and binary IDs. If the file was edited externally in another tool,
  the editor detects the change and imports the edited text or metadata as a regular MOBI without overwriting
  your external edits.
- **Refusals**: DRM/encrypted books, Amazon KFX files, oversized or malformed containers, and FictionBook
  files chosen via *All files* are refused with a clear message. *File > Open* also refuses MOBI books and
  MOBI-only ZIP archives, pointing to *File > Import > MOBI File…* (while still opening a ZIP that contains
  an FBD beside a MOBI).
- **Archive and sibling FBD files**: inside a ZIP archive, a matching `.fbd` is applied silently to foreign
  books, or checked against the embedded description of an editor-made MOBI (silent when identical; asks
  whether to take *The FBD's*, *The MOBI's*, or *Cancel* when they differ); unmatched multiple FBDs open a
  chooser with *None*. Outside a ZIP archive, a sibling `<name>.fbd` is applied to foreign MOBI files and
  ignored for the editor's own bare exports; an outside `.fbd` beside a ZIP archive is never read.

### MOBI export settings

*Settings > Exports > MOBI* sets the default *Format*, *Table of contents*, *Series in reader title*, *Open
book at*, *Pop-up footnotes (KF8)*, and *Save in ZIP archive*, each showing its out-of-the-box value with
*Reset* and *Reset all*. Choices changed in the Save dialog (*Format* and *Save in ZIP archive*) stay with
the open book for subsequent exports until another book takes the window or the editor restarts. The MOBI
export and import modules load on demand only when used.

## Document files (DOCX, ODT, DOC, RTF)

### Exporting as Document (DOCX and ODT)

*File > Export > Export as Document…* writes the book as a standalone, unencrypted Microsoft Word
(`.docx`) or OpenDocument Text (`.odt`) document offline without requiring Microsoft Word or
LibreOffice. The Save dialog offers two file-type filters (*Word documents (\*.docx)* and
*OpenDocument Text (\*.odt)*), *Page size* (the same nine portrait page sizes as PDF export), and
an independent *Save in ZIP archive* checkbox (where the system dialog cannot show them, a compact
options window offers *Format*, *Page size*, and *Save in ZIP archive* right after). Typing an
explicit `.docx` or `.odt` extension when not saving as ZIP overrides the filter automatically.

- **Layout and navigation**: cover page centered within page margins (suppressing an exact-match
  duplicate leading body cover automatically while preserving a distinct frontispiece), title page,
  annotation, pre-populated clickable native Table of Contents (*After title page*, *At the end*,
  or *None*, with zero startup "Update fields?" popup), centered footer page numbers suppressed on
  the cover and title pages, translated FB2 CSS rules, and a revision history colophon.
- **Notes**: referenced FB2 notes become native *Footnotes* (bottom of page) or *Endnotes* (end of
  document); any unreferenced notes are printed cleanly in a closing *Notes* section.
- **ZIP archive option**: ticking *Save in ZIP archive* writes `<name>.zip` holding uncompressed
  `<name>.docx` (or `<name>.odt`, matching the active format filter) and compressed `<name>.fbd`
  side by side.
- **Reversible round-trip**: editor-exported `.docx` files embed a standard OOXML Custom XML Part
  and editor-exported `.odt` files embed `<meta:user-defined>` properties in `meta.xml` with
  SHA-256 content digests so re-importing an untouched `.docx` or `.odt` restores the full FB2
  description, stylesheets, FBD Maker roles, Maxima identities, and structure, while editing the
  file externally in Word or LibreOffice preserves all text and picture edits alongside the saved
  FB2 metadata.

### Importing Documents (DOCX, DOC, ODT, RTF)

*File > Import > Document File…* creates a new unsaved FictionBook 2.1 document from a standalone
`.docx`, legacy `.doc` (Word 97–2003, best-effort Word 6.0/95, and RTF-in-`.doc`), `.odt`, or
`.rtf` file — or a `.zip` archive holding one (or more, via the archive chooser) — and opens
directly in Body view.

- **Clean semantic FB2 output**: explicit headings 1–6 (and outline levels) become nested sections
  without heuristic guessing by font size or centering; inline emphasis/bold/strikethrough/sub/sup/
  code and footnotes/endnotes map to clean semantic FB2; tracked insertions are accepted while
  deletions and comments are omitted and counted; OMML/MathML equations become readable plain text;
  SVG pictures prefer paired raster fallbacks (rasterizing standalone SVGs offline); nested tables
  are flattened safely; and arbitrary visual formatting is dropped and summarized.
- **Companion FBD & safety**: encrypted `.docx`/`.doc`/`.odt`, macro-enabled `.docm`, non-text ODF
  (`.ods`/`.odp`/`.ott`/`.fodt`), pre-Word-6 `.doc`, and empty files are refused with clear
  messages; embedded macros (`vbaProject.bin`, ODT `Basic/`/`Scripts/`, legacy OLE2 `Macros`/`VBA`)
  are never executed and are ignored and reported. Bare foreign documents auto-apply a sibling
  `.fbd`, while `.zip` archives pair `.fbd` files matching the PDF/TXT/MOBI rules (prompting only
  when an archive `.fbd` differs from an editor-exported `.docx` or `.odt`). *File > Open* refuses
  bare or unpaired `.docx`/`.doc`/`.odt`/`.rtf` files and points to *File > Import > Document
  File…*, while `.zip` archives pairing any document with `.fbd` continue opening in FBD ZIP
  Package mode.

### Document export settings

*Settings > Exports > Document* sets the *Default format* (`DOCX (.docx)` or `ODT (.odt)`), *Default
page size*, *Margins* (Narrow / Standard / Wide / Custom mm reusing PDF proportions), *Font family*
(9 curated cross-platform fonts or *Custom…*, written by name without font embedding), *Text size*
(10–14 pt), *Table of contents*, *Notes placement*, and *Save in ZIP archive*, each with its
built-in default, *Reset*, and *Reset all*. The Document export and import modules load lazily on
demand only when used.

## Manual OCR Editor Mode

When importing a scanned or image-heavy PDF via *File > Import > PDF File…* with OCR enabled, the
editor detects whether any pages require recognition and asks whether to run **Automatic OCR**
(existing one-shot import) or open **Manual OCR Editor** mode. Searchable text PDFs continue
importing directly without prompting, and *File > Import > PDF File (Manual OCR)…* or selecting
**New Manual OCR…** from the toolbar **New** split button opens any PDF directly in Manual OCR
Editor mode (without changing *Settings > Other > Startup mode*). *Tools > Batch Converter…*
remains non-interactive and always uses Automatic OCR.

- **Focused workspace**: the Document Structure sidebar switches to a virtualized **PDF Pages**
  thumbnail list, the view switcher shows **Page** and **Description** (*Body*, *Source*, and
  *Styles* are hidden; *Binary Objects* stays hidden inside *Description* until an FB2 book is
  generated, replaced by a live cover preview) with the **Recognized Text** pane toggle pinned on
  the right side of the switcher bar. A dedicated **OCR** menu and a workflow-ordered OCR action
  bar (*Page*, *Layout*, *Recognition*, and *Generate FB2…*) appear while the **Page** view
  separates recessed mode switches, tactile action buttons, flat view/content tabs, and a
  contextual area inspector with descriptive tooltips across all controls. Completely inapplicable
  top-level menus (*Add*, *Style*, *Scripts*) are hidden in Manual OCR and Package modes, while
  *Tools* stays visible for Settings and Batch Converter, and mutually exclusive menu options use
  radio bullets (`●`).
- **Page spine & clipboard management**: each page is backed by an independent UUID-addressed
  lossless PNG (and optional extracted PDF text layer), enabling full page-list editing in the
  **PDF Pages** sidebar and **OCR** menu: drag-and-drop single or multi-selected pages to reorder
  (with a confirmation prompt citing the moved page numbers) or use *Reorder* (*Move Up/Down*,
  *First/Last*, *Move Before/After Page…*), **Insert Pages Before/After…** from PNG, JPEG,
  single- or multi-page TIFF, WebP, BMP, or another PDF (displaying the exact page count before
  inserting; GIF is unsupported), **Replace Page Image…** (offering to clear or keep existing
  areas), **Extract Page to PNG…**, **Delete Page(s)…** (with confirmation and single-step Undo,
  keeping at least one page), and system clipboard operations (**Copy Page to Clipboard**, **Insert
  Page from Clipboard**, and **Copy Area as Image** on any area type).
- **Area zoning and semantics**: draw, drag, resize, delete, and reorder semi-transparent areas on
  each page in four types — **Text** (with an optional **Section Title** flag for starting a new
  FB2 `<section>`), **Notes** (assembled into `<body name="notes">`), **Image** (embedded as
  JPEG/PNG with optional per-image scan-cleanup opt-in, plus one-click **Mark Entire Page as
  Image** from the page context menu or canvas bar), and **Ignored** (skipped and excluded from
  recognition). Each Text or Notes area supports `Auto` or any installed OCR language pack, and any
  single Image area or whole page can be marked as the book **Cover** (updating the Description
  cover preview live; marking a page as full-page Cover confirms and clears existing areas on that
  page first so full-page covers and areas never coexist).
- **Interactive OCR & Verification Pane**: right-click an area, click **Recognize All** in the
  Verification Pane action strip (recognizing all unrecognized and stale non-edited areas on the
  active page while preserving manual edits), or run scoped recognition (*Current page*, *Selected
  pages*, *All pages*, *Page range*, *Odd pages*, or *Even pages*) with progress and cancellation.
  Open the dockable **Verification Pane** (side or bottom, with compact icon-only dock and close
  buttons in the header) to inspect and edit text with live Hunspell **spell checking** (red wavy
  underlines, right-click replacement suggestions, *Ignore all*, and *Add to dictionary*), switch
  between editable **Recognized** text and read-only **Embedded** PDF text + **Copy Embedded Text**
  on pages that carry an embedded text layer, jump between low-confidence uncertain words, and keep
  manually edited text protected during subsequent recognition and FB2 generation.
- **Templates Library & scoped clearing**: save the active page's layout as a reusable named
  template in the **Templates** manager, edit template areas directly, and apply templates in a
  fire-and-forget step across any page scope (automatically skipping ignored pages and full-page
  covers). Scoped **Clear Areas** removes areas across a chosen scope as one undoable step.
- **Scan preprocessing & auto-layout**: rotate pages (`90°` CW/CCW, `180°`, or Auto-rotate OSD),
  auto-deskew or manually straighten (`-15°` to `+15°`), physically **Split** two-page spreads
  (L->R, R->L, or Top->Bottom, with auto-gutter detection or interactive **Manual
  Vertical/Horizontal Cut** guidelines to split into two independent lossless PNG pages or crop one
  side; splitting refuses pages that already have areas so coordinates never become misaligned, and
  splits the embedded PDF text layer alongside the image with single-step Undo), toggle **Ignore
  Page** from the page context menu (dimming skipped pages in the list), adjust **Scan Cleanup**
  (background normalization, despeckle, invert, brightness/contrast) for recognition without
  altering source artwork unless opted in, or run offline **Auto-Analyze Layout** (defaulting to
  *All pages* with session-sticky scope and prompting to Replace, Skip, or Cancel when areas already
  exist).
- **Self-contained `.fb2ocr` projects, import resolution & remembered view**: save and reopen
  projects via *File > Save*, *File > Save As…*, *File > Open…*, *File > Open OCR Project…*,
  Recent files, or OS file associations (for installed MSI, DEB, RPM, AppImage, and DMG builds).
  Each `.fb2ocr` ZIP stores every page as an immutable, uncompressed (`STORE`) lossless PNG
  (`pages/<uuid>.png`) with fast 64 KiB raw pass-through on re-save, optional deflated embedded
  text layers (`pages/<uuid>.text.json`), and `project.xml` (ordered UUID page spine, areas,
  language tags, edited texts, transforms, cover selection, and book metadata). Reopening a saved
  `.fb2ocr` project restores your last viewed page, zoom/fit mode, and Verification Pane dock
  automatically from `<Config>/ocr-project-views.json` without modifying or dirtying the project
  file (respecting *Settings > Other > Restore last reading position*), and the **Save** button
  stays disabled while a saved project has no unsaved edits. *Tools > Settings > OCR* configures
  both the **Manual OCR import resolution** (**Current** default — preserving native scan DPI from
  PDFs, 300 DPI fallback for vector pages, and keeping inserted image pixels untouched — or **Fixed
  DPI** `100–600`) and the **Default page view** for new PDFs (**Fit Page** by default, **Fit
  Width**, or **100%**).
- **Generate FB2**: click **Generate FB2** (or *OCR > Generate FB2…*), save if dirty, optionally
  toggle *Rejoin end-of-line hyphens* and *Merge paragraphs across pages*, recognize any remaining
  unrecognized areas while preserving edited text, and transition straight into normal FB2 editing
  mode with a valid FB2 2.1 document in memory.
- **AI Assistant in Manual OCR mode**: when an AI provider is enabled, the AI Assistant panel
  exposes context-scoped Manual OCR tools covering *Description* metadata, recognized Text/Notes
  plain text (`list_ocr_page_areas`, `get_ocr_area_text`, `set_ocr_area_text`), and non-geometry
  OCR workflows (project status, paginated page lists, uncertain-word inspection, page rotation,
  deskew, scan cleanup, Cover/Image/Ignored page roles, area type/order/language/templates without
  wiping existing recognized text, single- and confirmed multi-page layout analysis and OCR with
  language-pack diagnostics, regex-validated Project and Global accuracy rules, and confirmed FB2
  assembly). Deferred **OCR Font Training** tools unlock automatically when *Train Custom Book
  Font* opens or on demand when you ask the assistant to prepare, diagnose, validate, or propose
  a font training run (launching the interactive training dialog with visual Before/After review
  on approval). Reversible workflow edits undo cleanly in one step, and scan images, line-crop
  PNGs, PDF bytes, `.traineddata` binaries, and raw OS paths are never transmitted. Right-click
  any Text/Notes area or recognized text selection to ask or reference it in AI, attach areas via
  the `+ Area` picker, or run one-click *Proofread area*, *Proofread page*, and *Fill Description*
  actions. When AI is set to *Disabled*, all AI controls remain completely hidden.

## Batch Converter

*Tools > Batch Converter…* converts whole folders and folder trees of e-books unattended without altering
the book currently open in the editor, Recent files, or remembered Open/Save As folders. The utility and
each format converter load on demand only when used.

- **Two direction tabs across six full-book formats** (**EPUB**, **MOBI / KF8**, **PDF**, **TXT**,
  **Markdown**, and **Document**; standalone FBD is excluded):
  - **From FB2**: converts bare `.fb2` files and `.fb2.zip`/`.zip` archives holding FB2 books
    into one chosen target format, using Batch Converter's own persistent copy of export format
    settings (initialized on first open from *Settings > Exports*, shown as a compact summary with
    an *Export settings…* button supporting *OK*, *Apply*, and *Cancel* without modifying global
    *Settings > Exports*; disabled for EPUB, which has no format-specific options) and applying the
    same safe export-time repairs as single-file export. For **Document**, *Export settings…* chooses
    between `DOCX (.docx)` and `ODT (.odt)` (shown in the summary bar); for **TXT**, *Export
    settings…* also sets *Image placeholders*.
  - **Fix broken XML in memory** (checked by default on *From FB2*): when checked, malformed FB2
    XML files (such as mismatched or unclosed tags) are repaired in memory before conversion without
    ever altering the source files on disk, and logged under **Fixed** in the report summary and
    details; when unchecked, broken XML files are skipped cleanly and logged under **Skipped** (with
    no interactive prompts). Unrecoverable non-FB2, 0-byte, or binary files are still reported as
    *Failed*.
  - **To FB2**: converts either *All supported formats* (checked by default) or any chosen
    subset of individual formats (with the single **Document** checkbox covering `.docx`, `.doc`,
    `.odt`, and `.rtf`) into valid UTF-8 FB2 2.1 books with JPEG/PNG-only pictures, preserving
    reversible round-trip fidelity for editor-made files and applying companion `.fbd` files
    automatically without prompting.
- **ZIP archive inputs and *Save output in ZIP archive***:
  - Both directions discover bare files and `.zip` archives (including `.md.zip` bundles with local images
    and stylesheets and `.epub` inside `.zip`; nested archives, non-book files, and bookless `.zip`
    archives are ignored silently, while damaged, encrypted, or unsafe archives are reported as Failed).
  - A single-book `.zip` names its output after the archive (stripping compound extensions such as
    `.fb2.zip` and `.md.zip`); a multi-book `.zip` places its outputs in a subfolder named after the
    archive (mirroring internal subfolders when *Keep folder tree structure* is checked).
  - *Save output in ZIP archive* sits right inside the format area on both tabs: it writes `<name>.fb2.zip`
    on *To FB2* (off by default), `<name>.zip` with companion `.fbd` for PDF, TXT, MOBI/KF8, and Document
    (initialized from *Settings > Exports*), `<name>.md.zip` for Markdown (off by default), and is
    disabled and unchecked for EPUB.
- **Folders, tree layout, in-place, and overwrite**:
  - *Include subfolders* and *In-place conversion* are checked by default (with symlink/junction cycle
    protection). *In-place conversion* writes outputs beside each input file and disables Destination path,
    Destination *Browse…*, and *Keep folder tree structure*. Unchecking *In-place conversion* enables
    Destination and defaults *Keep folder tree structure* to checked while *Include subfolders* is checked
    (mirroring the source tree in the destination folder).
  - *Overwrite existing files* starts unchecked on first open. All Batch Converter settings — paths,
    direction, formats, *In-place*, *Fix broken*, *Overwrite*, ZIP choices, output file naming
    pattern and transliteration, parallel thread count, and per-format export settings — are
    persisted in `batch-converter.json` across restarts (when multiple converter dialogs are open,
    the last dialog closed wins), while global `settings.json` is never modified. When *Overwrite
    existing files* is unchecked, existing outputs are preserved and recorded as Skipped; when
    checked, existing outputs are replaced atomically once conversion succeeds, while overwriting
    an input file with itself or overwriting the currently open editor book is always refused and
    reported as Failed.
- **Output file naming and transliteration** (shared by both *From FB2* and *To FB2* tabs):
  - **Keep source file name** (default): keeps the source file's base name (archive name for
    single-book ZIPs, `<archive>/<entry>` for multi-book ZIPs). The pattern input is disabled and
    *Transliteration* is locked to *Auto* (unchanged default behavior).
  - **Custom pattern**: enables the pattern box and *Transliteration* (*No transliteration* to keep
    original Unicode characters, or *Transliterate* to convert non-Latin letters to ASCII Latin
    while leaving already-Latin text untouched). Supported metadata placeholders are `%t%` (title),
    `%a%` (authors), `%s%` (series), `%sn%` (series number), `%l%` (language), and `%st%`
    (subtitle, read from `<custom-info info-type="subtitle">` or a leading `<subtitle>` in the main
    body) — for example `%t% by %a% - %s% (%sn%)`. Empty fields and empty brackets are cleaned up
    automatically, OS-disallowed characters (`\ / : * ? " < > |` and line breaks) are blocked in
    the template box and sanitized in metadata values, Windows reserved device names are guarded,
    and stems fall back to the source file name when all placeholders are empty.
- **Parallel conversion, modal lock, and *Cancel***:
  - *Parallel conversion* runs multiple conversions concurrently with a worker-count selector defaulting to
    `logical CPU cores - 1` (adjustable from `2` up to `cores - 1`; disabled on 1–2 core systems). When
    two parallel workers resolve to the same target output path, the second is skipped cleanly rather than
    racing.
  - While scanning or converting, an overall progress bar sits above a compact scrollable list of active
    worker rows, and every action besides *Cancel* (including closing the dialog or main window) is locked.
    Clicking *Cancel* during scanning returns to the editable form with zero files written; clicking
    *Cancel* during conversion aborts active work promptly, removes all partial and temporary files, keeps
    already-completed outputs intact, and shows the partial Cancelled report.
- **Unattended errors and *Save report…***:
  - Individual failures (corrupt files, password-protected PDFs, DRM/encrypted MOBI/EPUB files) never halt
    the batch. At completion, the on-screen report lists summary counts (Total, Converted, Fixed,
    Skipped, Failed) plus Failed, Skipped, and Fixed entries with filter buttons. *Save report…* writes
    a UTF-8 plain-text report atomically to disk containing run options, summary counts, Failed,
    Skipped, Fixed, and *Warnings on converted files* (non-fatal warnings from succeeded books).
- **AI-assisted Batch Conversion**:
  - When an AI service is enabled, switch the AI Assistant panel header from **Workspace** to
    **Batch Conversion** to configure conversion direction, formats, naming patterns, and options,
    open native folder pickers (exposing only leaf folder names — never full OS paths — to the AI
    service), review an inline confirmation card before launching the strictly modal *Tools > Batch
    Converter…* dialog, and analyze the resulting conversion report. Your Workspace and Batch
    Conversion conversations stay separate in memory and clear together when the assistant is
    turned off.

## The Styles view

*View > Styles*, after the Source view, shows the book's stylesheets - each a group with its type, the
first CSS one marked as the default - and their rules, one per selector. Selecting a rule shows its
declarations in a framed CSS box on the right - empty for a new rule, with a hint of what to type -
that completes the standard property names and, after a colon, the property's keywords; *Apply*
(Ctrl+Enter, Cmd+Enter on macOS) writes them into the rule. After *Add style…* the caret is
already in the new rule's box. *Add style…* opens a dialog with two choices: *Style of an element*, picked from a list of the FB2 elements that typing narrows (a selector such as `epigraph p` may be typed whole), or *Named style*, typed by its name alone - the class's dot is added; every control explains itself in its tooltip. The new rule goes to
the selected stylesheet, else to the default one - a book without a stylesheet gets one for its first
selector -; *Rename…*, *Remove* and *New stylesheet* do what they say. Renaming a class that the text
uses asks whether to rename its uses too.

Only what works in an FB2 book is accepted: selectors made of FB2 elements and classes (`p`,
`section > title`, `p.letter`, `.sign`) - "div > span" is refused because it matches nothing in an FB2
book - and standard CSS properties with valid values - `-webkit-hyphens` and misspelt names are refused
with the reason. A stylesheet of another type, or CSS the editor cannot read, is shown as read and kept
exactly as it was. A property set differently by two stylesheets for the same selector is marked on
both and reported by Validate. Each change is one Undo step; *Save* writes the stylesheets with the
book.

## Named styles

*Style > Named Style ▸* lists the classes of the book's stylesheets by name. With text selected, the
chosen style is put on the selected part of each paragraph; without a selection it becomes the style
of the paragraph, verse, subtitle, text author, table or cell at the caret. *Remove Named Style* takes
it away. The Body view's context menu offers the same submenu. The entries are greyed with the reason
when the book defines no class or nothing at the caret can carry a style. In the Body view styled text
carries a very faint dotted underline. Resting the pointer on it names every style in effect there, the
outermost first ("Named styles: sign, letter"), says which one no stylesheet defines, and shows the
element's id on a line of its own; tables and cells are named too. Preview shows the styles themselves.

*View > Show Book Styles* - also on the Commands toolbar, beside Preview - draws the book's own
stylesheets in the Body view while you edit, as a reader draws them over its own look. It starts off
and is remembered. The book's rules win over the Body view's look; the editor's marks - the caret, the
selection, spelling marks, the ids' tabs, the named-style underline, table marks and search highlights -
stay on top. Colours are drawn as the book sets them, in the dark theme too. What would take an editing
function away is held back or limited: nothing hides text, shrinks it below a readable size, moves it
out of the view or onto other text, fixes, transforms, clips or animates it, blocks the pointer or the
selection, or loads anything but a picture written into the stylesheet (`data:`). Fast mode wins: while
it is on, the entry is greyed with the reason and keeps its check mark. Showing the styles changes
nothing in the book.

## Preview

*View > Preview* (Shift+F5), its toolbar button beside Validate and the small button at the right of
the status bar show the book as an e-book reader does - its stylesheets on top of a reader's usual
look - over the whole window, opened at the caret's element (in the Source view at the selected one).
It scrolls through the whole book; links jump and *Back* (Alt+Left) returns, a note reference opens
the note in a small window. Nothing can be typed, pasted or dropped, and nothing is fetched from the
web. Esc, *Close* or the window's own close button returns to the editor exactly as it was - the
window itself closes only once Preview is closed. A long book shows "Rendering…" with
*Cancel* while Preview builds.

## Ids

An element that has an id - the target of a link such as `#chapter-2` - shows it in the Body view as a
small `#id` tab at its top right: a paragraph, verse, subtitle or text author is also faintly tinted,
a quote, epigraph, poem or annotation faintly outlined, a section shows the tab beside its title, a
table cell a small `#` in its corner (the id in its tooltip). The tabs are not part of the text: they
take no clicks and are never typed into or saved. In the Document tree a section that has an id has a
`#` badge at the right of its row. *View > Show Ids* switches the marks off and on.

## Your own genres

A genre the editor does not know is marked *unknown* on the Description page. Point at its row, or
move the keyboard focus to it, and a "+" appears: it adds the genre to your own genres, with the
code filled in, the names in English, Russian and Ukrainian (an empty English or Russian name is
written as the code) and a category. From then on the genre is known: validation accepts it, and
it stays known in later sessions and for other books. *Choose a genre* adds one the same way with
*Add a genre of your own...*; the new genre is chosen at once. Your own genres show in their own
colour, marked *[your file]*, with their file in the tooltip. The "?" beside the list explains how
to write a genre file by hand (*Installing*, user folders).

## Dates in another format

A date's value must be written year-month-day (2026-10-30). When it holds a real date in another
form - with a time (2026-10-30 23:46), with dots or slashes (30.10.2026), or with a month name in
English, Russian or Ukrainian (30 October 2026, 30 октября 2026 г.) - the *Fix* button beside the
date writes it in the required form, as one step that *Undo* takes back; the date's text stays as
it was. When the day and the month can be read both ways (03/04/2026), *Fix* shows both days and
writes the one you choose. *Fix* is unavailable for a value with no recognisable date, or with only
a year or a year and a month.

## Persons in the description

An author, translator or document author whose fields are all empty is written as FictionBook Editor
wrote it - an author with an empty first and last name -, so the book stays valid. Validate warns when
no author of the book has a name or a nickname, and the Description view's message says what to fill
in.

A person with a first name but no last name is not valid FB2: the schema needs a last name, which may
stay empty, or a nickname alone. The Description view says so beside the person, and Validate says it
too; *Fix* beside the person adds the empty last name. Any edit of the description writes the person in
the schema's form as well, which is why such an error goes away after another field is fixed.

## Regular expressions in Find and Replace

With *Regular expression* ticked - in the Body view, the Source view and the description's fields -, a
backslash before a character that is not a letter or a digit stands for that character itself, as in
FictionBook Editor: `\—`, `\«` and `\-` find the dash, the quote and the hyphen. An expression that
is not valid says why instead of "Cannot find the string". Every expression that worked before finds
the same matches.

## Undo names

*Edit > Undo* and *Redo*, the toolbar's Undo and Redo tooltips and the context menus name the step
they undo or redo: "Undo Merge Sections", "Redo Typing", "Undo Description: Book title". Typing,
deleting and dragging text are steps of their own; a command's step carries the command's name.

## A file that cannot be opened

When a FictionBook file contains broken XML (such as mismatched or unclosed tags), opening it offers
three choices: **Repair and open** (repairs the broken XML in memory so the book opens normally in
Body, Description, and Source views, marked as modified while leaving the file on disk untouched
until you save), **Open in Source view** (opens the raw XML directly in Source-only mode), or
**Cancel** (leaves the open book untouched).

When a file turns out not to be a book - not FictionBook, an archive without a book, or unreadable -,
the book open in the window stays as it was, with its unsaved changes and its Undo history, and a
message says why the file was refused.

## The AI assistant's thinking effort

*Settings > AI assistant* has a *Thinking effort* list beside the model: *Model's default*, or the
efforts the model offers, for instance *Low*, *Medium* and *High*. The editor learns them from the
service's model list (*Fetch models*) or from its own list of known models; for a model without
any the list is greyed. The chosen effort goes with every request of the assistant - not with *Test
connection* or *Fetch models* - and shows in the banner beside the model; choosing another model
returns it to *Model's default*.

For a service on Anthropic's address the editor speaks Anthropic's own interface (its Messages
API) instead of the OpenAI-compatible one, which ignores the effort: Claude models offer the levels
their list names - *Low*, *Medium*, *High*, and *Extra high* and *Max* where the model has them -
and the assistant, its tools and *Test connection* work as with any other service. Its requests ask
for Anthropic's automatic prompt caching, so the next request of a conversation reads the repeated
instructions and earlier turns from Anthropic's cache at a fraction of the price; the other services
cache repeated prompts on their own.

## Built-in Help and context-scoped AI assistance

*Help > Help Contents…* (`F1`) opens the editor's offline localized Help viewer in English, Russian,
or Ukrainian. Browse categories, filter topics by keyword, and follow related links to read both
*What it is* and *How to use it* — with zero network access and even when *Settings > AI assistant*
is set to *Disabled*.

When the AI assistant is enabled, the same compact topic chunks back its built-in `search_help` and
`read_help_topic` tools in every mode, while keeping active tool catalogues strictly scoped to your
current context (**FB2 Editing**, **FBD ZIP Package**, **Manual OCR**, or **Batch Conversion**).
Specialized groups such as **Scripts** (in FB2), **Tables** (when a book has no tables), and **OCR
Font Training** (in Manual OCR) stay deferred until needed so prompt size stays lean, and heavy,
global, destructive, or disk-affecting actions always pause for your explicit confirmation in an
inline chat proposal card before executing.

