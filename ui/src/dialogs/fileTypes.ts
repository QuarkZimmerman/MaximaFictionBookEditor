/**
 * File types of the native file dialogs (spec FR-010): the original editor's lists, in its
 * order, plus the kinds this editor adds (`.fbd` documents, WebP images). The dialogs show a
 * name as written (rpc-api.md §3.9), so each carries its patterns: "FictionBook files (*.fb2)".
 * Extensions travel without the dot; `*` lists every file.
 */

import type { TFunction } from 'i18next';

import type { FileFilter } from '@/rpc/types';

/** A file type: the name in the interface language followed by the patterns of `extensions`. */
export function fileType(name: string, extensions: readonly string[]): FileFilter {
  const patterns = extensions.map((extension) => (extension === '*' ? '*.*' : `*.${extension}`));
  return { name: `${name} (${patterns.join(';')})`, extensions: [...extensions] };
}

/**
 * The ZIP archive type a save dialog offers beside its own when it has a "ZIP archive" box: the name and the
 * type follow the box, and choosing this type ticks it (the requester after his smoke test of 0.0.12-rc.4).
 */
export function zipArchiveType(t: TFunction): FileFilter {
  return fileType(t('fileDialogs.types.zipArchives'), ['zip']);
}

/** Open and Save As: FictionBook files, FictionBook descriptors, All files. */
export function documentFileTypes(t: TFunction): FileFilter[] {
  return [
    fileType(t('fileDialogs.types.fictionBook'), ['fb2']),
    fileType(t('fileDialogs.types.fictionBookDescriptors'), ['fbd']),
    fileType(t('fileDialogs.types.all'), ['*']),
  ];
}

/** Import Description: book and descriptor files only (`.fb2`, `.fbd`, `.zip`) — never `.fb2ocr`. */
export function bookOpenFileTypes(t: TFunction): FileFilter[] {
  return [
    fileType(t('fileDialogs.types.books'), ['fb2', 'fbd', 'zip']),
    fileType(t('fileDialogs.types.fictionBook'), ['fb2']),
    fileType(t('fileDialogs.types.fictionBookDescriptors'), ['fbd']),
    fileType(t('fileDialogs.types.zipArchives'), ['zip']),
    fileType(t('fileDialogs.types.all'), ['*']),
  ];
}

/**
 * File > Open: every kind of book and OCR project together first and selected (the requester at the
 * smoke test of 0.0.7-rc.6), then each kind - ZIP archives (feature 009) and Manual OCR projects
 * (feature 025, FR-025) included - and all files.
 */
export function openFileTypes(t: TFunction): FileFilter[] {
  return [
    fileType(t('fileDialogs.types.books'), ['fb2', 'fbd', 'zip', 'fb2ocr']),
    fileType(t('fileDialogs.types.fictionBook'), ['fb2']),
    fileType(t('fileDialogs.types.fictionBookDescriptors'), ['fbd']),
    fileType(t('fileDialogs.types.zipArchives'), ['zip']),
    { name: t('ocrEditor.filters.ocrProject'), extensions: ['fb2ocr'] },
    fileType(t('fileDialogs.types.all'), ['*']),
  ];
}

/** Feature 025 (T047): File > Open OCR Project... and OCR Save As dialog filters (`.fb2ocr`). */
export function ocrProjectFileTypes(t: TFunction, includeAll = true): FileFilter[] {
  const primary: FileFilter = { name: t('ocrEditor.filters.ocrProject'), extensions: ['fb2ocr'] };
  return includeAll ? [primary, fileType(t('fileDialogs.types.all'), ['*'])] : [primary];
}

/** Feature 010 (US8): File > Import > Markdown File.... */
export function markdownFileTypes(t: TFunction): FileFilter[] {
  return [
    fileType(t('markdown.filter'), ['md', 'markdown']),
    fileType(t('fileDialogs.types.all'), ['*']),
  ];
}

