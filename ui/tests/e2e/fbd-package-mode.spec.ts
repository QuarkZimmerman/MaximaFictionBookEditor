/**
 * Feature 022: FBD ZIP Package Mode end-to-end journeys (Playwright against real mfbe-core).
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync, inflateRawSync } from 'node:zlib';

import { ensureAssistantOn, expect, test, waitForStartupDocument } from './fixtures/core';

/** Minimal ZIP writer for building test fixtures (body-less FBD, subfolders, non-FBD ZIPs). */
function writeTestZip(zipPath: string, items: Array<[string, Buffer | string]>): void {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  const crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[i] = c >>> 0;
  }
  const crc32 = (buf: Buffer): number => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };

  for (const [name, content] of items) {
    const raw = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const nameBuf = Buffer.from(name, 'utf8');
    const comp = deflateRawSync(raw);
    const crc = crc32(raw);

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0x0800, 6);
    lfh.writeUInt16LE(8, 8);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(comp.length, 18);
    lfh.writeUInt32LE(raw.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);

    localParts.push(lfh, nameBuf, comp);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(8, 10);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(comp.length, 20);
    cd.writeUInt32LE(raw.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(offset, 42);

    cdParts.push(cd, nameBuf);
    offset += lfh.length + nameBuf.length + comp.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(items.length, 8);
  eocd.writeUInt16LE(items.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  writeFileSync(zipPath, Buffer.concat([...localParts, cdBuf, eocd]));
}

/** Minimal ZIP reader for verifying saved package entries and byte payloads in E2E tests. */
function readZipEntries(zipPath: string): Map<string, Buffer> {
  const buf = readFileSync(zipPath);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) throw new Error(`Invalid ZIP (no EOCD): ${zipPath}`);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const entries = new Map<string, Buffer>();
  let pos = cdOffset;
  const end = cdOffset + cdSize;
  while (pos < end) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) {
      throw new Error(`Invalid Central Directory header at ${pos}`);
    }
    const method = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const lhOffset = buf.readUInt32LE(pos + 42);
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    const lfhNameLen = buf.readUInt16LE(lhOffset + 26);
    const lfhExtraLen = buf.readUInt16LE(lhOffset + 28);
    const dataStart = lhOffset + 30 + lfhNameLen + lfhExtraLen;
    const raw = buf.subarray(dataStart, dataStart + compSize);
    const data = method === 0 ? Buffer.from(raw) : inflateRawSync(raw);
    entries.set(name, data);
    pos += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

// Minimal valid 1x1 PNG (67 bytes) and 1x1 JPEG (107 bytes) fixtures for cover testing.
const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de' +
    '0000000c49444154789c63f8cfc000000301010018dd8db00000000049454e44ae426082',
  'hex',
);

const TINY_JPEG = Buffer.from(
  'ffd8ffe000104a46494600010101004800480000ffdb0043000302020202020302' +
    '02020303030304060404040404080606050609080a0a090809090a0c0f0c0a0b' +
    '0e0b09090d110d0e0f101011100a0c12131210130f101010ffc0000b08000100' +
    '0101011100ffc40014000100000000000000000000000000000009ffc4001410' +
    '0100000000000000000000000000000000ffda0008010100003f00d2cf20ffd9',
  'hex',
);

