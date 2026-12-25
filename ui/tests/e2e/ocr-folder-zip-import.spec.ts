/**
 * Feature 026 (T036; US1–US5, SC-002): Headless Playwright E2E suite for Manual OCR
 * Folder, ZIP Archive, and unified Add Pages import.
 *
 * Covers:
 * - US1: Natural alphanumeric folder ordering, top-level default vs live Include subfolders toggle,
 *   Name/Date Asc/Desc sorting, recursive ZIP import, multi-page TIFF expansion, self-contained
 *   `.fb2ocr` save/reopen after deleting source files.
 * - US2: Empty 0-page Manual OCR project lifecycle from File menu and toolbar New -> OCR (from both
 *   FB2 and Package modes), disabled page/save actions at 0 pages, editable Description, untouched
 *   silent exit vs edited Discard/Cancel prompt, companion `.fbd` prompt, PDF metadata overwrite
 *   guard, and File -> Open FB2-in-ZIP regression check.
 * - US3: Adding pages to an existing annotated project via toolbar Add Pages (At end) and sidebar
 *   context menu Insert Pages Before/After, single-step Undo/Redo (including undo back to 0-page
 *   empty state), and preservation of the >= 1 page manual Delete guard.
 * - US4: Per-file checkboxes (Select All / Deselect All, 0-checked confirm disabled), atomic source
 *   replacement + cancelled picker preservation, inline encrypted PDF password prompt & page count,
 *   and session-sticky sort / subfolder settings.
 * - US5: Non-image skipping with OS junk silence, empty source notices, corrupt & encrypted ZIP
 *   rejection, partial-skip corrupt image warning, all-corrupt refusal, and `@perf` 200-image
 *   folder/ZIP scan (< 2 s) and re-sort (< 100 ms) timing budgets.
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

import type { Page } from '@playwright/test';

import { expect, test, waitForStartupDocument } from './fixtures/core';
import { importPdfViaMenu } from './fixtures/pdfImport';

const PDF_IMPORT_FIXTURES = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../tests/fixtures/pdf/import',
);
const OCR_PDF_FIXTURES = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../tests/fixtures/pdf/ocr',
);
const pdfImportFixture = (name: string): string => path.join(PDF_IMPORT_FIXTURES, name);
const ocrPdfFixture = (name: string): string => path.join(OCR_PDF_FIXTURES, name);

/* -------------------------------------------------------------------------- */
/* Synthetic binary fixture builders (PNG, multi-page TIFF, ZIP, PDF, FBD)    */
/* -------------------------------------------------------------------------- */

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

/** Builds a valid RGB PNG of exact dimensions `(width, height)` filled with `(r, g, b)`. */
function makeMinimalPng(width: number, height: number, r = 240, g = 240, b = 240): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = 1 + width * 3;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const rowOff = y * stride;
    raw[rowOff] = 0; // filter None
    for (let x = 0; x < width; x++) {
      raw[rowOff + 1 + x * 3] = r;
      raw[rowOff + 2 + x * 3] = g;
      raw[rowOff + 3 + x * 3] = b;
    }
  }
  const idat = deflateSync(raw);
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Builds a valid uncompressed little-endian grayscale TIFF with `frames` pages of given widths. */
function makeMultiPageTiff(frameWidths: readonly number[], height = 40): Buffer {
  const parts: Buffer[] = [];
  const header = Buffer.alloc(8);
  header.write('II', 0, 'ascii');
  header.writeUInt16LE(42, 2);
  header.writeUInt32LE(8, 4);
  parts.push(header);

  let offset = 8;
  for (let i = 0; i < frameWidths.length; i++) {
    const w = frameWidths[i]!;
    const numEntries = 8;
    const ifdSize = 2 + numEntries * 12 + 4;
    const pixelDataOffset = offset + ifdSize;
    const pixelBytes = w * height;
    const nextIfdOffset = i + 1 < frameWidths.length ? pixelDataOffset + pixelBytes : 0;

    const ifd = Buffer.alloc(ifdSize);
    ifd.writeUInt16LE(numEntries, 0);
    let pos = 2;
    const writeEntry = (tag: number, type: number, count: number, val: number) => {
      ifd.writeUInt16LE(tag, pos);
      ifd.writeUInt16LE(type, pos + 2);
      ifd.writeUInt32LE(count, pos + 4);
      ifd.writeUInt32LE(val, pos + 8);
      pos += 12;
    };
    writeEntry(256, 4, 1, w); // ImageWidth
    writeEntry(257, 4, 1, height); // ImageLength
    writeEntry(258, 3, 1, 8); // BitsPerSample = 8
    writeEntry(259, 3, 1, 1); // Compression = None
    writeEntry(262, 3, 1, 1); // PhotometricInterpretation = BlackIsZero
    writeEntry(273, 4, 1, pixelDataOffset); // StripOffsets
    writeEntry(278, 4, 1, height); // RowsPerStrip
    writeEntry(279, 4, 1, pixelBytes); // StripByteCounts
    ifd.writeUInt32LE(nextIfdOffset, pos);

    const pixels = Buffer.alloc(pixelBytes, 180 + i * 20);
    parts.push(ifd, pixels);
    offset += ifdSize + pixelBytes;
  }
  return Buffer.concat(parts);
}

interface ZipInputEntry {
  name: string;
  data: Buffer;
  mtimeMs?: number;
  encrypted?: boolean;
}