/** Adding a block, inline or section image and choosing a cover image file. */
export function imageFileTypes(t: TFunction): FileFilter[] {
  return [
    fileType(t('fileDialogs.types.supportedImages'), ['jpg', 'jpeg', 'png']),
    fileType(t('fileDialogs.types.jpeg'), ['jpg']),
    fileType(t('fileDialogs.types.png'), ['png']),
    fileType(t('fileDialogs.types.bitmap'), ['bmp']),
    fileType(t('fileDialogs.types.gif'), ['gif']),
    fileType(t('fileDialogs.types.tiff'), ['tif']),
    fileType(t('fileDialogs.types.webp'), ['webp']),
  ];
}

/** Add Binary Object: All files first, then the image types. */
export function binaryFileTypes(t: TFunction): FileFilter[] {
  return [fileType(t('fileDialogs.types.all'), ['*']), ...imageFileTypes(t)];
}

/** Add Binary Object selects "Supported images", the second type (as the original). */
export const BINARY_SELECTED_TYPE = 1;

/** Save image as: JPEG files, PNG files, All files. */
export function savedImageFileTypes(t: TFunction): FileFilter[] {
  return [
    fileType(t('fileDialogs.types.jpegFiles'), ['jpg']),
    fileType(t('fileDialogs.types.pngFiles'), ['png']),
    fileType(t('fileDialogs.types.all'), ['*']),
  ];
}

/** The custom dictionary in Settings: Dictionaries, All files. */
export function dictionaryFileTypes(t: TFunction): FileFilter[] {
  return [
    fileType(t('fileDialogs.types.dictionaries'), ['dic']),
    fileType(t('fileDialogs.types.all'), ['*']),
  ];
}

/** Feature 018: File > Export > Export as MOBI... Save dialog filters (MOBI, KF8, ZIP). */
export function mobiExportFileTypes(t: TFunction): FileFilter[] {
  return [
    { name: t('mobi.filterMobi'), extensions: ['mobi'] },
    { name: t('mobi.filterAzw3'), extensions: ['azw3'] },
    { name: t('mobi.filterZip'), extensions: ['zip'] },
  ];
}

/** Feature 018: File > Import > MOBI File... Open dialog filters. */
export function mobiImportFileTypes(t: TFunction): FileFilter[] {
  return [
    { name: t('mobi.filterImportAll'), extensions: ['mobi', 'azw3', 'azw', 'prc', 'zip'] },
    { name: t('mobi.filterImportBooks'), extensions: ['mobi', 'azw3', 'azw', 'prc'] },
    { name: t('mobi.filterZip'), extensions: ['zip'] },
    fileType(t('mobi.filterAnyFile'), ['*']),
  ];
}

/** Feature 024: File > Export > Export as Document... Save dialog filters (DOCX, ODT). */
export function docxExportFileTypes(t: TFunction): FileFilter[] {
  return [
    { name: t('docx.filterDocx'), extensions: ['docx'] },
    { name: t('docx.filterOdt'), extensions: ['odt'] },
  ];
}

/** Feature 024: File > Import > Document File... Open dialog filters (DOCX, DOC, ODT, RTF, ZIP). */
export function docxImportFileTypes(t: TFunction): FileFilter[] {
  return [
    { name: t('docx.filterImportAll'), extensions: ['docx', 'doc', 'odt', 'rtf', 'zip'] },
    { name: t('docx.filterSupportedDocuments'), extensions: ['docx', 'doc', 'odt', 'rtf'] },
    { name: t('docx.filterDocx'), extensions: ['docx'] },
    { name: t('docx.filterDoc'), extensions: ['doc'] },
    { name: t('docx.filterOdt'), extensions: ['odt'] },
    { name: t('docx.filterRtf'), extensions: ['rtf'] },
    { name: t('docx.filterZip'), extensions: ['zip'] },
    fileType(t('docx.filterAnyFile'), ['*']),
  ];
}