test.describe('Feature 022: FBD ZIP Package Mode', () => {
  test('US1: create multi-file package, Hybrid single cover, read-only Source, first Save -> Save As, second Save overwrite', async ({
    page,
    core,
  }) => {
    test.skip(!core.hasCore, 'Requires mfbe-core binary');
    const workDir = mkdtempSync(path.join(tmpdir(), 'mfbe-e2e-pkg-us1-'));
    try {
      const pdfBytes = Buffer.from('%PDF-1.7\nSample PDF payload bytes for US1.\n', 'utf8');
      const txtBytes = Buffer.from('Sample TXT book payload for US1.\n', 'utf8');
      const pdfPath = path.join(workDir, 'Book One.PDF');
      const txtPath = path.join(workDir, 'Book Two.txt');
      const fb2Path = path.join(workDir, 'disallowed.fb2');
      const dupPath = path.join(workDir, 'book one.rtf');
      const tempPath = path.join(workDir, 'Untouched.txt');
      const pngCoverPath = path.join(workDir, 'cover-source.png');
      const jpgCoverPath = path.join(workDir, 'cover-source.jpg');
      const outZipPath = path.join(workDir, 'my-books.zip');

      writeFileSync(pdfPath, pdfBytes);
      writeFileSync(txtPath, txtBytes);
      writeFileSync(fb2Path, '<FictionBook/>');
      writeFileSync(dupPath, '{\\rtf1 dup}');
      writeFileSync(tempPath, 'Temporary untouched file');
      writeFileSync(pngCoverPath, TINY_PNG);
      writeFileSync(jpgCoverPath, TINY_JPEG);

      await core.openApp(page);
      await waitForStartupDocument(page);

      // Toolbar New split button starts in FB2 mode; picking from dropdown ONLY updates the button's
      // icon/action without switching modes — clicking the primary New button runs the action.
      await expect(page.getByTestId('toolbar-file.new')).toHaveAttribute(
        'data-active-action',
        'fb2',
      );
      await page.getByTestId('toolbar-file.new-dropdown').click();
      await expect(page.getByTestId('toolbar-file.new-menu')).toBeVisible();
      await page.getByTestId('toolbar-file.new-menu-package').click();

      await expect(page.getByTestId('app-root')).toHaveAttribute('data-editor-mode', 'fb2');
      await expect(page.getByTestId('toolbar-file.new')).toHaveAttribute(
        'data-active-action',
        'package',
      );
      await page.getByTestId('toolbar-file.new').click();

      await expect(page.getByTestId('app-root')).toHaveAttribute('data-editor-mode', 'package');
      await expect(page.getByTestId('package-files-sidebar')).toBeVisible();
      await expect(page.getByTestId('package-empty-workspace')).toBeVisible();

      // Saving an empty package shows a clear warning and writes nothing.
      await page.getByTestId('toolbar-file.save').click();
      await expect(page.getByTestId('package-save-empty')).toBeVisible();
      await page.getByTestId('package-save-empty').getByRole('button').first().click();

      // Add 2 valid files + 2 rejected files (FB2 + duplicate stem).
      await core.enqueueDialog('dialog.openFile', {
        paths: [pdfPath, txtPath, fb2Path, dupPath],
      });
      await page.getByTestId('package-files-add').click();

      // Rejection summary dialog appears for disallowed.fb2 and duplicate stem book one.rtf.
      await expect(page.getByTestId('package-add-rejected')).toBeVisible();
      await page.getByTestId('package-add-rejected').getByRole('button').first().click();

      // Package Files lists the 2 accepted files with normalized lower-cased extension.
      const items = page.getByTestId('package-files-list').locator('li');
      await expect(items).toHaveCount(2);
      await expect(items.nth(0)).toHaveAttribute('data-filename', 'Book One.pdf');
      await expect(items.nth(0)).toHaveAttribute('data-active', 'true');
      await expect(items.nth(1)).toHaveAttribute('data-filename', 'Book Two.txt');
      await expect(page.getByTestId('package-active-file-name')).toHaveText('Book One.pdf');

      // Fill Book One metadata.
      await page.getByTestId('description-book-title').fill('First Packaged Book');
      await page.getByTestId('description-genre-add').click();
      await page.getByTestId('genre-picker-option-sf').dblclick();
      await page.getByTestId('description-author-add').click();
      await page.getByTestId('description-author-0-first').fill('Alice');
      await page.getByTestId('description-author-0-last').fill('Author');
      await page.getByTestId('description-lang-code').fill('en');

      // Hybrid single cover: add PNG from Cover page -> auto-named cover.png, Add disabled in both sections, no Rename.
      await core.enqueueDialog('dialog.openFile', { paths: [pngCoverPath] });
      await page.getByTestId('description-cover-add').click();

      await expect(page.getByTestId('description-cover-0-href')).toHaveText('#cover.png');
      await expect(page.getByTestId('description-cover-add')).toBeDisabled();
      await expect(page.getByTestId('binary-objects-row-cover.png')).toBeVisible();
      await expect(page.getByTestId('binary-objects-add')).toBeDisabled();
      await expect(page.getByTestId('binary-objects-rename-cover.png')).toHaveCount(0);

      // Replace cover with JPEG -> swaps cleanly to cover.jpg with zero orphans.
      await core.enqueueDialog('dialog.openFile', { paths: [jpgCoverPath] });
      await page.getByTestId('description-cover-0-choose').click();

      await expect(page.getByTestId('description-cover-0-href')).toHaveText('#cover.jpg');
      await expect(page.getByTestId('binary-objects-row-cover.jpg')).toBeVisible();
      await expect(page.getByTestId('binary-objects-row-cover.png')).toHaveCount(0);

      // Remove from Binary objects -> clears Cover page too, zero orphans.
      await page.getByTestId('binary-objects-remove-cover.jpg').click();
      await expect(page.getByTestId('binary-objects-row-cover.jpg')).toHaveCount(0);
      await expect(page.getByTestId('description-cover-0')).toHaveCount(0);
      await expect(page.getByTestId('binary-objects-add')).toBeEnabled();

      // Add PNG back from Binary objects -> syncs Cover page automatically!
      await core.enqueueDialog('dialog.openFile', { paths: [pngCoverPath] });
      await page.getByTestId('binary-objects-add').click();
      await expect(page.getByTestId('description-cover-0-href')).toHaveText('#cover.png');
      await expect(page.getByTestId('binary-objects-row-cover.png')).toBeVisible();

      // Switch to Book Two without prompt and populate its metadata.
      await items.nth(1).locator('button').first().click();
      await expect(page.getByTestId('package-active-file-name')).toHaveText('Book Two.txt');
      await page.getByTestId('description-book-title').fill('Second Packaged Book');
      await page.getByTestId('description-genre-add').click();
      await page.getByTestId('genre-picker-option-sf').dblclick();
      await page.getByTestId('description-author-add').click();
      await page.getByTestId('description-author-0-first').fill('Bob');
      await page.getByTestId('description-author-0-last').fill('Writer');
      await page.getByTestId('description-lang-code').fill('en');

      // Switch to Source view: verify read-only badge, live XML, and blocked typing.
      await page.getByTestId('view-source').click();
      await expect(page.getByTestId('package-source-readonly-badge')).toBeVisible();
      await expect(page.getByTestId('source-view')).toHaveAttribute('data-readonly', 'true');
      const sourceEditor = page.getByTestId('source-editor');
      await expect(sourceEditor).toContainText('Second Packaged Book');
      await sourceEditor.click();
      await page.keyboard.type('SHOULD_NOT_BE_TYPED');
      await expect(sourceEditor).not.toContainText('SHOULD_NOT_BE_TYPED');
      await expect(sourceEditor).toContainText('Second Packaged Book');

      // Switching back to Book One in Source view updates XML live to First Packaged Book + #cover.png.
      await items.nth(0).locator('button').first().click();
      await expect(sourceEditor).toContainText('First Packaged Book');
      await expect(sourceEditor).toContainText('#cover.png');

      // Return to Description view and verify FR-010 Remove confirmation behavior:
      // Adding an untouched empty file and removing it removes immediately without prompt.
      await page.getByTestId('view-description').click();
      await core.enqueueDialog('dialog.openFile', { paths: [tempPath] });
      await page.getByTestId('package-files-add').click();
      await expect(items).toHaveCount(3);
      await items.nth(2).locator('[data-testid^="package-file-remove-"]').click();
      await expect(page.getByTestId('dialog-package-remove-entry')).toHaveCount(0);
      await expect(items).toHaveCount(2);

      // Removing Book Two (edited metadata) prompts Yes/No; clicking No preserves it.
      await items.nth(1).locator('[data-testid^="package-file-remove-"]').click();
      await expect(page.getByTestId('dialog-package-remove-entry')).toBeVisible();
      await page.getByTestId('dialog-package-remove-entry-button-no').click();
      await expect(items).toHaveCount(2);

      // First Save opens Save As dialog and writes a valid multi-file FBD ZIP package.
      await core.enqueueDialog('dialog.saveFile', { path: outZipPath });
      await page.getByTestId('toolbar-file.save').click();
      await expect(page).toHaveTitle(/^my-books\.zip - /);
      expect(existsSync(outZipPath)).toBe(true);

      const zip1 = readZipEntries(outZipPath);
      expect([...zip1.keys()].sort()).toEqual([
        'Book One.fbd',
        'Book One.pdf',
        'Book Two.fbd',
        'Book Two.txt',
      ]);
      expect(zip1.get('Book One.pdf')).toEqual(pdfBytes);
      expect(zip1.get('Book Two.txt')).toEqual(txtBytes);
      const fbd1 = zip1.get('Book One.fbd')!.toString('utf8');
      expect(fbd1).toContain('<book-title>First Packaged Book</book-title>');
      expect(fbd1).toContain('cover.png');
      expect(fbd1).not.toContain('<stylesheet');

      // Delete original disk payload files, edit Book One metadata, and press Save again:
      // overwrites in place WITHOUT opening Save As and preserves payloads byte-for-byte!
      unlinkSync(pdfPath);
      unlinkSync(txtPath);
      await page.getByTestId('description-book-title').fill('First Packaged Book Rev 2');
      await expect(page).toHaveTitle(/^my-books\.zip\* - /);
      await page.getByTestId('toolbar-file.save').click();
      await expect(page).toHaveTitle(/^my-books\.zip - /);

      const zip2 = readZipEntries(outZipPath);
      expect(zip2.get('Book One.pdf')).toEqual(pdfBytes);
      expect(zip2.get('Book Two.txt')).toEqual(txtBytes);
      expect(zip2.get('Book One.fbd')!.toString('utf8')).toContain(
        '<book-title>First Packaged Book Rev 2</book-title>',
      );
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  test('US2: open existing body-less multi-book subfolder ZIP via File -> Open & Recent Files, in-place Save preserves subfolders, Save As writes clean ZIP, non-FBD ZIP refused', async ({
    page,
    core,
  }) => {
    test.skip(!core.hasCore, 'Requires mfbe-core binary');
    const workDir = mkdtempSync(path.join(tmpdir(), 'mfbe-e2e-pkg-us2-'));
    try {
      const pdfBytes = Buffer.from('%PDF-1.7\nImmutable existing PDF payload.\n', 'utf8');
      const unpairedBytes = Buffer.from('Unpaired second book content.\n', 'utf8');
      const subBytes = Buffer.from('Subfolder file must survive in-place Save.\n', 'utf8');
      const bodylessFbd =
        '<?xml version="1.0" encoding="utf-8"?>\n' +
        '<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0" xmlns:l="http://www.w3.org/1999/xlink">\n' +
        '  <description>\n' +
        '    <title-info>\n' +
        '      <genre>sf</genre>\n' +
        '      <author><first-name>Arthur</first-name><last-name>Clarke</last-name></author>\n' +
        '      <book-title>Rendezvous with Rama</book-title>\n' +
        '      <lang>en</lang>\n' +
        '    </title-info>\n' +
        '    <document-info>\n' +
        '      <author><first-name>Editor</first-name><last-name>One</last-name></author>\n' +
        '      <date value="2026-11-27">2026-11-27</date>\n' +
        '      <id>RAMA-1</id>\n' +
        '      <version>1.0</version>\n' +
        '    </document-info>\n' +
        '  </description>\n' +
        '</FictionBook>\n';

      const existingZip = path.join(workDir, 'rama-pack.zip');
      const cleanZip = path.join(workDir, 'rama-clean.zip');
      const plainZip = path.join(workDir, 'plain-no-fbd.zip');

      writeTestZip(existingZip, [
        ['extras/notes.txt', subBytes],
        ['Rama.PDF', pdfBytes],
        ['rama.fbd', bodylessFbd],
        ['Unpaired.txt', unpairedBytes],
      ]);
      writeTestZip(plainZip, [['only-pdf.pdf', pdfBytes]]);

      await core.openApp(page);
      await waitForStartupDocument(page);

      // 1. Opening a non-FBD ZIP via File -> Open refuses cleanly and stays in FB2 mode.
      await core.enqueueDialog('dialog.openFile', { paths: [plainZip] });
      await page.getByTestId('toolbar-file.open').click();
      await expect(page.getByTestId('app-root')).toHaveAttribute('data-editor-mode', 'fb2');
      // Dismiss the error/info dialog that appeared.
      const dialogBtn = page.locator('[data-testid="dialog-layer"] button').first();
      await expect(dialogBtn).toBeVisible();
      await dialogBtn.click();

      // 2. Opening existing FBD ZIP via File -> Open auto-detects and switches into Package mode.
      await core.enqueueDialog('dialog.openFile', { paths: [existingZip] });
      await page.getByTestId('toolbar-file.open').click();

      await expect(page.getByTestId('app-root')).toHaveAttribute('data-editor-mode', 'package');
      await expect(page).toHaveTitle(/^rama-pack\.zip - /);
      const items = page.getByTestId('package-files-list').locator('li');
      await expect(items).toHaveCount(2);
      await expect(items.nth(0)).toHaveAttribute('data-filename', 'Rama.pdf');
      await expect(items.nth(1)).toHaveAttribute('data-filename', 'Unpaired.txt');
      await expect(page.getByTestId('description-book-title')).toHaveValue('Rendezvous with Rama');

      // Populate unpaired entry's description and edit Rama's title.
      await page.getByTestId('description-book-title').fill('Rendezvous with Rama (Revised)');
      await items.nth(1).locator('button').first().click();
      await page.getByTestId('description-book-title').fill('Bonus Essay');
      await page.getByTestId('description-genre-add').click();
      await page.getByTestId('genre-picker-option-sf').dblclick();
      await page.getByTestId('description-author-add').click();
      await page.getByTestId('description-author-0-first').fill('Arthur');
      await page.getByTestId('description-author-0-last').fill('Clarke');
      await page.getByTestId('description-lang-code').fill('en');

      // 3. Plain Save overwrites existingZip atomically and preserves extras/notes.txt + payloads byte-for-byte.
      await page.getByTestId('toolbar-file.save').click();
      await expect(page).toHaveTitle(/^rama-pack\.zip - /);

      const inPlaceEntries = readZipEntries(existingZip);
      expect([...inPlaceEntries.keys()].sort()).toEqual([
        'Rama.fbd',
        'Rama.pdf',
        'Unpaired.fbd',
        'Unpaired.txt',
        'extras/notes.txt',
      ]);
      expect(inPlaceEntries.get('extras/notes.txt')).toEqual(subBytes);
      expect(inPlaceEntries.get('Rama.pdf')).toEqual(pdfBytes);
      expect(inPlaceEntries.get('Unpaired.txt')).toEqual(unpairedBytes);
      expect(inPlaceEntries.get('Rama.fbd')!.toString('utf8')).toContain(
        '<book-title>Rendezvous with Rama (Revised)</book-title>',
      );

      // 4. Save As to a new path writes a clean package (omitting extras/notes.txt).
      await core.enqueueDialog('dialog.saveFile', { path: cleanZip });
      await page.getByTestId('menu-file').click();
      await page.getByTestId('menu-file-saveAs').click();
      await expect(page).toHaveTitle(/^rama-clean\.zip - /);

      const cleanEntries = readZipEntries(cleanZip);
      expect([...cleanEntries.keys()].sort()).toEqual([
        'Rama.fbd',
        'Rama.pdf',
        'Unpaired.fbd',
        'Unpaired.txt',
      ]);
      expect(cleanEntries.get('Rama.pdf')).toEqual(pdfBytes);

      // 5. Switch back to FB2 (New), then reopen rama-pack.zip from File -> Recent Files!
      await page.getByTestId('menu-file').click();
      await page.getByTestId('menu-file-new').click();
      await expect(page.getByTestId('app-root')).toHaveAttribute('data-editor-mode', 'fb2');

      await page.getByTestId('menu-file').click();
      await page.getByTestId('menu-file-recent').hover();
      await page
        .locator('[role="menuitem"][data-testid^="menu-file-recent-"]')
        .filter({ hasText: 'rama-pack.zip' })
        .click();
      await expect(page.getByTestId('app-root')).toHaveAttribute('data-editor-mode', 'package');
      await expect(page).toHaveTitle(/^rama-pack\.zip - /);
      await expect(page.getByTestId('description-book-title')).toHaveValue(
        'Rendezvous with Rama (Revised)',
      );
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  test('US3: focused Package workspace, full menu/toolbar audit, Import Description cover clamp, Validate, 5-tool AI with thinking-lock & per-entry chats, seamless FB2 restore', async ({
    page,
    core,
    standin,
  }) => {
    test.skip(!core.hasCore, 'Requires mfbe-core binary');
    const workDir = mkdtempSync(path.join(tmpdir(), 'mfbe-e2e-pkg-us3-'));
    try {
      const alphaPath = path.join(workDir, 'Alpha.pdf');
      const betaPath = path.join(workDir, 'Beta.txt');
      const importFb2Path = path.join(workDir, 'source-desc.fb2');

      writeFileSync(alphaPath, Buffer.from('%PDF-1.7\nAlpha payload\n', 'utf8'));
      writeFileSync(betaPath, Buffer.from('Beta payload text\n', 'utf8'));
      const importFb2 =
        '<?xml version="1.0" encoding="utf-8"?>\n' +
        '<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0" xmlns:l="http://www.w3.org/1999/xlink">\n' +
        '  <description>\n' +
        '    <title-info>\n' +
        '      <genre>sf</genre>\n' +
        '      <author><first-name>Isaac</first-name><last-name>Asimov</last-name></author>\n' +
        '      <book-title>Imported Chronicles</book-title>\n' +
        '      <lang>en</lang>\n' +
        '      <coverpage>\n' +
        '        <image l:href="#first.png"/>\n' +
        '        <image l:href="#second.jpg"/>\n' +
        '      </coverpage>\n' +
        '    </title-info>\n' +
        '    <src-title-info>\n' +
        '      <genre>sf</genre>\n' +
        '      <author><first-name>Isaac</first-name><last-name>Asimov</last-name></author>\n' +
        '      <book-title>Original Chronicles</book-title>\n' +
        '      <lang>en</lang>\n' +
        '      <coverpage><image l:href="#second.jpg"/></coverpage>\n' +
        '    </src-title-info>\n' +
        '    <document-info>\n' +
        '      <author><first-name>Imp</first-name><last-name>Tester</last-name></author>\n' +
        '      <date value="2026-11-27">2026-11-27</date>\n' +
        '      <id>IMP-1</id>\n' +
        '      <version>1.0</version>\n' +
        '    </document-info>\n' +
        '  </description>\n' +
        '  <body><section><p>Body text ignored by Import Description.</p></section></body>\n' +
        `  <binary id="first.png" content-type="image/png">${TINY_PNG.toString('base64')}</binary>\n` +
        `  <binary id="second.jpg" content-type="image/jpeg">${TINY_JPEG.toString('base64')}</binary>\n` +
        '</FictionBook>\n';
      writeFileSync(importFb2Path, importFb2, 'utf8');

      await standin.reset();
      await core.rpc('settings.set', {
        patch: {
          ai: {
            mode: 'custom',
            custom: { address: `${standin.url}/v1`, key: '', model: 'standin-chat' },
          },
          session: { aiPanelVisible: false },
        },
      });

      await core.openApp(page);
      await waitForStartupDocument(page);

      // Close DocumentTree and ensure Table bar is shown in FB2 mode so we can verify exact restoration later.
      await page.getByTestId('menu-view').click();
      await page.getByTestId('menu-view-tree').click();
      await expect(page.getByTestId('tree-panel')).toHaveCount(0);

      if ((await page.getByTestId('tablebar').count()) === 0) {
        await page.getByTestId('menu-view').click();
        await page.getByTestId('menu-view-tableBar').click();
      }
      await expect(page.getByTestId('tablebar')).toBeVisible();

      // Enter Package mode via File -> New Package.
      await page.getByTestId('menu-file').click();
      await page.getByTestId('menu-file-newPackage').click();

      await expect(page.getByTestId('app-root')).toHaveAttribute('data-editor-mode', 'package');
      await expect(page.getByTestId('tree-panel')).toBeVisible();
      await expect(page.getByTestId('package-files-sidebar')).toBeVisible();

      // View tabs & toolbars focused on Package editing.
      await expect(page.getByTestId('view-description')).toBeVisible();
      await expect(page.getByTestId('view-source')).toBeVisible();
      await expect(page.getByTestId('view-body')).toHaveCount(0);
      await expect(page.getByTestId('view-styles')).toHaveCount(0);
      await expect(page.getByTestId('toolbar-scripts')).toHaveCount(0);
      await expect(page.getByTestId('linksbar')).toHaveCount(0);
      await expect(page.getByTestId('tablebar')).toHaveCount(0);

      // Menu audit in empty Package mode: Exports, non-FBD Imports, Body/Styles/Add/Style/Words/Spellcheck/Scripts disabled.
      await page.getByTestId('menu-file').click();
      await page.getByTestId('menu-file-import').hover();
      await expect(page.getByTestId('menu-file-import-importDescription')).toHaveAttribute(
        'aria-disabled',
        'true',
      );
      for (const id of ['importMarkdown', 'importEpub', 'importPdf', 'importTxt', 'importMobi']) {
        await expect(page.getByTestId(`menu-file-import-${id}`)).toHaveAttribute(
          'aria-disabled',
          'true',
        );
      }
      await page.getByTestId('menu-file-export').hover();
      for (const id of [
        'exportFbd',
        'exportMarkdown',
        'exportMarkdownZip',
        'exportEpub',
        'exportPdf',
        'exportTxt',
        'exportMobi',
      ]) {
        await expect(page.getByTestId(`menu-file-export-${id}`)).toHaveAttribute(
          'aria-disabled',
          'true',
        );
      }
      await page.keyboard.press('Escape');

      await page.getByTestId('menu-edit').click();
      for (const id of ['find', 'replace', 'clone', 'split', 'merge', 'tableStructure']) {
        await expect(page.getByTestId(`menu-edit-${id}`)).toHaveAttribute('aria-disabled', 'true');
      }
      await page.keyboard.press('Escape');

      await page.getByTestId('menu-view').click();
      await expect(page.getByTestId('menu-view-body')).toHaveCount(0);
      await expect(page.getByTestId('menu-view-styles')).toHaveCount(0);
      await expect(page.getByTestId('menu-view-tree')).not.toHaveAttribute('aria-disabled', 'true');
      await expect(page.getByTestId('menu-view-tree')).toContainText('Package Files');
      for (const id of ['preview', 'toolbarScripts', 'linksBar', 'tableBar', 'fastMode']) {
        await expect(page.getByTestId(`menu-view-${id}`)).toHaveAttribute('aria-disabled', 'true');
      }
      await page.keyboard.press('Escape');

      await page.getByTestId('menu-add').click();
      for (const id of ['body', 'image', 'table', 'binary']) {
        await expect(page.getByTestId(`menu-add-${id}`)).toHaveAttribute('aria-disabled', 'true');
      }
      await page.keyboard.press('Escape');

      await page.getByTestId('menu-style').click();
      for (const id of ['normal', 'link', 'namedStyle']) {
        await expect(page.getByTestId(`menu-style-${id}`)).toHaveAttribute('aria-disabled', 'true');
      }
      await page.keyboard.press('Escape');

      await page.getByTestId('menu-scripts').click();
      const scriptItems = page.getByTestId('menu-scripts-popup').locator('[role="menuitem"]');
      const scriptCount = await scriptItems.count();
      expect(scriptCount).toBeGreaterThan(0);
      for (let i = 0; i < scriptCount; i++) {
        await expect(scriptItems.nth(i)).toHaveAttribute('aria-disabled', 'true');
      }
      await page.keyboard.press('Escape');

      // Tools: Words & Spellcheck disabled; Settings & Batch Converter enabled and openable; Help -> About works.
      await page.getByTestId('menu-tools').click();
      await expect(page.getByTestId('menu-tools-words')).toHaveAttribute('aria-disabled', 'true');
      await expect(page.getByTestId('menu-tools-spellcheck')).toHaveAttribute(
        'aria-disabled',
        'true',
      );
      await expect(page.getByTestId('menu-tools-settings')).not.toHaveAttribute(
        'aria-disabled',
        'true',
      );
      await expect(page.getByTestId('menu-tools-batchConverter')).not.toHaveAttribute(
        'aria-disabled',
        'true',
      );
      await page.getByTestId('menu-tools-settings').click();
      await expect(page.getByTestId('dialog-settings')).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('dialog-settings')).toHaveCount(0);

      await page.getByTestId('menu-tools').click();
      await page.getByTestId('menu-tools-batchConverter').click();
      await expect(page.getByTestId('dialog-batch-converter')).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('dialog-batch-converter')).toHaveCount(0);

      await page.getByTestId('menu-help').click();
      await page.getByTestId('menu-help-about').click();
      await expect(page.getByTestId('dialog-about')).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('dialog-about')).toHaveCount(0);

      // Open AI panel while package is empty: shows empty-package notice and disables Send.
      await ensureAssistantOn(page);
      await expect(page.getByTestId('ai-package-empty-notice')).toBeVisible();
      await expect(page.getByTestId('ai-send')).toBeDisabled();

      // Add Alpha.pdf and Beta.txt -> empty notice disappears, Package mode AI hint shown.
      await core.enqueueDialog('dialog.openFile', { paths: [alphaPath, betaPath] });
      await page.getByTestId('package-files-add').click();
      const items = page.getByTestId('package-files-list').locator('li');
      await expect(items).toHaveCount(2);
      await expect(page.getByTestId('ai-package-empty-notice')).toHaveCount(0);
      await expect(page.getByTestId('ai-package-mode-hint')).toBeVisible();

      // Import Description from FB2 with 2 covers -> clamps to 1 canonical cover.png with zero extras.
      await core.enqueueDialog('dialog.openFile', { paths: [importFb2Path] });
      await page.getByTestId('menu-file').click();
      await page.getByTestId('menu-file-import').hover();
      await expect(page.getByTestId('menu-file-import-importDescription')).not.toHaveAttribute(
        'aria-disabled',
        'true',
      );
      await page.getByTestId('menu-file-import-importDescription').click();

      await expect(page.getByTestId('description-book-title')).toHaveValue('Imported Chronicles');
      await expect(page.getByTestId('description-cover-0-href')).toHaveText('#cover.png');
      await expect(page.getByTestId('binary-objects-row-cover.png')).toBeVisible();
      await expect(page.locator('[data-testid^="binary-objects-row-"]')).toHaveCount(1);

      // File -> Validate works on the active package entry.
      await page.getByTestId('menu-file').click();
      await page.getByTestId('menu-file-validate').click();
      await expect(page.getByTestId('validation-panel')).toBeVisible();
      await page.getByTestId('validation-close').click();

      // Description-only AI on Alpha.pdf: verify thinking-lock during flight, 5 tools only, live title update.
      await standin.scenarios([
        {
          delayMs: 900,
          toolCalls: [
            {
              id: 'call_alpha_1',
              name: 'set_description',
              arguments: { description: { titleInfo: { bookTitle: 'AI Renamed Alpha' } } },
            },
          ],
        },
        { text: 'Updated title for Alpha.pdf.' },
      ]);

      const beforeAlphaReq = await page.evaluate<string | null>(
        'window.__mfbeTest?.ai?.lastRequest?.()?.id ?? null',
      );
      await page.getByTestId('ai-input').fill('Rename title to AI Renamed Alpha');
      await page.getByTestId('ai-input').press('Enter');

      // While AI is thinking, Package Files sidebar is locked and add/select/remove are disabled.
      await expect(page.getByTestId('package-files-locked')).toBeVisible();
      await expect(page.getByTestId('package-files-add')).toBeDisabled();
      await expect(items.nth(1).locator('button').first()).toBeDisabled();

      await expect
        .poll(() =>
          page.evaluate<string | null>('window.__mfbeTest?.ai?.lastRequest?.()?.id ?? null'),
        )
        .not.toBe(beforeAlphaReq);
      await expect(page.getByTestId('ai-send')).toBeVisible();
      await expect(page.getByTestId('package-files-locked')).toHaveCount(0);
      await expect(page.getByTestId('description-book-title')).toHaveValue('AI Renamed Alpha');

      const pkgRequests = await standin.requests();
      const pkgChatReq = pkgRequests.find((r) => r.path.endsWith('/chat/completions'));
      expect(pkgChatReq).toBeTruthy();
      const pkgBody = pkgChatReq!.body as {
        messages: Array<{ role: string; content: string }>;
        tools?: Array<{ function: { name: string } }>;
      };
      const pkgToolNames = (pkgBody.tools ?? []).map((t) => t.function.name);
      expect(pkgToolNames).toEqual([
        'get_context',
        'get_description',
        'validate',
        'get_schema',
        'set_description',
      ]);
      expect(pkgBody.messages[0]?.content).toContain('Alpha.pdf');
      expect(pkgBody.messages[0]?.content).toContain('FBD ZIP Package mode');

      // Switch to Beta.txt -> isolated empty conversation; send a question on Beta.txt.
      await items.nth(1).locator('button').first().click();
      await expect(page.getByTestId('package-active-file-name')).toHaveText('Beta.txt');
      await expect(page.locator('[data-testid^="ai-message-"]')).toHaveCount(0);

      await standin.scenarios([{ text: 'Beta.txt currently has no title.' }]);
      const beforeBetaReq = await page.evaluate<string | null>(
        'window.__mfbeTest?.ai?.lastRequest?.()?.id ?? null',
      );
      await page.getByTestId('ai-input').fill('What is the title of Beta?');
      await page.getByTestId('ai-input').press('Enter');
      await expect
        .poll(() =>
          page.evaluate<string | null>('window.__mfbeTest?.ai?.lastRequest?.()?.id ?? null'),
        )
        .not.toBe(beforeBetaReq);
      await expect(page.getByTestId('ai-panel')).toContainText('Beta.txt currently has no title.');

      // Switch back to Alpha.pdf -> Alpha.pdf's idle conversation is restored intact!
      await items.nth(0).locator('button').first().click();
      await expect(page.getByTestId('package-active-file-name')).toHaveText('Alpha.pdf');
      await expect(page.getByTestId('ai-panel')).toContainText('Updated title for Alpha.pdf.');
      await expect(page.getByTestId('ai-panel')).not.toContainText(
        'Beta.txt currently has no title.',
      );

      // Seamless switch back to FB2 mode (discard unsaved package changes).
      await page.getByTestId('menu-file').click();
      await page.getByTestId('menu-file-new').click();
      await expect(page.getByTestId('dialog-package-save-changes')).toBeVisible();
      await page.getByTestId('dialog-package-save-changes-button-no').click();

      await expect(page.getByTestId('app-root')).toHaveAttribute('data-editor-mode', 'fb2');
      // DocumentTree restored to its pre-Package closed state; Table bar restored!
      await expect(page.getByTestId('tree-panel')).toHaveCount(0);
      await expect(page.getByTestId('tablebar')).toBeVisible();
      // All 4 view tabs visible and Source editable again!
      await expect(page.getByTestId('view-body')).toBeVisible();
      await expect(page.getByTestId('view-styles')).toBeVisible();
      await page.getByTestId('view-source').click();
      await expect(page.getByTestId('source-view')).toHaveAttribute('data-readonly', 'false');
      await expect(page.getByTestId('package-source-readonly-badge')).toHaveCount(0);
      await page.getByTestId('view-body').click();

      // FB2 tools re-enabled (Words) and AI catalogue switches back to all 26 FB2 tools!
      await page.getByTestId('menu-tools').click();
      await expect(page.getByTestId('menu-tools-words')).not.toHaveAttribute(
        'aria-disabled',
        'true',
      );
      await page.keyboard.press('Escape');

      await standin.reset();
      await standin.scenarios([{ text: 'Back in full FB2 mode.' }]);
      const beforeFb2Req = await page.evaluate<string | null>(
        'window.__mfbeTest?.ai?.lastRequest?.()?.id ?? null',
      );
      await page.getByTestId('ai-input').fill('Confirm full FB2 mode.');
      await page.getByTestId('ai-input').press('Enter');
      await expect
        .poll(() =>
          page.evaluate<string | null>('window.__mfbeTest?.ai?.lastRequest?.()?.id ?? null'),
        )
        .not.toBe(beforeFb2Req);
      const fb2Requests = await standin.requests();
      const fb2ChatReq = fb2Requests.find((r) => r.path.endsWith('/chat/completions'));
      expect(fb2ChatReq).toBeTruthy();
      const fb2Tools = (
        (fb2ChatReq!.body as { tools?: Array<{ function: { name: string } }> }).tools ?? []
      ).map((t) => t.function.name);
      expect(fb2Tools.length).toBe(26);
      expect(fb2Tools).toContain('replace_node');
      expect(fb2Tools).toContain('run_script');
    } finally {
      await core
        .rpc('settings.set', {
          patch: {
            ai: null,
            session: {
              aiPanelVisible: true,
              treeVisible: true,
              toolbars: { commands: true, scripts: true, links: true, table: true, status: true },
            },
          },
        })
        .catch(() => {});
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  test('US4: Startup mode in Settings -> Other (default FB2, Apply dirty/undo tracking, reload into Package mode + New Package split button, explicit .fb2 arg override)', async ({
    page,
    core,
  }) => {
    test.skip(!core.hasCore, 'Requires mfbe-core binary');
    const workDir = mkdtempSync(path.join(tmpdir(), 'mfbe-e2e-pkg-us4-'));
    try {
      const fb2Path = path.join(workDir, 'override.fb2');
      writeFileSync(
        fb2Path,
        '<?xml version="1.0" encoding="utf-8"?>\n' +
          '<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0">\n' +
          '  <description>\n' +
          '    <title-info>\n' +
          '      <genre>sf</genre>\n' +
          '      <author><first-name>Stanislaw</first-name><last-name>Lem</last-name></author>\n' +
          '      <book-title>Solaris</book-title>\n' +
          '      <lang>en</lang>\n' +
          '    </title-info>\n' +
          '    <document-info>\n' +
          '      <author><first-name>Test</first-name><last-name>User</last-name></author>\n' +
          '      <date value="2026-11-27">2026-11-27</date>\n' +
          '      <id>SOL-1</id>\n' +
          '      <version>1.0</version>\n' +
          '    </document-info>\n' +
          '  </description>\n' +
          '  <body><section><p>Ocean surface.</p></section></body>\n' +
          '</FictionBook>\n',
        'utf8',
      );

      await core.rpc('settings.set', { patch: { other: { startupMode: 'fb2' } } });
      await core.openApp(page);
      await waitForStartupDocument(page);

      // 1. Default startup is FB2 mode with New (FB2) active on the split button.
      await expect(page.getByTestId('app-root')).toHaveAttribute('data-editor-mode', 'fb2');
      await expect(page.getByTestId('toolbar-file.new')).toHaveAttribute(
        'data-active-action',
        'fb2',
      );

      // 2. Open Tools -> Settings -> Other and verify Startup mode + Apply dirty/undo tracking.
      await page.getByTestId('menu-tools').click();
      await page.getByTestId('menu-tools-settings').click();
      await expect(page.getByTestId('dialog-settings')).toBeVisible();
      await page.getByTestId('settings-tab-other').click();

      const select = page.getByTestId('settings-other-startup-mode');
      const applyBtn = page.getByTestId('dialog-settings-button-apply');
      const okBtn = page.getByTestId('dialog-settings-button-ok');

      await expect(select).toHaveValue('fb2');
      await expect(applyBtn).toBeDisabled();

      // Changing to Package enables Apply; reverting back to FB2 disables Apply again.
      await select.selectOption('package');
      await expect(applyBtn).toBeEnabled();
      await select.selectOption('fb2');
      await expect(applyBtn).toBeDisabled();

      // Save Package editing mode with Apply + OK.
      await select.selectOption('package');
      await expect(applyBtn).toBeEnabled();
      await applyBtn.click();
      await expect(applyBtn).toBeDisabled();
      await okBtn.click();
      await expect(page.getByTestId('dialog-settings')).toHaveCount(0);

      // Current session stays untouched (still FB2) until next startup.
      await expect(page.getByTestId('app-root')).toHaveAttribute('data-editor-mode', 'fb2');

      // 3. Reload without file argument -> starts directly in Package mode with New Package split button!
      await core.openApp(page);
      await expect(page.getByTestId('app-root')).toHaveAttribute('data-editor-mode', 'package');
      await expect(page.getByTestId('package-files-sidebar')).toBeVisible();
      await expect(page.getByTestId('package-empty-workspace')).toBeVisible();
      await expect(page.getByTestId('toolbar-file.new')).toHaveAttribute(
        'data-active-action',
        'package',
      );

      // 4. Launch with an explicit .fb2 file argument -> overrides startupMode and opens in FB2 mode!
      const openUrl = new URL(core.baseURL);
      openUrl.searchParams.set('open', fb2Path);
      await page.goto(openUrl.toString());
      await page.locator('[data-testid="app-root"][data-startup="ready"]').waitFor();
      await expect(page.getByTestId('app-root')).toHaveAttribute('data-editor-mode', 'fb2');
      await expect(page).toHaveTitle(/^override\.fb2 - /);
      await expect(page.getByTestId('toolbar-file.new')).toHaveAttribute(
        'data-active-action',
        'package',
      );
    } finally {
      await core.rpc('settings.set', { patch: { other: { startupMode: 'fb2' } } }).catch(() => {});
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  test('Review items 1-7: Recent Files in Package mode -> Body view, ZIP Import Description, Package Settings tab, auto-covers + left tile thumbnails, and Package Files right-click menu', async ({
    page,
    core,
  }) => {
    test.skip(!core.hasCore, 'Requires mfbe-core binary');
    const workDir = mkdtempSync(path.join(tmpdir(), 'mfbe-e2e-pkg-review-'));
    try {
      const fb2Sample = (title: string) =>
        '<?xml version="1.0" encoding="utf-8"?>\n' +
        '<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0">\n' +
        '  <description>\n' +
        '    <title-info>\n' +
        '      <genre>sf</genre>\n' +
        '      <author><first-name>Frank</first-name><last-name>Herbert</last-name></author>\n' +
        `      <book-title>${title}</book-title>\n` +
        '      <lang>en</lang>\n' +
        '    </title-info>\n' +
        '    <document-info>\n' +
        '      <author><first-name>Test</first-name><last-name>User</last-name></author>\n' +
        '      <date value="2026-11-27">2026-11-27</date>\n' +
        '      <id>REV-1</id>\n' +
        '      <version>1.0</version>\n' +
        '    </document-info>\n' +
        '  </description>\n' +
        '  <body><section><p>Desert planet.</p></section></body>\n' +
        '</FictionBook>\n';

      const recentFb2 = path.join(workDir, 'dune-recent.fb2');
      writeFileSync(recentFb2, fb2Sample('Dune Recent'), 'utf8');

      const singleZipDesc = path.join(workDir, 'single-desc.zip');
      writeTestZip(singleZipDesc, [['single.fbd', fb2Sample('Imported From Single ZIP')]]);

      const multiZipDesc = path.join(workDir, 'multi-desc.zip');
      writeTestZip(multiZipDesc, [
        ['first.fb2', fb2Sample('First ZIP Book')],
        ['second.fbd', fb2Sample('Second ZIP Book')],
      ]);

      const epubWithCover = path.join(workDir, 'covered-book.epub');
      writeTestZip(epubWithCover, [
        ['mimetype', 'application/epub+zip'],
        [
          'META-INF/container.xml',
          '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
        ],
        [
          'OEBPS/content.opf',
          '<?xml version="1.0"?><package version="3.0" xmlns="http://www.idpf.org/2007/opf"><metadata/><manifest><item id="c" href="cover.png" media-type="image/png" properties="cover-image"/></manifest><spine/></package>',
        ],
        ['OEBPS/cover.png', TINY_PNG],
      ]);

      const realPdf = path.resolve(
        path.dirname(fileURLToPath(import.meta.url)),
        '../../../tests/fixtures/pdf/import/tagged.pdf',
      );
      const altCoverJpg = path.join(workDir, 'replacement-cover.jpg');
      writeFileSync(altCoverJpg, TINY_JPEG);

      await core.openApp(page);
      await waitForStartupDocument(page);

      // 1. Open recentFb2 from Description view -> must switch to Body view and record in Recent Files.
      await page.getByTestId('view-description').click();
      await expect(page.getByTestId('view-description')).toHaveAttribute('aria-selected', 'true');
      await core.enqueueDialog('dialog.openFile', { paths: [recentFb2] });
      await page.getByTestId('toolbar-file.open').click();
      await expect(page).toHaveTitle(/^dune-recent\.fb2 - /);
      await expect(page.getByTestId('view-body')).toHaveAttribute('aria-selected', 'true');

      // 2. Enter Package mode, verify Settings -> Package tab defaults & Apply dirty tracking.
      await page.getByTestId('menu-file').click();
      await page.getByTestId('menu-file-newPackage').click();
      await expect(page.getByTestId('app-root')).toHaveAttribute('data-editor-mode', 'package');

      await page.getByTestId('menu-tools').click();
      await page.getByTestId('menu-tools-settings').click();
      await expect(page.getByTestId('dialog-settings')).toBeVisible();
      await page.getByTestId('settings-tab-package').click();
      await expect(page.getByTestId('settings-page-package')).toBeVisible();
      await expect(page.getByTestId('settings-package-auto-cover-pdf')).toBeChecked();
      await expect(page.getByTestId('settings-package-auto-cover-epub')).toBeChecked();
      await expect(page.getByTestId('settings-package-auto-cover-mobi')).toBeChecked();
      const applyBtn = page.getByTestId('dialog-settings-button-apply');
      await expect(applyBtn).toBeDisabled();
      await page.getByTestId('settings-package-auto-cover-epub').uncheck();
      await expect(applyBtn).toBeEnabled();
      await page.getByTestId('settings-package-auto-cover-epub').check();
      await expect(applyBtn).toBeDisabled();
      await page.getByTestId('dialog-settings-button-cancel').click();
      await expect(page.getByTestId('dialog-settings')).toHaveCount(0);

      // 3. Add real PDF + EPUB with cover -> both automatically receive covers & left tile thumbnails!
      await core.enqueueDialog('dialog.openFile', { paths: [realPdf, epubWithCover] });
      await page.getByTestId('package-files-add').click();
      const items = page.locator('[data-testid^="package-file-item-"]');
      await expect(items).toHaveCount(2);

      const pdfThumb = items.nth(0).locator('[data-testid^="package-file-cover-thumb-"]');
      const epubThumb = items.nth(1).locator('[data-testid^="package-file-cover-thumb-"]');
      await expect(pdfThumb).toBeVisible();
      await expect(epubThumb).toBeVisible();

      // 4. Right-click context menu on EPUB tile (already has auto-cover, so confirmation dialog lets
      //    us choose fields while preserving the auto-cover!):
      //    (a) Import description from multi-entry ZIP -> ArchiveBookChooser popup -> pick second.fbd
      await core.enqueueDialog('dialog.openFile', { paths: [multiZipDesc] });
      await items.nth(1).click({ button: 'right' });
      await expect(page.getByTestId('package-file-context-menu')).toBeVisible();
      await page.getByTestId('package-file-context-menu-importDescription').click();
      await expect(page.getByTestId('archive-chooser')).toBeVisible();
      await page.getByTestId('archive-chooser-row-1').click();
      await page.getByTestId('archive-chooser-button-ok').click();
      await expect(page.getByTestId('dialog-import-description')).toBeVisible();
      await page.getByTestId('import-entry-titleInfo.bookTitle-check').check();
      await page.getByTestId('dialog-import-description-button-import').click();
      await expect(page.getByTestId('description-book-title')).toHaveValue('Second ZIP Book');
      await expect(epubThumb).toBeVisible();

      //    (b) Replace cover via context menu -> thumbnail src updates!
      const beforeSrc = await pdfThumb.getAttribute('src');
      await core.enqueueDialog('dialog.openFile', { paths: [altCoverJpg] });
      await items.nth(0).click({ button: 'right' });
      await page.getByTestId('package-file-context-menu-setCover').click();
      await expect.poll(() => pdfThumb.getAttribute('src')).not.toBe(beforeSrc);

      //    (c) Clear cover via context menu -> thumbnail disappears and binaries become empty!
      await items.nth(0).click({ button: 'right' });
      await expect(page.getByTestId('package-file-context-menu-clearCover')).not.toHaveAttribute(
        'aria-disabled',
        'true',
      );
      await page.getByTestId('package-file-context-menu-clearCover').click();
      await expect(pdfThumb).toHaveCount(0);
      await expect(page.getByTestId('description-cover-0')).toHaveCount(0);

      // Re-open context menu on now-coverless tile -> Clear cover is disabled!
      await items.nth(0).click({ button: 'right' });
      await expect(page.getByTestId('package-file-context-menu-clearCover')).toHaveAttribute(
        'aria-disabled',
        'true',
      );
      await page.keyboard.press('Escape');

      //    (d) Import description from single-entry ZIP onto now-empty PDF entry -> auto-loads
      //        without archive chooser and without confirmation dialog!
      await core.enqueueDialog('dialog.openFile', { paths: [singleZipDesc] });
      await items.nth(0).click({ button: 'right' });
      await page.getByTestId('package-file-context-menu-importDescription').click();
      await expect(page.getByTestId('archive-chooser')).toHaveCount(0);
      await expect(page.getByTestId('dialog-import-description')).toHaveCount(0);
      await expect(page.getByTestId('description-book-title')).toHaveValue(
        'Imported From Single ZIP',
      );

      // 5. Recent Files in Package mode: recentFb2 MUST be enabled; clicking it switches cleanly
      //    back to FB2 mode AND activates the Body view!
      await page.getByTestId('menu-file').click();
      await page.getByTestId('menu-file-recent').hover();
      const recentPopup = page.getByTestId('menu-file-recent-popup');
      await expect(recentPopup).toBeVisible();
      const recent1 = recentPopup.getByTestId('menu-file-recent-recent1');
      await expect(recent1).toBeVisible();
      await expect(recent1).not.toHaveAttribute('aria-disabled', 'true');
      await recent1.click();
      await expect(page.getByTestId('dialog-package-save-changes')).toBeVisible();
      await page.getByTestId('dialog-package-save-changes-button-no').click();

      await expect(page.getByTestId('app-root')).toHaveAttribute('data-editor-mode', 'fb2');
      await expect(page).toHaveTitle(/^dune-recent\.fb2 - /);
      await expect(page.getByTestId('view-body')).toHaveAttribute('aria-selected', 'true');
    } finally {
      await core
        .rpc('settings.set', {
          patch: {
            package: { autoCoverPdf: true, autoCoverEpub: true, autoCoverMobi: true },
          },
        })
        .catch(() => {});
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  test('ODT/RTF ZIP with .fbd opens in Package mode while ODT-only ZIP refuses pointing to Document File', async ({
    core,
    page,
  }) => {
    test.skip(!core.hasCore, 'needs mfbe-core (MFBE_CORE_BIN)');
    const workDir = mkdtempSync(path.join(tmpdir(), 'mfbe-pkg-odt-'));
    try {
      await core.openApp(page);
      const odtBuf = Buffer.from(
        '<?xml version="1.0" encoding="UTF-8"?><office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"/>',
        'utf8',
      );
      const fbdXml =
        `<?xml version="1.0" encoding="utf-8"?>` +
        `<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0"><description><title-info>` +
        `<genre>sf</genre><author><first-name>A</first-name><last-name>B</last-name></author>` +
        `<book-title>ODT Package</book-title><lang>en</lang></title-info></description></FictionBook>`;

      const odtOnlyZip = path.join(workDir, 'odt-only.zip');
      writeTestZip(odtOnlyZip, [['book.odt', odtBuf]]);
      await core.enqueueDialog('dialog.openFile', { paths: [odtOnlyZip] });
      await page.getByTestId('menu-file').click();
      await page.getByTestId('menu-file-open').click();
      const errDlg = page.getByTestId('dialog-archive-error');
      await expect(errDlg).toBeVisible({ timeout: 5_000 });
      await expect(errDlg).toContainText('Document File');
      await errDlg.getByRole('button').first().click();

      const odtPkgZip = path.join(workDir, 'odt-pkg.zip');
      writeTestZip(odtPkgZip, [
        ['book.odt', odtBuf],
        ['book.fbd', fbdXml],
      ]);
      await core.enqueueDialog('dialog.openFile', { paths: [odtPkgZip] });
      await page.getByTestId('menu-file').click();
      await page.getByTestId('menu-file-open').click();
      await expect(page.getByTestId('package-files-sidebar')).toBeVisible({ timeout: 10_000 });
      await expect(page.getByTestId('description-book-title')).toHaveValue('ODT Package');
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });
});