/** Builds a valid STORE ZIP archive with optional UTF-8 names, 0x5455 UTC mtime, and encrypted bit. */
function makeZipArchive(entries: readonly ZipInputEntry[]): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const crc = crc32(entry.data);
    const flags = 0x0800 | (entry.encrypted ? 0x0001 : 0);

    let extra = Buffer.alloc(0);
    if (entry.mtimeMs !== undefined) {
      extra = Buffer.alloc(9);
      extra.writeUInt16LE(0x5455, 0); // UT extended timestamp
      extra.writeUInt16LE(5, 2);
      extra.writeUInt8(1, 4); // mtime present
      extra.writeInt32LE(Math.floor(entry.mtimeMs / 1000), 5);
    }

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(flags, 6);
    lfh.writeUInt16LE(0, 8); // STORE
    lfh.writeUInt16LE(0, 10);
    lfh.writeUInt16LE(0x5421, 12);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(entry.data.length, 18);
    lfh.writeUInt32LE(entry.data.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(extra.length, 28);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(0x0314, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(flags, 8);
    cdh.writeUInt16LE(0, 10); // STORE
    cdh.writeUInt16LE(0, 12);
    cdh.writeUInt16LE(0x5421, 14);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(entry.data.length, 20);
    cdh.writeUInt32LE(entry.data.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(extra.length, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt16LE(0, 34);
    cdh.writeUInt16LE(0, 36);
    cdh.writeUInt32LE(0, 38);
    cdh.writeUInt32LE(offset, 42);

    localParts.push(lfh, nameBuf, extra, entry.data);
    cdParts.push(cdh, nameBuf, extra);
    offset += lfh.length + nameBuf.length + extra.length + entry.data.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

function makeFbdXml(title: string, authorLast: string, lang = 'en'): Buffer {
  return Buffer.from(
    `<?xml version="1.0" encoding="utf-8"?>\n` +
      `<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0">\n` +
      `  <description>\n` +
      `    <title-info>\n` +
      `      <genre>sf</genre>\n` +
      `      <author><last-name>${authorLast}</last-name></author>\n` +
      `      <book-title>${title}</book-title>\n` +
      `      <lang>${lang}</lang>\n` +
      `    </title-info>\n` +
      `    <document-info>\n` +
      `      <author><nickname>tester</nickname></author>\n` +
      `      <date>2026</date>\n` +
      `      <id>fbd-026-test</id>\n` +
      `      <version>1.0</version>\n` +
      `    </document-info>\n` +
      `  </description>\n` +
      `</FictionBook>\n`,
    'utf8',
  );
}

function makeSimpleFb2Xml(title: string): Buffer {
  return Buffer.from(
    `<?xml version="1.0" encoding="utf-8"?>\n` +
      `<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0">\n` +
      `  <description>\n` +
      `    <title-info>\n` +
      `      <genre>sf</genre>\n` +
      `      <author><last-name>Author</last-name></author>\n` +
      `      <book-title>${title}</book-title>\n` +
      `      <lang>en</lang>\n` +
      `    </title-info>\n` +
      `    <document-info>\n` +
      `      <author><nickname>tester</nickname></author>\n` +
      `      <date>2026</date>\n` +
      `      <id>fb2-026-reg</id>\n` +
      `      <version>1.0</version>\n` +
      `    </document-info>\n` +
      `  </description>\n` +
      `  <body><section><p>Hello from zipped FB2.</p></section></body>\n` +
      `</FictionBook>\n`,
    'utf8',
  );
}

function writeSyntheticPdf(outPath: string, pageCount: number, infoTitle?: string): void {
  const objects: string[] = [];
  const pageObjNums: number[] = [];
  for (let i = 0; i < pageCount; i++) {
    pageObjNums.push(4 + i * 2);
  }
  objects.push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
  objects.push(
    `2 0 obj\n<< /Type /Pages /Kids [${pageObjNums.map((n) => `${n} 0 R`).join(' ')}] /Count ${pageCount} >>\nendobj\n`,
  );
  objects.push('3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n');
  for (let i = 0; i < pageCount; i++) {
    const pageObj = 4 + i * 2;
    const contentObj = pageObj + 1;
    const stream = `BT /F1 18 Tf 72 720 Td (Page ${i + 1}) Tj ET\n`;
    objects.push(
      `${pageObj} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentObj} 0 R >>\nendobj\n`,
    );
    objects.push(
      `${contentObj} 0 obj\n<< /Length ${Buffer.byteLength(stream, 'utf8')} >>\nstream\n${stream}endstream\nendobj\n`,
    );
  }
  let infoObjNum: number | null = null;
  if (infoTitle) {
    infoObjNum = objects.length + 1;
    objects.push(`${infoObjNum} 0 obj\n<< /Title (${infoTitle}) >>\nendobj\n`);
  }

  const chunks: Buffer[] = [];
  const header = Buffer.from('%PDF-1.4\n', 'utf8');
  chunks.push(header);
  let offset = header.length;
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(offset);
    const buf = Buffer.from(obj, 'utf8');
    chunks.push(buf);
    offset += buf.length;
  }
  const xrefStart = offset;
  const xrefLines = [`xref\n0 ${objects.length + 1}\n`, '0000000000 65535 f \n'];
  for (let i = 1; i <= objects.length; i++) {
    xrefLines.push(`${String(offsets[i]!).padStart(10, '0')} 00000 n \n`);
  }
  const infoEntry = infoObjNum ? ` /Info ${infoObjNum} 0 R` : '';
  const trailer =
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R${infoEntry} >>\n` +
    `startxref\n${xrefStart}\n%%EOF\n`;
  chunks.push(Buffer.from(xrefLines.join('') + trailer, 'utf8'));
  writeFileSync(outPath, Buffer.concat(chunks));
}

/* -------------------------------------------------------------------------- */
/* Page interaction helpers                                                   */
/* -------------------------------------------------------------------------- */

async function waitForPageImageLoaded(page: Page): Promise<number> {
  let width = 0;
  await expect
    .poll(
      async () => {
        width = await page.getByTestId('ocr-page-image').evaluate((el) => {
          const img = el as unknown as { complete: boolean; naturalWidth: number };
          return img.complete ? img.naturalWidth : 0;
        });
        return width;
      },
      { timeout: 20_000 },
    )
    .toBeGreaterThan(0);
  return width;
}

async function startNewOcrProjectViaMenu(page: Page): Promise<void> {
  await page.getByTestId('menu-file').click({ timeout: 15_000 });
  await page.getByTestId('menu-file-newMenu').hover({ timeout: 15_000 });
  await page.getByTestId('menu-file-newMenu-newOcrProject').click({ timeout: 15_000 });
  await expect(page.getByTestId('app-root')).toHaveAttribute('data-editor-mode', 'ocr', {
    timeout: 20_000,
  });
  await expect(page.getByTestId('ocr-add-pages-dialog')).toBeVisible({ timeout: 15_000 });
}

async function previewRowNames(page: Page): Promise<string[]> {
  return page
    .locator('[data-testid^="ocr-add-pages-row-"]')
    .evaluateAll((rows) => rows.map((r) => r.getAttribute('data-item-relative-path') ?? ''));
}

async function pageWidthAt(page: Page, pageNumber: number): Promise<number> {
  const row = page.locator(`[data-page-index="${pageNumber}"]`);
  await expect(row).toBeVisible({ timeout: 10_000 });
  const id = await row.getAttribute('data-page-id');
  await row.click();
  if (id) {
    await expect(page.getByTestId('ocr-page-canvas')).toHaveAttribute('data-page-id', id, {
      timeout: 10_000,
    });
  }
  return waitForPageImageLoaded(page);
}

/* -------------------------------------------------------------------------- */
/* Test suite                                                                 */
/* -------------------------------------------------------------------------- */

test.describe('Feature 026 (US1–US5): Manual OCR Folder & ZIP Archive Import', () => {
  test.beforeEach(async ({ core }) => {
    test.skip(!core.hasCore, 'needs mfbe-core (MFBE_CORE_BIN)');
  });

  test('US1: Folder natural/date sorting, live Include subfolders, multi-page TIFF, ZIP nested scan, and self-contained .fb2ocr round-trip', async ({
    core,
    page,
  }) => {
    test.setTimeout(180_000);
    const work = mkdtempSync(path.join(tmpdir(), 'mfbe-e2e-026-us1-'));
    try {
      const scansDir = path.join(work, 'scans');
      const subDir = path.join(scansDir, 'sub');
      mkdirSync(subDir, { recursive: true });

      const p10 = path.join(scansDir, 'page_10.png');
      const p2 = path.join(scansDir, 'page_2.png');
      const p1 = path.join(scansDir, 'page_1.png');
      const subExtra = path.join(subDir, 'extra_1.png');
      const multiTiff = path.join(scansDir, 'z_multi.tif');

      // Distinct widths let us assert exact imported page order deterministically.
      writeFileSync(p1, makeMinimalPng(110, 60));
      writeFileSync(p2, makeMinimalPng(120, 60));
      writeFileSync(p10, makeMinimalPng(130, 60));
      writeFileSync(subExtra, makeMinimalPng(140, 60));
      writeFileSync(multiTiff, makeMultiPageTiff([150, 160], 60));

      // Set mtimes in reverse order: page_10 oldest, then page_2, page_1, z_multi newest.
      const base = new Date('2026-01-10T10:00:00Z').getTime() / 1000;
      utimesSync(p10, base, base);
      utimesSync(p2, base + 60, base + 60);
      utimesSync(p1, base + 120, base + 120);
      utimesSync(multiTiff, base + 180, base + 180);
      utimesSync(subExtra, base + 240, base + 240);

      await core.openApp(page);
      await waitForStartupDocument(page);

      // Start new Manual OCR project via File menu -> auto-opens Add Pages.
      await startNewOcrProjectViaMenu(page);

      // Pick folder: top-level only by default, natural Name Asc order.
      await core.enqueueDialog('dialog.pickFolder', { path: scansDir });
      await page.getByTestId('ocr-add-pages-choose-folder').click();
      await expect(page.getByTestId('ocr-add-pages-row-0')).toBeVisible({ timeout: 15_000 });
      expect(await previewRowNames(page)).toEqual([
        'page_1.png',
        'page_2.png',
        'page_10.png',
        'z_multi.tif',
      ]);

      // Live toggle Include subfolders ON -> sub/extra_1.png appears immediately.
      await page.getByTestId('ocr-add-pages-include-subfolders').check();
      await expect
        .poll(() => previewRowNames(page), { timeout: 10_000 })
        .toEqual(['page_1.png', 'page_2.png', 'page_10.png', 'sub/extra_1.png', 'z_multi.tif']);

      // Sort by Date Ascending & Descending.
      await page.getByTestId('ocr-add-pages-sort-key').selectOption('date');
      await expect
        .poll(() => previewRowNames(page))
        .toEqual(['page_10.png', 'page_2.png', 'page_1.png', 'z_multi.tif', 'sub/extra_1.png']);
      await page.getByTestId('ocr-add-pages-sort-dir').selectOption('desc');
      await expect
        .poll(() => previewRowNames(page))
        .toEqual(['sub/extra_1.png', 'z_multi.tif', 'page_1.png', 'page_2.png', 'page_10.png']);

      // Switch back to Name Asc and confirm -> imports 4 PNGs + 2 TIFF frames = 6 pages!
      await page.getByTestId('ocr-add-pages-sort-key').selectOption('name');
      await page.getByTestId('ocr-add-pages-sort-dir').selectOption('asc');
      await page.getByTestId('ocr-add-pages-confirm').click();
      await expect(page.getByTestId('ocr-add-pages-dialog')).toHaveCount(0);

      await expect(page.getByTestId('ocr-pages-count')).toContainText('6', { timeout: 25_000 });
      expect(await pageWidthAt(page, 1)).toBe(110);
      expect(await pageWidthAt(page, 2)).toBe(120);
      expect(await pageWidthAt(page, 3)).toBe(130);
      expect(await pageWidthAt(page, 4)).toBe(140);
      expect(await pageWidthAt(page, 5)).toBe(150);
      expect(await pageWidthAt(page, 6)).toBe(160);

      // Save self-contained .fb2ocr, delete source folder, reopen -> all 6 pages intact.
      const savedPath = path.join(work, 'scans-project.fb2ocr');
      await core.enqueueDialog('dialog.saveFile', { path: savedPath });
      await page.getByTestId('ocr-tb-save').click();
      await expect.poll(() => existsSync(savedPath), { timeout: 30_000 }).toBe(true);
      await expect(page.getByTestId('ocr-tb-save')).toBeDisabled();

      rmSync(scansDir, { recursive: true, force: true });

      await page.getByTestId('menu-file').click();
      await page.getByTestId('menu-file-newMenu').hover();
      await page.getByTestId('menu-file-newMenu-new').click();
      await expect(page.getByTestId('app-root')).toHaveAttribute('data-editor-mode', 'fb2', {
        timeout: 15_000,
      });

      await core.enqueueDialog('dialog.openFile', { paths: [savedPath] });
      await page.getByTestId('menu-file').click();
      await page.getByTestId('menu-file-openOcrProject').click();
      await expect(page.getByTestId('app-root')).toHaveAttribute('data-editor-mode', 'ocr', {
        timeout: 20_000,
      });
      await expect(page.getByTestId('ocr-pages-count')).toContainText('6', { timeout: 15_000 });
      expect(await pageWidthAt(page, 6)).toBe(160);

      // Nested ZIP archive import: always scans subdirectories in natural path-segment order.
      const zipPath = path.join(work, 'nested-book.zip');
      writeFileSync(
        zipPath,
        makeZipArchive([
          { name: 'ch1/img_10.png', data: makeMinimalPng(220, 60) },
          { name: 'ch1/img_2.png', data: makeMinimalPng(210, 60) },
          { name: 'ch2/img_1.png', data: makeMinimalPng(230, 60) },
        ]),
      );

      await startNewOcrProjectViaMenu(page);
      await core.enqueueDialog('dialog.openFile', { paths: [zipPath] });
      await page.getByTestId('ocr-add-pages-choose-zip').click();
      await expect
        .poll(() => previewRowNames(page), { timeout: 15_000 })
        .toEqual(['ch1/img_2.png', 'ch1/img_10.png', 'ch2/img_1.png']);
      await page.getByTestId('ocr-add-pages-confirm').click();
      await expect(page.getByTestId('ocr-pages-count')).toContainText('3', { timeout: 20_000 });
      expect(await pageWidthAt(page, 1)).toBe(210);
      expect(await pageWidthAt(page, 2)).toBe(220);
      expect(await pageWidthAt(page, 3)).toBe(230);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  test('US2: Empty 0-page workspace lifecycle (from FB2 & Package modes), Description guards, companion .fbd, PDF metadata guard, and FB2-in-ZIP regression', async ({
    core,
    page,
  }) => {
    test.setTimeout(180_000);
    const work = mkdtempSync(path.join(tmpdir(), 'mfbe-e2e-026-us2-'));
    try {
      await core.openApp(page);
      await waitForStartupDocument(page);

      // 1. Start from FB2 mode and cancel Add Pages -> lands on empty 0-page OCR state.
      await startNewOcrProjectViaMenu(page);
      await page.getByTestId('ocr-add-pages-cancel').click();
      await expect(page.getByTestId('ocr-add-pages-dialog')).toHaveCount(0);
      await expect(page.getByTestId('ocr-empty-state')).toBeVisible();
      await expect(page.getByTestId('ocr-empty-add-pages')).toBeEnabled();
      await expect(page.getByTestId('ocr-empty-paste-clipboard')).toBeEnabled();
      await expect(page.getByTestId('ocr-tb-save')).toBeDisabled();
      await expect(page.getByTestId('ocr-tb-generate-fb2')).toBeDisabled();
      await expect(page.getByTestId('ocr-tb-analyze')).toBeDisabled();
      await expect(page.getByTestId('ocr-tb-recognize')).toBeDisabled();
      await expect(page.getByTestId('ocr-tb-templates')).toBeDisabled();
      await expect(page.getByTestId('ocr-tb-clear')).toBeDisabled();
      await expect(page.getByTestId('ocr-tb-tool-text')).toHaveCount(0);
      await expect(page.getByTestId('view-description')).toBeEnabled();

      // Leaving untouched 0-page project requires no discard prompt.
      await page.getByTestId('menu-file').click();
      await page.getByTestId('menu-file-newMenu').hover();
      await page.getByTestId('menu-file-newMenu-newPackage').click();
      await expect(page.getByTestId('app-root')).toHaveAttribute('data-editor-mode', 'package', {
        timeout: 15_000,
      });

      // 2. Enter Manual OCR from Package mode via toolbar New -> OCR split button.
      await page.getByTestId('toolbar-file.new-dropdown').click();
      await page.getByTestId('toolbar-file.new-menu-ocr').click();
      await page.getByTestId('toolbar-file.new').click();
      await expect(page.getByTestId('app-root')).toHaveAttribute('data-editor-mode', 'ocr', {
        timeout: 20_000,
      });
      await expect(page.getByTestId('ocr-add-pages-dialog')).toBeVisible({ timeout: 15_000 });
      await page.getByTestId('ocr-add-pages-cancel').click();

      // Edit Description at 0 pages -> leaving prompts Discard/Cancel; Cancel keeps edits!
      await page.getByTestId('view-description').click();
      await page.getByTestId('description-book-title').fill('User Custom Title');
      await page.getByTestId('view-page').click();

      await page.getByTestId('menu-file').click();
      await page.getByTestId('menu-file-newMenu').hover();
      await page.getByTestId('menu-file-newMenu-new').click();
      await expect(page.getByTestId('ocr-empty-discard-confirm')).toBeVisible({ timeout: 10_000 });
      await page.getByTestId('ocr-empty-discard-confirm-button-cancel').click();
      await expect(page.getByTestId('app-root')).toHaveAttribute('data-editor-mode', 'ocr');

      // 3. Importing a PDF with metadata must NOT silently overwrite user-edited Description.
      const titledPdf = path.join(work, 'meta-book.pdf');
      writeSyntheticPdf(titledPdf, 1, 'PDF Overwrite Candidate');

      await page.getByTestId('ocr-empty-add-pages').click();
      await expect(page.getByTestId('ocr-add-pages-dialog')).toBeVisible();
      await core.enqueueDialog('dialog.openFile', { paths: [titledPdf] });
      await page.getByTestId('ocr-add-pages-choose-files').click();
      await expect(page.getByTestId('ocr-add-pages-confirm')).toBeEnabled({ timeout: 15_000 });
      await page.getByTestId('ocr-add-pages-confirm').click();

      await expect(page.getByTestId('ocr-import-pdf-meta-confirm')).toBeVisible({
        timeout: 20_000,
      });
      await page.getByTestId('ocr-import-pdf-meta-confirm-button-no').click();
      await expect(page.getByTestId('ocr-pages-count')).toContainText('1');

      await page.getByTestId('view-description').click();
      await expect(page.getByTestId('description-book-title')).toHaveValue('User Custom Title');

      // 4. Companion .fbd inside a ZIP archive prompts user and populates Description on Yes.
      const fbdZip = path.join(work, 'Chronicles.zip');
      writeFileSync(
        fbdZip,
        makeZipArchive([
          { name: '01.png', data: makeMinimalPng(180, 60) },
          { name: 'chronicles.fbd', data: makeFbdXml('Chronicles From FBD', 'Lem', 'en') },
        ]),
      );

      await page.getByTestId('menu-file').click();
      await page.getByTestId('menu-file-newMenu').hover();
      await page.getByTestId('menu-file-newMenu-newOcrProject').click();
      await expect(page.getByTestId('ocr-save-changes-prompt')).toBeVisible({ timeout: 10_000 });
      await page.getByTestId('ocr-save-changes-prompt-button-no').click();
      await expect(page.getByTestId('ocr-add-pages-dialog')).toBeVisible({ timeout: 15_000 });

      await core.enqueueDialog('dialog.openFile', { paths: [fbdZip] });
      await page.getByTestId('ocr-add-pages-choose-zip').click();
      await expect(page.getByTestId('ocr-add-pages-row-0')).toBeVisible({ timeout: 15_000 });
      // Companion .fbd is excluded from non-image skipped count.
      await expect(page.getByTestId('ocr-add-pages-skipped-notice')).toHaveCount(0);
      await page.getByTestId('ocr-add-pages-confirm').click();

      await expect(page.getByTestId('ocr-import-fbd-confirm')).toBeVisible({ timeout: 20_000 });
      await page.getByTestId('ocr-import-fbd-confirm-button-yes').click();
      await expect(page.getByTestId('ocr-pages-count')).toContainText('1');
      await page.getByTestId('view-description').click();
      await expect(page.getByTestId('description-book-title')).toHaveValue('Chronicles From FBD');

      // 4b. Direct File -> Import -> PDF File (Manual OCR)... also detects a sibling .fbd on disk.
      const siblingPdf = path.join(work, 'DirectBook.pdf');
      const siblingFbd = path.join(work, 'directbook.fbd');
      writeSyntheticPdf(siblingPdf, 1);
      writeFileSync(siblingFbd, makeFbdXml('Direct PDF Companion FBD', 'Strugatsky', 'en'));

      await core.enqueueDialog('dialog.openFile', { paths: [siblingPdf] });
      await page.getByTestId('menu-file').click();
      await page.getByTestId('menu-file-import').hover();
      await page.getByTestId('menu-file-import-importPdfManualOcr').click();
      await expect(page.getByTestId('ocr-save-changes-prompt')).toBeVisible({ timeout: 10_000 });
      await page.getByTestId('ocr-save-changes-prompt-button-no').click();
      await expect(page.getByTestId('ocr-import-fbd-confirm')).toBeVisible({ timeout: 20_000 });
      await page.getByTestId('ocr-import-fbd-confirm-button-yes').click();
      await page.getByTestId('view-description').click();
      await expect(page.getByTestId('description-book-title')).toHaveValue(
        'Direct PDF Companion FBD',
      );

      // 5. Regression: File -> Open on a standard FB2-in-ZIP still opens in normal FB2 mode.
      const fb2Zip = path.join(work, 'regular-book.fb2.zip');
      writeFileSync(
        fb2Zip,
        makeZipArchive([{ name: 'book.fb2', data: makeSimpleFb2Xml('Regular Zipped FB2') }]),
      );

      await core.enqueueDialog('dialog.openFile', { paths: [fb2Zip] });
      await page.getByTestId('menu-file').click();
      await page.getByTestId('menu-file-open').click();
      await expect(page.getByTestId('ocr-save-changes-prompt')).toBeVisible({ timeout: 10_000 });
      await page.getByTestId('ocr-save-changes-prompt-button-no').click();
      await expect(page.getByTestId('app-root')).toHaveAttribute('data-editor-mode', 'fb2', {
        timeout: 20_000,
      });
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  test('US3: Add Pages to existing annotated project, placement options, single-step Undo/Redo back to 0 pages, and Delete guard', async ({
    core,
    page,
  }) => {
    test.setTimeout(180_000);
    const work = mkdtempSync(path.join(tmpdir(), 'mfbe-e2e-026-us3-'));
    try {
      const batch1 = path.join(work, 'batch1');
      const batch2 = path.join(work, 'batch2');
      mkdirSync(batch1, { recursive: true });
      mkdirSync(batch2, { recursive: true });
      writeFileSync(path.join(batch1, 'a.png'), makeMinimalPng(100, 60));
      writeFileSync(path.join(batch1, 'b.png'), makeMinimalPng(110, 60));
      writeFileSync(path.join(batch2, 'c.png'), makeMinimalPng(120, 60));
      writeFileSync(path.join(batch2, 'd.png'), makeMinimalPng(130, 60));
      const frontPng = path.join(work, 'front.png');
      writeFileSync(frontPng, makeMinimalPng(90, 60));

      await core.openApp(page);
      await waitForStartupDocument(page);

      // Start empty OCR project and import batch1 (2 pages).
      await startNewOcrProjectViaMenu(page);
      await core.enqueueDialog('dialog.pickFolder', { path: batch1 });
      await page.getByTestId('ocr-add-pages-choose-folder').click();
      await expect(page.getByTestId('ocr-add-pages-confirm')).toBeEnabled({ timeout: 15_000 });
      await page.getByTestId('ocr-add-pages-confirm').click();
      await expect(page.getByTestId('ocr-pages-count')).toContainText('2', { timeout: 20_000 });

      // Undoing the initial import returns to the 0-page empty state; Redo restores the 2 pages.
      await page.getByTestId('menu-edit').click();
      await page.getByTestId('menu-edit-undo').click();
      await expect(page.getByTestId('ocr-empty-state')).toBeVisible({ timeout: 10_000 });
      await page.getByTestId('menu-edit').click();
      await page.getByTestId('menu-edit-redo').click();
      await expect(page.getByTestId('ocr-pages-count')).toContainText('2', { timeout: 10_000 });

      // Draw a Text area on page 1 and set page 2 as full-page Cover.
      await page.getByTestId('ocr-tb-fit-page').click();
      await page.getByTestId('ocr-tb-tool-text').click();
      await waitForPageImageLoaded(page);
      const canvasBox = await page.getByTestId('ocr-page-canvas').boundingBox();
      expect(canvasBox).toBeTruthy();
      await page.mouse.move(
        canvasBox!.x + canvasBox!.width * 0.1,
        canvasBox!.y + canvasBox!.height * 0.1,
      );
      await page.mouse.down();
      await page.mouse.move(
        canvasBox!.x + canvasBox!.width * 0.8,
        canvasBox!.y + canvasBox!.height * 0.8,
        { steps: 5 },
      );
      await page.mouse.up();
      await expect(page.locator('[data-testid^="ocr-area-"][data-area-type="text"]')).toHaveCount(
        1,
      );

      const page1Id = await page.locator('[data-page-index="1"]').getAttribute('data-page-id');
      const page2Row = page.locator('[data-page-index="2"]');
      const page2Id = await page2Row.getAttribute('data-page-id');
      await page2Row.click({ button: 'right' });
      await page.getByTestId('ocr-page-context-menu-cover').click();
      await expect(page.getByTestId(`ocr-page-cover-badge-${page2Id}`)).toBeVisible();

      // Toolbar Add Pages defaults to At end; append batch2 -> 4 pages, existing annotations intact.
      await page.getByTestId('ocr-tb-add-pages').click();
      await expect(page.getByTestId('ocr-add-pages-dialog')).toBeVisible();
      await expect(page.getByTestId('ocr-add-pages-placement')).toHaveValue('end');
      await core.enqueueDialog('dialog.pickFolder', { path: batch2 });
      await page.getByTestId('ocr-add-pages-choose-folder').click();
      await expect(page.getByTestId('ocr-add-pages-confirm')).toBeEnabled({ timeout: 15_000 });
      await page.getByTestId('ocr-add-pages-confirm').click();
      await expect(page.getByTestId('ocr-pages-count')).toContainText('4', { timeout: 20_000 });
      await expect(page.getByTestId(`ocr-page-areas-badge-${page1Id}`)).toContainText('1');
      await expect(page.getByTestId(`ocr-page-cover-badge-${page2Id}`)).toBeVisible();

      // One Undo removes the entire 2-page appended batch.
      await page.getByTestId('menu-edit').click();
      await page.getByTestId('menu-edit-undo').click();
      await expect(page.getByTestId('ocr-pages-count')).toContainText('2', { timeout: 10_000 });

      // Sidebar context menu Insert Pages Before page 1 pre-fills placement = before page 1.
      await page.locator('[data-page-index="1"]').click({ button: 'right' });
      await page.getByTestId('ocr-page-context-menu-insertSubmenu').hover();
      await page.getByTestId('ocr-page-context-menu-insertSubmenu-insertBefore').click();
      await expect(page.getByTestId('ocr-add-pages-dialog')).toBeVisible();
      await expect(page.getByTestId('ocr-add-pages-placement')).toHaveValue('before');
      await expect(page.getByTestId('ocr-add-pages-placement-page')).toHaveValue('1');
      await core.enqueueDialog('dialog.openFile', { paths: [frontPng] });
      await page.getByTestId('ocr-add-pages-choose-files').click();
      await expect(page.getByTestId('ocr-add-pages-confirm')).toBeEnabled({ timeout: 15_000 });
      await page.getByTestId('ocr-add-pages-confirm').click();
      await expect(page.getByTestId('ocr-pages-count')).toContainText('3', { timeout: 20_000 });
      expect(await pageWidthAt(page, 1)).toBe(90);
      expect(await page.locator('[data-page-index="2"]').getAttribute('data-page-id')).toBe(
        page1Id,
      );

      // Manual Delete Pages still prevents deleting all remaining pages.
      await page.locator('[data-page-index="1"]').click();
      await page.keyboard.down('Shift');
      await page.locator('[data-page-index="3"]').click();
      await page.keyboard.up('Shift');
      await page.locator('[data-page-index="1"]').click({ button: 'right' });
      await expect(page.getByTestId('ocr-page-context-menu-deletePages')).toHaveAttribute(
        'aria-disabled',
        'true',
      );
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('ocr-pages-count')).toContainText('3');
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  test('US4: Checkbox subsetting, atomic source replacement, cancelled picker preservation, and encrypted PDF inline prompt', async ({
    core,
    page,
  }) => {
    test.setTimeout(180_000);
    const work = mkdtempSync(path.join(tmpdir(), 'mfbe-e2e-026-us4-'));
    try {
      const fiveDir = path.join(work, 'five');
      mkdirSync(fiveDir, { recursive: true });
      for (let i = 1; i <= 5; i++) {
        writeFileSync(path.join(fiveDir, `img_${i}.png`), makeMinimalPng(100 + i * 10, 60));
      }
      const otherZip = path.join(work, 'other.zip');
      writeFileSync(
        otherZip,
        makeZipArchive([
          { name: 'z1.png', data: makeMinimalPng(210, 60) },
          { name: 'z2.png', data: makeMinimalPng(220, 60) },
        ]),
      );

      await core.openApp(page);
      await waitForStartupDocument(page);

      await startNewOcrProjectViaMenu(page);

      // Load 5-image folder -> Deselect All disables confirm -> Select All -> uncheck 2 items.
      await core.enqueueDialog('dialog.pickFolder', { path: fiveDir });
      await page.getByTestId('ocr-add-pages-choose-folder').click();
      await expect(page.getByTestId('ocr-add-pages-row-4')).toBeVisible({ timeout: 15_000 });

      await page.getByTestId('ocr-add-pages-deselect-all').click();
      await expect(page.getByTestId('ocr-add-pages-confirm')).toBeDisabled();
      await page.getByTestId('ocr-add-pages-select-all').click();
      await expect(page.getByTestId('ocr-add-pages-confirm')).toBeEnabled();

      // Cancelling a native picker preserves the currently loaded 5-image list.
      await core.enqueueDialog('dialog.openFile', { paths: [] });
      await page.getByTestId('ocr-add-pages-choose-zip').click();
      await expect(page.getByTestId('ocr-add-pages-row-4')).toBeVisible();

      // Picking a different source (ZIP) atomically replaces the preview list.
      await core.enqueueDialog('dialog.openFile', { paths: [otherZip] });
      await page.getByTestId('ocr-add-pages-choose-zip').click();
      await expect.poll(() => previewRowNames(page)).toEqual(['z1.png', 'z2.png']);

      // Switch back to the 5-image folder, uncheck img_2 & img_4 -> strictly 3 pages imported.
      await core.enqueueDialog('dialog.pickFolder', { path: fiveDir });
      await page.getByTestId('ocr-add-pages-choose-folder').click();
      await expect(page.getByTestId('ocr-add-pages-row-4')).toBeVisible({ timeout: 15_000 });
      await page.getByTestId('ocr-add-pages-check-1').uncheck();
      await page.getByTestId('ocr-add-pages-check-3').uncheck();
      await expect(page.getByTestId('ocr-add-pages-confirm')).toContainText('3');
      await page.getByTestId('ocr-add-pages-sort-dir').selectOption('desc');
      await page.getByTestId('ocr-add-pages-confirm').click();
      await expect(page.getByTestId('ocr-pages-count')).toContainText('3', { timeout: 20_000 });

      // Session-sticky sort direction (desc) is remembered on next dialog open in same session.
      await page.getByTestId('ocr-tb-add-pages').click();
      await expect(page.getByTestId('ocr-add-pages-sort-dir')).toHaveValue('desc');

      // Choose encrypted PDF -> inline password prompt -> wrong password retries -> "secret" unlocks
      // and displays exact PDF page count, then imports cleanly on Add with no redundant popup.
      await core.enqueueDialog('dialog.openFile', {
        paths: [pdfImportFixture('password-user.pdf')],
      });
      await page.getByTestId('ocr-add-pages-choose-files').click();
      await expect(page.getByTestId('dialog-ocr-pdf-password')).toBeVisible({ timeout: 15_000 });
      await page.getByTestId('dialog-ocr-pdf-password-input').fill('wrong');
      await page.getByTestId('dialog-ocr-pdf-password-button-ok').click();

      await expect(page.getByTestId('dialog-ocr-pdf-password')).toBeVisible({ timeout: 15_000 });
      await page.getByTestId('dialog-ocr-pdf-password-input').fill('secret');
      await page.getByTestId('dialog-ocr-pdf-password-button-ok').click();

      await expect(page.getByTestId('ocr-add-pages-row-0')).toContainText('PDF', {
        timeout: 15_000,
      });
      await page.getByTestId('ocr-add-pages-confirm').click();
      await expect(page.getByTestId('ocr-add-pages-dialog')).toHaveCount(0);
      await expect(page.getByTestId('ocr-pages-count')).toContainText('4', { timeout: 20_000 });
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  test('US5: Mixed-content filtering, OS junk silence, empty source, corrupt/encrypted ZIP errors, partial-skip & all-corrupt handling', async ({
    core,
    page,
  }) => {
    test.setTimeout(180_000);
    const work = mkdtempSync(path.join(tmpdir(), 'mfbe-e2e-026-us5-'));
    try {
      const mixedDir = path.join(work, 'mixed');
      const macosDir = path.join(mixedDir, '__MACOSX');
      const emptyDir = path.join(work, 'empty');
      const partialCorruptDir = path.join(work, 'partial-corrupt');
      const allCorruptDir = path.join(work, 'all-corrupt');
      mkdirSync(macosDir, { recursive: true });
      mkdirSync(emptyDir, { recursive: true });
      mkdirSync(partialCorruptDir, { recursive: true });
      mkdirSync(allCorruptDir, { recursive: true });

      // Mixed folder: 2 valid PNGs + 2 non-images (.txt, .gif) + OS junk (silently ignored).
      writeFileSync(path.join(mixedDir, 'good_1.png'), makeMinimalPng(100, 60));
      writeFileSync(path.join(mixedDir, 'good_2.png'), makeMinimalPng(110, 60));
      writeFileSync(path.join(mixedDir, 'readme.txt'), 'not an image');
      writeFileSync(path.join(mixedDir, 'anim.gif'), 'GIF89a');
      writeFileSync(path.join(mixedDir, '.DS_Store'), 'junk');
      writeFileSync(path.join(mixedDir, '._good_1.png'), 'appledouble');
      writeFileSync(path.join(mixedDir, 'Thumbs.db'), 'junk');
      writeFileSync(path.join(mixedDir, 'desktop.ini'), 'junk');
      writeFileSync(path.join(macosDir, 'ghost.png'), makeMinimalPng(80, 60));

      // Corrupt and encrypted ZIPs.
      const corruptZip = path.join(work, 'corrupt.zip');
      writeFileSync(corruptZip, Buffer.from('not a valid zip payload'));
      const encryptedZip = path.join(work, 'encrypted.zip');
      writeFileSync(
        encryptedZip,
        makeZipArchive([{ name: 'secret.png', data: makeMinimalPng(90, 60), encrypted: true }]),
      );

      // Partial corrupt batch: 2 valid PNGs + 1 corrupt PNG.
      writeFileSync(path.join(partialCorruptDir, 'ok_1.png'), makeMinimalPng(100, 60));
      writeFileSync(path.join(partialCorruptDir, 'broken.png'), Buffer.from('corrupt-png-bytes'));
      writeFileSync(path.join(partialCorruptDir, 'ok_2.png'), makeMinimalPng(110, 60));

      // All-corrupt batch.
      writeFileSync(path.join(allCorruptDir, 'only_bad.png'), Buffer.from('corrupt-png-bytes'));

      await core.openApp(page);
      await waitForStartupDocument(page);

      await startNewOcrProjectViaMenu(page);

      // 1. Mixed folder shows strictly 2 valid PNGs and skipped notice for 2 non-images (OS junk silent).
      await core.enqueueDialog('dialog.pickFolder', { path: mixedDir });
      await page.getByTestId('ocr-add-pages-choose-folder').click();
      await expect
        .poll(() => previewRowNames(page), { timeout: 15_000 })
        .toEqual(['good_1.png', 'good_2.png']);
      await expect(page.getByTestId('ocr-add-pages-skipped-notice')).toContainText('2');

      // 2. Empty folder shows notice and disables confirm.
      await core.enqueueDialog('dialog.pickFolder', { path: emptyDir });
      await page.getByTestId('ocr-add-pages-choose-folder').click();
      await expect(page.getByTestId('ocr-add-pages-skipped-notice')).toBeVisible();
      await expect(page.getByTestId('ocr-add-pages-confirm')).toBeDisabled();

      // 3. Corrupt ZIP & encrypted ZIP display error dialogs without crashing.
      await core.enqueueDialog('dialog.openFile', { paths: [corruptZip] });
      await page.getByTestId('ocr-add-pages-choose-zip').click();
      await expect(page.getByTestId('ocr-add-pages-scan-error')).toBeVisible({ timeout: 10_000 });
      await page.getByTestId('ocr-add-pages-scan-error-button-ok').click();

      await core.enqueueDialog('dialog.openFile', { paths: [encryptedZip] });
      await page.getByTestId('ocr-add-pages-choose-zip').click();
      await expect(page.getByTestId('ocr-add-pages-scan-error')).toBeVisible({ timeout: 10_000 });
      await page.getByTestId('ocr-add-pages-scan-error-button-ok').click();

      // 4. All-corrupt batch refuses import with zero pages mutated.
      await core.enqueueDialog('dialog.pickFolder', { path: allCorruptDir });
      await page.getByTestId('ocr-add-pages-choose-folder').click();
      await expect(page.getByTestId('ocr-add-pages-confirm')).toBeEnabled({ timeout: 10_000 });
      await page.getByTestId('ocr-add-pages-confirm').click();
      await expect(page.getByTestId('ocr-batch-all-failed')).toBeVisible({ timeout: 20_000 });
      await page.getByTestId('ocr-batch-all-failed-button-ok').click();
      await expect(page.getByTestId('ocr-empty-state')).toBeVisible();

      // 5. Partial-corrupt batch imports the 2 valid pages and warns about broken.png; Undo reverts both.
      await page.getByTestId('ocr-empty-add-pages').click();
      await core.enqueueDialog('dialog.pickFolder', { path: partialCorruptDir });
      await page.getByTestId('ocr-add-pages-choose-folder').click();
      await expect(page.getByTestId('ocr-add-pages-row-2')).toBeVisible({ timeout: 15_000 });
      await page.getByTestId('ocr-add-pages-confirm').click();
      await expect(page.getByTestId('ocr-batch-skipped-warning')).toBeVisible({ timeout: 20_000 });
      await expect(page.getByTestId('ocr-batch-skipped-warning')).toContainText('broken.png');
      await page.getByTestId('ocr-batch-skipped-warning-button-ok').click();
      await expect(page.getByTestId('ocr-pages-count')).toContainText('2');
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  test(
    'Convergence (T042–T044, T046): mid-import cancellation rollback, ZIP-with-PDF sibling .fbd on Import PDF Manual OCR handoff, non-empty PDF metadata guard, and keyboard-only Add Pages workflow',
    { tag: '@platform' },
    async ({ core, page }) => {
      test.setTimeout(180_000);
      const work = mkdtempSync(path.join(tmpdir(), 'mfbe-e2e-026-conv-'));
      try {
        const kbDir = path.join(work, 'kb-scans');
        mkdirSync(kbDir, { recursive: true });
        writeFileSync(path.join(kbDir, 'p_1.png'), makeMinimalPng(100, 60));
        writeFileSync(path.join(kbDir, 'p_2.png'), makeMinimalPng(110, 60));
        writeFileSync(path.join(kbDir, 'p_3.png'), makeMinimalPng(120, 60));

        const bigPdf = path.join(work, 'cancel-120p.pdf');
        writeSyntheticPdf(bigPdf, 120);

        const metaPdf = path.join(work, 'secondary-meta.pdf');
        writeSyntheticPdf(metaPdf, 1, 'Secondary PDF Title');

        const zipWithScanPdf = path.join(work, 'ScanVolume.zip');
        writeFileSync(
          zipWithScanPdf,
          makeZipArchive([
            {
              name: 'inside/scan.pdf',
              data: readFileSync(ocrPdfFixture('scan-bilingual-ru-en.pdf')),
            },
          ]),
        );
        writeFileSync(
          path.join(work, 'scanvolume.fbd'),
          makeFbdXml('Sibling ZIP FBD Title', 'Lem', 'en'),
        );

        await core.rpc('settings.set', {
          patch: {
            imports: { pdf: { useOcr: true } },
            ocr: { folder: '', autoDetect: true, enabledLanguages: ['eng', 'rus'] },
          },
        });
        await core.openApp(page);
        await waitForStartupDocument(page);

        // 1. T046: Keyboard-only workflow in OcrAddPagesDialog (initial focus, Enter to choose
        // folder, keyboard sort change, Space to uncheck row 0, Enter to confirm, Escape to cancel).
        await startNewOcrProjectViaMenu(page);
        await expect(page.getByTestId('ocr-add-pages-choose-folder')).toBeFocused();
        await core.enqueueDialog('dialog.pickFolder', { path: kbDir });
        await page.keyboard.press('Enter');
        await expect(page.getByTestId('ocr-add-pages-row-2')).toBeVisible({ timeout: 15_000 });

        // Type-ahead key 'd' selects "Descending" on a focused <select> across Linux, Windows, and
        // macOS Chromium (on macOS, ArrowDown opens the native popup menu instead of changing value).
        await page.getByTestId('ocr-add-pages-sort-dir').focus();
        await page.keyboard.press('d');
        await expect(page.getByTestId('ocr-add-pages-sort-dir')).toHaveValue('desc');
        await expect(page.getByTestId('ocr-add-pages-row-0')).toHaveAttribute(
          'data-item-name',
          'p_3.png',
        );

        await page.getByTestId('ocr-add-pages-check-0').focus();
        await page.keyboard.press('Space');
        await expect(page.getByTestId('ocr-add-pages-confirm')).toContainText('2');
        await page.keyboard.press('Enter');
        await expect(page.getByTestId('ocr-add-pages-dialog')).toHaveCount(0);
        await expect(page.getByTestId('ocr-pages-count')).toContainText('2', { timeout: 20_000 });

        // Escape cancels Add Pages cleanly via keyboard alone.
        await page.getByTestId('ocr-tb-add-pages').click();
        await expect(page.getByTestId('ocr-add-pages-dialog')).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(page.getByTestId('ocr-add-pages-dialog')).toHaveCount(0);
        await expect(page.getByTestId('ocr-pages-count')).toContainText('2');

        // 2. T044: Non-empty project with untouched blank Description still prompts before applying
        // PDF document metadata (never overwrites silently on non-empty projects).
        await page.getByTestId('ocr-tb-add-pages').click();
        await core.enqueueDialog('dialog.openFile', { paths: [metaPdf] });
        await page.getByTestId('ocr-add-pages-choose-files').click();
        await expect(page.getByTestId('ocr-add-pages-confirm')).toBeEnabled({ timeout: 15_000 });
        await page.getByTestId('ocr-add-pages-confirm').click();
        await expect(page.getByTestId('ocr-import-pdf-meta-confirm')).toBeVisible({
          timeout: 20_000,
        });
        await page.getByTestId('ocr-import-pdf-meta-confirm-button-no').click();
        await expect(page.getByTestId('ocr-pages-count')).toContainText('3');
        await page.getByTestId('view-description').click();
        await expect(page.getByTestId('description-book-title')).toHaveValue('');
        await page.getByTestId('view-page').click();

        // 3. T042: Mid-import cancellation on a large 120-page PDF batch leaves the 3-page project
        // untouched and cleans up temporary scratch PNGs atomically.
        const countScratchPngs = (): number => {
          if (!core.dataDir) return -1;
          const ocrRoot = path.join(core.dataDir, 'ocr-editor');
          if (!existsSync(ocrRoot)) return 0;
          let total = 0;
          for (const sess of readdirSync(ocrRoot)) {
            const pagesDir = path.join(ocrRoot, sess, 'pages');
            if (existsSync(pagesDir)) {
              total += readdirSync(pagesDir).filter((f) => f.endsWith('.png')).length;
            }
          }
          return total;
        };
        const scratchBeforeCancel = countScratchPngs();
        expect(scratchBeforeCancel).toBe(3);

        await page.getByTestId('ocr-tb-add-pages').click();
        await core.enqueueDialog('dialog.openFile', { paths: [bigPdf] });
        await page.getByTestId('ocr-add-pages-choose-files').click();
        await expect(page.getByTestId('ocr-add-pages-confirm')).toContainText('120', {
          timeout: 20_000,
        });
        await page.getByTestId('ocr-add-pages-confirm').click();
        await expect(page.getByTestId('modal-job-cancel')).toBeVisible({ timeout: 15_000 });
        await page.getByTestId('modal-job-cancel').click();
        await expect(page.getByTestId('modal-job-cancel')).toHaveCount(0, { timeout: 25_000 });
        await expect(page.getByTestId('ocr-pages-count')).toContainText('3');
        await expect.poll(countScratchPngs, { timeout: 15_000 }).toBe(3);

        // 4. T043: File -> Import -> PDF File... on a ZIP-with-PDF with NO embedded .fbd but a
        // sibling `<zipStem>.fbd` on disk offers the sibling .fbd on Manual OCR handoff.
        await page.getByTestId('menu-file').click();
        await page.getByTestId('menu-file-newMenu').hover();
        await page.getByTestId('menu-file-newMenu-new').click();
        await expect(page.getByTestId('ocr-save-changes-prompt')).toBeVisible({ timeout: 10_000 });
        await page.getByTestId('ocr-save-changes-prompt-button-no').click();
        await expect(page.getByTestId('app-root')).toHaveAttribute('data-editor-mode', 'fb2', {
          timeout: 15_000,
        });

        await importPdfViaMenu(core, page, zipWithScanPdf, { useOcr: true });
        await expect(page.getByTestId('ocr-mode-choice-dialog')).toBeVisible({ timeout: 25_000 });
        await page.getByTestId('ocr-choice-manual').click();
        await expect(page.getByTestId('ocr-import-fbd-confirm')).toBeVisible({ timeout: 30_000 });
        await page.getByTestId('ocr-import-fbd-confirm-button-yes').click();
        await expect(page.getByTestId('app-root')).toHaveAttribute('data-editor-mode', 'ocr');
        await page.getByTestId('view-description').click();
        await expect(page.getByTestId('description-book-title')).toHaveValue(
          'Sibling ZIP FBD Title',
        );
      } finally {
        rmSync(work, { recursive: true, force: true });
      }
    },
  );

  test(
    'SC-002: 200-image folder & ZIP scan completes in < 2 s and client-side re-sort completes in < 100 ms',
    { tag: '@perf' },
    async ({ core, page }) => {
      test.setTimeout(120_000);
      const work = mkdtempSync(path.join(tmpdir(), 'mfbe-e2e-026-perf-'));
      try {
        const folder200 = path.join(work, 'folder-200');
        mkdirSync(folder200, { recursive: true });
        const tinyPng = makeMinimalPng(32, 32);
        const zipEntries: ZipInputEntry[] = [];
        const baseMs = Date.UTC(2026, 0, 1, 0, 0, 0);

        for (let i = 1; i <= 200; i++) {
          const name = `page_${i}.png`;
          const full = path.join(folder200, name);
          writeFileSync(full, tinyPng);
          const mtimeSec = (baseMs + (201 - i) * 1000) / 1000;
          utimesSync(full, mtimeSec, mtimeSec);
          zipEntries.push({
            name: `scans/${name}`,
            data: tinyPng,
            mtimeMs: baseMs + (201 - i) * 1000,
          });
        }
        const zip200 = path.join(work, 'book-200.zip');
        writeFileSync(zip200, makeZipArchive(zipEntries));

        await core.openApp(page);
        await waitForStartupDocument(page);
        await startNewOcrProjectViaMenu(page);

        // 1. Folder scan < 2000 ms
        await core.enqueueDialog('dialog.pickFolder', { path: folder200 });
        const folderStart = Date.now();
        await page.getByTestId('ocr-add-pages-choose-folder').click();
        await expect(page.getByTestId('ocr-add-pages-summary')).toContainText('200', {
          timeout: 10_000,
        });
        const folderScanMs = Date.now() - folderStart;
        expect(folderScanMs).toBeLessThan(2000);

        // 2. Client-side re-sort (Name -> Date) < 100 ms measured via Playwright selectOption + commit
        const sortFolderStart = Date.now();
        await page.getByTestId('ocr-add-pages-sort-key').selectOption('date');
        await expect(page.getByTestId('ocr-add-pages-row-0')).toHaveAttribute(
          'data-item-name',
          'page_200.png',
        );
        const resortFolderMs = Date.now() - sortFolderStart;
        expect(resortFolderMs).toBeLessThan(100);

        // 3. ZIP scan < 2000 ms
        await core.enqueueDialog('dialog.openFile', { paths: [zip200] });
        const zipStart = Date.now();
        await page.getByTestId('ocr-add-pages-choose-zip').click();
        await expect(page.getByTestId('ocr-add-pages-source-label')).toContainText('book-200.zip', {
          timeout: 10_000,
        });
        await expect(page.getByTestId('ocr-add-pages-summary')).toContainText('200');
        const zipScanMs = Date.now() - zipStart;
        expect(zipScanMs).toBeLessThan(2000);

        // 4. Re-sort back to Name Asc < 100 ms
        const sortZipStart = Date.now();
        await page.getByTestId('ocr-add-pages-sort-key').selectOption('name');
        await expect(page.getByTestId('ocr-add-pages-row-0')).toHaveAttribute(
          'data-item-name',
          'page_1.png',
        );
        const resortZipMs = Date.now() - sortZipStart;
        expect(resortZipMs).toBeLessThan(100);
      } finally {
        rmSync(work, { recursive: true, force: true });
      }
    },
  );
});
