#!/usr/bin/env node
// CDP smoke check of the running CEF shell (T035). Invoked by tools/shell-smoke.sh:
//
//   node tools/shell-smoke.mjs <cdp-port>
//
// Attaches Playwright (ui/node_modules) to the shell's remote-debugging port with
// chromium.connectOverCDP (PW_CHROMIUM_ATTACH_TO_OTHER=1 is required for non-Playwright
// browsers; CEF's Chrome bootstrap exposes the same CDP surface as Google Chrome, see
// research.md D2 / CEF issue #3684), waits for the first page, asserts its title and that a
// selector is visible, and saves a screenshot.
//
// Environment:
//   MFBE_SMOKE_EXPECT_TITLE     text document.title must contain   (default "mfbe-smoke")
//   MFBE_SMOKE_EXPECT_SELECTOR  selector that must be visible      (default "#menubar";
//                               the real UI uses '[data-testid="menu-file"]')
//   MFBE_SMOKE_SCREENSHOT       screenshot path                    (default build/shell-smoke.png)
//   MFBE_SMOKE_TIMEOUT_MS       per-step timeout                   (default 30000)
//   MFBE_SMOKE_OPEN_FILE        the document the shell was started with (T137): the title
//                               must start with its file name and the Body must show text
//   MFBE_SMOKE_EXPECT_TEXT      text the Body editor must contain  (with MFBE_SMOKE_OPEN_FILE)
//   MFBE_SMOKE_ABOUT            1 = open Help > About when the menu exists and check the
//                               dialog ([data-testid="dialog-about"]); a UI without the
//                               dialog is reported, not failed
//   MFBE_SMOKE_EXPECT_VERSION   with MFBE_SMOKE_ABOUT: the version label About must show
//                               (about-version contains it; <n>.<n>.<n>[-<pre-release>], e.g.
//                               0.0.6-rc; feature 006, FR-055) - shell-smoke.sh reads it from
//                               the shell's `--version`
//   MFBE_SMOKE_EXPECT_BUILD     with MFBE_SMOKE_ABOUT: the build id About must show (about-build
//                               equals it; <label>+<10-hex hash> or <label>+unknown)
//   MFBE_SMOKE_SETTINGS_FILE    the settings.json of this run (real UI): View > Status Bar
//                               hides the status bar and the file records it
//                               (session.toolbars.status = false) within 10 s, although the
//                               core reports the settings right after the click (a settings.set
//                               of another key, as the start-up version check's record); then
//                               the status bar is shown again and recorded so
//   MFBE_SMOKE_RESTART          normal | max: the editor's restart of itself (feature 003 US3,
//                               SC-005) - Settings > View > Language = Ukrainian (Russian when
//                               the interface is Ukrainian already), OK, Yes in the restart
//                               prompt; the old process (app.info.pid) must exit, a new one come
//                               up on the same CDP port within 15 s with the book open,
//                               <html lang> = the chosen language, the window at the old bounds
//                               (+-2 px) or maximised (max), started with --wait-for-exit
//                               <old pid> and --window-geometry and without --lang (the argv
//                               lists come from the shell's "shelltest: argv" log lines,
//                               MFBE_SMOKE_LOG); the Body caret, put into a known paragraph
//                               before the restart, is back there in the new instance
//                               (feature 004 US8 - the restart remembers the position)
//   MFBE_SMOKE_RESTART_FAIL     1 = with MFBE_SMOKE_RESTART: the shell cannot start the new
//                               instance (MFBE_RELAUNCH_PROGRAM points nowhere); the page must
//                               show the failure (dialog-restart-failed) and the old process
//                               must stay alive
//   MFBE_SMOKE_CLOSE            1 = the window's close button (feature 003 FR-017): the Body is
//                               edited, then the window manager on the shell's display
//                               (MFBE_SMOKE_DISPLAY_FILE: DISPLAY and XAUTHORITY lines, written
//                               by shell-smoke.sh's launcher; openbox) is asked to close the
//                               window with xdotool's Alt+F4 - WM_DELETE_WINDOW, what the
//                               title-bar X sends. "Save changes?" must appear within 2 s and
//                               the editor (app.info.pid) stay; Cancel keeps it open and the
//                               document modified; a second request asks again at once; No
//                               ends the process within 10 s - and positions.json beside the
//                               settings file (MFBE_SMOKE_SETTINGS_FILE) then holds the Body
//                               caret put into a known paragraph before the close (feature
//                               004 US8: the window's close request remembers the position)
//   MFBE_SMOKE_SAVE_AS          1 = the native GTK Save dialog (feature 004 US6, FR-050 /
//                               FR-051): File > New, the author "Толстой Лев Николаевич" and
//                               the title "Война и мир" typed into the Description view, File >
//                               Save As; the GTK dialog (found on the shell's display by its
//                               title, the interface's "Save As" text) must open in the folder
//                               the settings remember (MFBE_SMOKE_SAVE_AS_FOLDER, seeded by
//                               shell-smoke.sh) proposing "Толстой Лев - Война и мир.fb2":
//                               Return through xdotool accepts it and the file must exist under
//                               exactly that name, the window title start with it; a second
//                               Save As with Ctrl+A, "Новая книга.fb2" typed through xdotool
//                               (Cyrillic keysyms under Xvfb) and Return must write that file
//   MFBE_SMOKE_TABLE_LAYOUT     <width>: pictures in table cells in the real CEF shell (feature
//                               006, research R9.5; shell-smoke.sh sets the window width it
//                               started the shell with, 1280 or 640, with MFBE_SMOKE_OPEN_FILE =
//                               tests/fixtures/books/tables-images.fb2): for Fast Mode off and
//                               then on - switched through the in-process core's settings.set
//                               (the shell has no test hooks) - once the pictures have settled,
//                               every table of tables-images.expected.json and its control is
//                               measured under the Body editor (MEASURE_TABLES of
//                               ui/tests/e2e/fixtures/tableLayout.ts, imported under Node's type
//                               stripping) and checked with the layout gates (checkLayout; the
//                               broken-word scan C3 on the curated tables); any finding fails
//                               the run with describeFailures and a -failed.png screenshot. The
//                               status-bar check is skipped in this mode
//   MFBE_SMOKE_TABLE_MARKS      1: the warning marks of irregular tables in the real CEF shell
//                               (feature 006 US8, FR-057's "does not change the table's layout,
//                               and it hides no cell text"; C54; MFBE_SMOKE_OPEN_FILE =
//                               tests/fixtures/books/tables.fb2): once the book is open, the Body
//                               view's DOM is read (the shell has no test hooks) - every
//                               [data-testid=body-table][data-irregular=true] has one
//                               body-table-mark whose centre lies within 1 px of the table's right
//                               border edge, whose rect meets the content box of none of the
//                               table's cells and whose top lies at or below the bottom of the
//                               block above the table; the table's box is the same with its
//                               caption set to display: none; no other table has a mark. Logs
//                               "table marks: <n> tables, 0 findings", or fails with the findings
//                               and a -failed.png screenshot. The status-bar check is skipped
//   MFBE_SMOKE_ENGINE_KEYS      1 = the browser engine's own keys (feature 007, contracts/shell.md
//                               §3-§5): an edit is typed into the Body view, then every key of
//                               KEY_SETS is pressed as a real X key (xdotool on the display of
//                               MFBE_SMOKE_DISPLAY_FILE; keys injected over CDP never reach the
//                               engine's accelerators) in its state - the focus in the Body view
//                               or Help > About open - and its outcome checked: the page not
//                               replaced (a marker set over CDP survives), the edit kept, no new
//                               top-level window (the developer tools excepted where the set
//                               expects them), the key's own result; a test-hook shell must also
//                               have logged each named decision of the gate
//                               ("shelltest: chrome-command <IDC_…> blocked")
//   MFBE_SMOKE_LOG              the shell's log of this run (stdout and stderr; shell-smoke.sh):
//                               the "shelltest: argv" lines of the restart check, and on every
//                               run the engine's spell-check line (feature 004 US9, FR-081) -
//                               a test-hook shell prints "shelltest: spellcheck engine=off"
//                               once the browser context is initialised; "engine=error <text>"
//                               fails whatever the build, a test-hook shell (it printed its
//                               argv line) without "engine=off" fails too, a shell without test
//                               hooks (no shelltest line at all) is reported
//
// Fallback if a future CEF/Playwright pair regresses: puppeteer-core (`puppeteer.connect({
// browserURL })`) or raw CDP via chrome-remote-interface; both talk to the same endpoint.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');

function fail(message) {
  console.error(`SHELL SMOKE FAILED: ${message}`);
  process.exit(1);
}

const port = Number(process.argv[2]);
if (!Number.isInteger(port) || port <= 0) {
  fail('usage: node tools/shell-smoke.mjs <cdp-port>');
}

// Resolve playwright from the UI workspace (ui/node_modules), not from a global install.
const requireFromUi = createRequire(path.join(root, 'ui', 'package.json'));
let chromium;
try {
  ({ chromium } = requireFromUi('playwright'));
} catch {
  try {
    ({ chromium } = requireFromUi('@playwright/test'));
  } catch {
    fail('playwright is not installed in ui/node_modules (run `npm ci` in ui/)');
  }
}

process.env.PW_CHROMIUM_ATTACH_TO_OTHER = '1';

const expectTitle = process.env.MFBE_SMOKE_EXPECT_TITLE ?? 'mfbe-smoke';
const expectSelector = process.env.MFBE_SMOKE_EXPECT_SELECTOR ?? '#menubar';
const openFile = process.env.MFBE_SMOKE_OPEN_FILE ?? '';
const expectText = process.env.MFBE_SMOKE_EXPECT_TEXT ?? '';
// Feature 009: the title's document part when it is not the opened file's name - a book from a
// ZIP archive shows "book.fb2 (archive.zip)".
const expectDocument = process.env.MFBE_SMOKE_EXPECT_DOCUMENT ?? '';
const checkAbout = process.env.MFBE_SMOKE_ABOUT === '1';
const expectVersion = process.env.MFBE_SMOKE_EXPECT_VERSION ?? '';
const expectBuild = process.env.MFBE_SMOKE_EXPECT_BUILD ?? '';
const settingsFile = process.env.MFBE_SMOKE_SETTINGS_FILE ?? '';
// The hidden status bar is in the settings file within this time (the UI saves the toolbar
// flags with a short delay; the Windows journey allows 30 s).
const settingsBudgetMs = 10_000;
const restartVariant = process.env.MFBE_SMOKE_RESTART ?? '';
const restartMustFail = process.env.MFBE_SMOKE_RESTART_FAIL === '1';
// SC-005: the restarted editor is back with the document within 15 s of the user's Yes.
const restartBudgetMs = 15_000;
const tableLayoutWidth = process.env.MFBE_SMOKE_TABLE_LAYOUT ?? '';
const checkTableMarks = process.env.MFBE_SMOKE_TABLE_MARKS === '1';
const checkClose = process.env.MFBE_SMOKE_CLOSE === '1';
const checkSaveAs = process.env.MFBE_SMOKE_SAVE_AS === '1';
const checkEngineKeys = process.env.MFBE_SMOKE_ENGINE_KEYS === '1';
// MFBE_SMOKE_ENGINE_KEYS_OBSERVE=1: report what the gate logged for each key instead of failing
// on a log that differs from the set's (the outcomes are still checked) - for the audit of
// research R1.4 (the "observed" column of feature 007's T095).
const observeEngineKeys = process.env.MFBE_SMOKE_ENGINE_KEYS_OBSERVE === '1';
const saveAsFolder = process.env.MFBE_SMOKE_SAVE_AS_FOLDER ?? '';
const displayFile = process.env.MFBE_SMOKE_DISPLAY_FILE ?? '';
// FR-017: the close request asks like Exit does - the prompt is there as fast as Exit's.
const closePromptBudgetMs = 2_000;
// After No the editor saves its settings and placement and ends.
const closeExitBudgetMs = 10_000;
const screenshotPath = path.resolve(
  root,
  process.env.MFBE_SMOKE_SCREENSHOT ?? path.join('build', 'shell-smoke.png'),
);
const timeoutMs = Number(process.env.MFBE_SMOKE_TIMEOUT_MS ?? 30_000);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForPage(browser) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const pages = browser.contexts().flatMap((context) => context.pages());
    // Prefer a real document over about:blank / DevTools targets.
    const page =
      pages.find((p) => /^https?:/.test(p.url())) ??
      pages.find((p) => !p.url().startsWith('devtools://')) ??
      pages[0];
    if (page) {
      return page;
    }
    await sleep(250);
  }
  throw new Error(`no page appeared within ${timeoutMs} ms`);
}

// The UI sets document.title to "<file>[*] - Maxima Fiction Book Editor"; the shell mirrors it
// into the window title (CefDisplayHandler::OnTitleChange), so the page title is what the
// window shows.
function titleMatches(title) {
  if (!title.includes(expectTitle)) {
    return false;
  }
  if (openFile) {
    return title.startsWith(`${expectDocument || path.basename(openFile)} - `);
  }
  return true;
}

async function waitForTitle(page) {
  const deadline = Date.now() + timeoutMs;
  let title = '';
  while (Date.now() < deadline) {
    title = await page.title();
    if (titleMatches(title)) {
      return title;
    }
    await sleep(250);
  }
  const wanted = openFile
    ? `"${expectDocument || path.basename(openFile)} - ${expectTitle}"`
    : `a title containing "${expectTitle}"`;
  throw new Error(`expected ${wanted} but got "${title}" (url ${page.url()})`);
}

// Help > About (T137): opened only when the real UI's Help menu exists; the dialog itself may
// be absent in an older bundle, which is reported rather than failed.
async function checkAboutDialog(page) {
  const helpMenu = page.locator('[data-testid="menu-help"]');
  if ((await helpMenu.count()) === 0) {
    console.log('about:         Help menu not present (stub page) - skipped');
    return;
  }
  await helpMenu.click();
  const aboutItem = page.locator('[data-testid="menu-help-about"]');
  try {
    await aboutItem.waitFor({ state: 'visible', timeout: 5_000 });
  } catch {
    console.log('about:         Help > About entry not found - skipped');
    await page.keyboard.press('Escape');
    return;
  }
  await aboutItem.click();
  const dialog = page.locator('[data-testid="dialog-about"]');
  try {
    await dialog.waitFor({ state: 'visible', timeout: 10_000 });
  } catch {
    console.log('about:         [data-testid="dialog-about"] did not appear - skipped');
    await page.keyboard.press('Escape');
    return;
  }
  const text = (await dialog.innerText()).replace(/\s+/g, ' ').trim();
  if (!text.includes(expectTitle)) {
    throw new Error(`About dialog does not mention "${expectTitle}": ${text.slice(0, 200)}`);
  }
  if (expectVersion || expectBuild) {
    await checkAboutVersion(page);
  }
  const shotPath = screenshotPath.replace(/\.png$/, '-about.png');
  await page.screenshot({ path: shotPath });
  console.log(`about:         dialog shown (${text.slice(0, 80)}...) screenshot ${shotPath}`);
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden', timeout: 5_000 }).catch(() => {});
}

// About shows the version label and the build id the shell's --version printed (feature 006,
// FR-055): about-version contains the label, about-build equals the build id. Until the core's
// app.info arrives the dialog shows the bundle's version and no build, so both are awaited.
async function checkAboutVersion(page) {
  if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/.test(expectVersion)) {
    throw new Error(`"${expectVersion}" is not a version label (<n>.<n>.<n>[-<pre-release>])`);
  }
  const hash = expectBuild.startsWith(`${expectVersion}+`)
    ? expectBuild.slice(expectVersion.length + 1)
    : '';
  if (!/^([0-9a-f]{10}|unknown)$/.test(hash)) {
    throw new Error(`the build id "${expectBuild}" is not "${expectVersion}+<hash>"`);
  }
  const versionCell = page.locator('[data-testid="about-version"]');
  const buildCell = page.locator('[data-testid="about-build"]');
  const deadline = Date.now() + 10_000;
  let shownVersion = '';
  let shownBuild = '';
  while (Date.now() < deadline) {
    shownVersion = (await versionCell.innerText()).trim();
    shownBuild = (await buildCell.innerText()).trim();
    if (shownVersion.includes(expectVersion) && shownBuild === expectBuild) {
      console.log(`about version: "${shownVersion}", build ${shownBuild}`);
      return;
    }
    await sleep(250);
  }
  throw new Error(
    `About shows "${shownVersion}" and the build "${shownBuild}"; expected the version ` +
      `${expectVersion} and the build ${expectBuild}`,
  );
}

/* ---------------------------------------------------------------------------------------- */
/* The remembered position (feature 004 US8)                                                 */
/* ---------------------------------------------------------------------------------------- */

// The offset the caret is moved to inside the chosen paragraph (its first characters).
const caretOffset = 4;

// Puts the Body caret into the second paragraph of the first section, `caretOffset` characters
// in (Home, then ArrowRight x4 - the keys the user would press), and returns the structural
// path the status bar shows for it, e.g. "body[1]/section[1]/p[2]".
async function placeCaret(page) {
  const paragraph = page
    .locator('[data-testid="body-editor"] .fb-body > .fb-section > p.fb-p')
    .nth(1);
  await paragraph.waitFor({ state: 'visible', timeout: timeoutMs });
  await paragraph.click({ position: { x: 8, y: 8 } });
  await page.keyboard.press('Home');
  for (let i = 0; i < caretOffset; i += 1) {
    await page.keyboard.press('ArrowRight');
  }
  const statusPath = page.locator('[data-testid="status-path"]');
  await waitUntil(
    'a paragraph path in the status bar',
    async () => /^body\[\d+\](\/[a-z-]+\[\d+\])*\/p\[\d+\]$/.test((await statusPath.innerText()).trim()),
    timeoutMs,
  );
  const shown = (await statusPath.innerText()).trim();
  const offset = await domCaretOffset(page);
  if (offset !== caretOffset) {
    throw new Error(`the caret is at offset ${offset} of ${shown}, expected ${caretOffset}`);
  }
  console.log(`position:      caret placed at ${shown}:${offset}`);
  return shown;
}

// The DOM selection's offset inside its text node (the model offset of a plain paragraph).
function domCaretOffset(page) {
  return page.evaluate(() => {
    const selection = document.getSelection();
    return selection && selection.rangeCount > 0 ? selection.getRangeAt(0).startOffset : -1;
  });
}

// The remembered position of `file` in positions.json beside the settings file, or null.
function storedPosition(file) {
  if (!settingsFile) {
    throw new Error('the positions record needs MFBE_SMOKE_SETTINGS_FILE (set by shell-smoke.sh)');
  }
  const positionsFile = path.join(path.dirname(settingsFile), 'positions.json');
  if (!fs.existsSync(positionsFile)) {
    return null;
  }
  const parsed = JSON.parse(fs.readFileSync(positionsFile, 'utf8'));
  const item = (parsed.items ?? []).find((entry) => entry.path === file);
  return item ? item.position : null;
}

// Asserts that the Body caret of `page` is at `expected` ({path, offset}) and that its paragraph
// is inside the window (the status bar path, the DOM selection, the bounding box).
async function expectCaretRestored(page, expected, what) {
  const statusPath = page.locator('[data-testid="status-path"]');
  await waitUntil(
    `the status bar path ${expected.path} ${what}`,
    async () => (await statusPath.innerText()).trim() === expected.path,
    timeoutMs,
  );
  await waitUntil(
    `the caret offset ${expected.offset} ${what}`,
    async () => (await domCaretOffset(page)) === expected.offset,
    timeoutMs,
  );
  const visible = await page.evaluate(() => {
    const selection = document.getSelection();
    if (!selection || selection.rangeCount === 0) return false;
    let node = selection.getRangeAt(0).startContainer;
    const element = node.nodeType === 1 ? node : node.parentElement;
    const rect = element.getBoundingClientRect();
    return rect.bottom > 0 && rect.top < window.innerHeight;
  });
  if (!visible) {
    throw new Error(`the restored caret's paragraph is not inside the window ${what}`);
  }
  console.log(`position:      caret restored at ${expected.path}:${expected.offset} ${what}`);
}

/* ---------------------------------------------------------------------------------------- */
/* Restart of the editor by itself (feature 003 US3)                                        */
/* ---------------------------------------------------------------------------------------- */

// A JSON-RPC call to the in-process core over its WebSocket (the page URL carries the token):
// app.info tells the process id of the editor, which the shell and the core share.
async function coreRpc(pageUrl, method, params) {
  const url = new URL(pageUrl);
  const token = url.searchParams.get('token');
  if (!token) {
    throw new Error(`the page URL has no token: ${pageUrl}`);
  }
  const socket = new WebSocket(`ws://${url.host}/rpc?token=${encodeURIComponent(token)}`);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', () => reject(new Error(`cannot connect to the core at ${url.host}`)), {
      once: true,
    });
  });
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${method}: no answer in ${timeoutMs} ms`)), timeoutMs);
      socket.addEventListener('message', (event) => {
        const message = JSON.parse(String(event.data));
        if (message.id !== 1) {
          return;
        }
        clearTimeout(timer);
        if (message.error) {
          reject(new Error(`${method}: ${message.error.message} (${message.error.code})`));
        } else {
          resolve(message.result);
        }
      });
      socket.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) }));
    });
  } finally {
    socket.close();
  }
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

// The argument lists (argv[1..]) of every editor started during this run, in start order, as
// the test-hook shell prints them to its log ("shelltest: argv [...]"; shell-smoke.sh passes
// the log's path in MFBE_SMOKE_LOG). Chromium rewrites /proc/<pid>/cmdline, so the process
// itself is the only faithful source.
function startedArgvs() {
  const log = process.env.MFBE_SMOKE_LOG;
  if (!log) {
    return [];
  }
  const lines = fs.readFileSync(log, 'utf8').split('\n');
  const argvs = [];
  for (const line of lines) {
    const match = /^shelltest: argv (\[.*\])$/.exec(line);
    if (match) {
      argvs.push(JSON.parse(match[1]));
    }
  }
  return argvs;
}

// The browser engine's own spell checking is off (feature 004 US9, FR-081; contracts/shell.md
// §1): the shell sets browser.enable_spellchecking=false when the browser context is
// initialised - before the window - and a test-hook build prints "shelltest: spellcheck
// engine=off" ("engine=error <text>" when CEF refused the preference). Read from the shell's
// log (MFBE_SMOKE_LOG) once the page is up; the line precedes the window, so it is there by
// then. Throws on "engine=error" whatever the build and on a test-hook shell (it printed its
// "shelltest: argv" line) without "engine=off"; reports a shell without test hooks, which prints
// no shelltest line at all (the release presets, the AppImage).
function checkSpellcheckEngine() {
  const log = process.env.MFBE_SMOKE_LOG;
  if (!log || !fs.existsSync(log)) {
    console.log('engine spell: not checked (no MFBE_SMOKE_LOG)');
    return;
  }
  const lines = fs.readFileSync(log, 'utf8').split('\n');
  const engine = lines.filter((line) => line.startsWith('shelltest: spellcheck engine='));
  const error = engine.find((line) => line.startsWith('shelltest: spellcheck engine=error'));
  if (error) {
    throw new Error(`the shell could not switch the engine's spell checking off: ${error}`);
  }
  const off = engine.includes('shelltest: spellcheck engine=off');
  const testHooks = lines.some((line) => line.startsWith('shelltest: argv '));
  if (testHooks && !off) {
    throw new Error('a test-hook shell did not report "shelltest: spellcheck engine=off"');
  }
  console.log(
    off
      ? 'engine spell:  off (shelltest: spellcheck engine=off)'
      : 'engine spell:  no shelltest line (a shell without test hooks); the page attributes are the e2e journey\'s check',
  );
}

// Position and size of the window as the page sees them (the client area, below the window
// manager's title bar), plus whether it fills the work area: as wide as the area, starting at
// its left edge and reaching its bottom edge - a maximised window under a decorating window
// manager (openbox) keeps a title bar above the client area.
async function windowState(page) {
  return page.evaluate(() => {
    const left = window.screen.availLeft ?? 0;
    const top = window.screen.availTop ?? 0;
    return {
      x: window.screenX,
      y: window.screenY,
      width: window.outerWidth,
      height: window.outerHeight,
      maximized:
        window.screenX <= left + 2 &&
        window.outerWidth >= window.screen.availWidth - 2 &&
        window.screenY + window.outerHeight >= top + window.screen.availHeight - 2,
    };
  });
}

function formatState(state) {
  return `${state.x},${state.y},${state.width},${state.height}${state.maximized ? ',max' : ''}`;
}

async function waitUntil(what, condition, budgetMs) {
  const deadline = Date.now() + budgetMs;
  while (Date.now() < deadline) {
    if (await condition()) {
      return;
    }
    await sleep(100);
  }
  throw new Error(`${what} did not happen within ${budgetMs} ms`);
}

// Switches the interface language in Settings - to Ukrainian, or to Russian when the interface
// is Ukrainian already (the runs of one smoke share their settings) - and answers Yes to
// "Restart now?". Returns the language chosen and the time of the Yes click.
async function askForRestart(page) {
  const current = await page.evaluate(() => document.documentElement.lang);
  const language = current === 'uk' ? 'ru' : 'uk';
  await page.locator('[data-testid="menu-tools"]').click();
  const item = page.locator('[data-testid="menu-tools-settings"]');
  await item.waitFor({ state: 'visible', timeout: timeoutMs });
  await item.click();
  const settings = page.locator('[data-testid="dialog-settings"]');
  await settings.waitFor({ state: 'visible', timeout: timeoutMs });
  console.log(`restart:       Settings open (interface "${current}", choosing "${language}")`);
  await settings.locator('[data-testid="settings-view-language"]').selectOption(language);
  await settings.locator('[data-testid="dialog-settings-button-ok"]').click();
  const prompt = page.locator('[data-testid="dialog-restart-prompt"]');
  await prompt.waitFor({ state: 'visible', timeout: timeoutMs });
  console.log('restart:       "Restart now?" shown');
  const yes = prompt.locator('[data-testid="dialog-restart-prompt-button-yes"]');
  await yes.waitFor({ state: 'visible', timeout: timeoutMs });
  const asked = Date.now();
  await yes.click();
  return { language, asked };
}

// Connects to the CDP port again once a new browser process answers there.
async function reconnect(deadline) {
  let lastError = 'no attempt';
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (response.ok) {
        return await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: timeoutMs });
      }
      lastError = `HTTP ${response.status}`;
    } catch (error) {
      lastError = error?.message ?? String(error);
    }
    await sleep(200);
  }
  throw new Error(`the restarted editor's CDP endpoint did not come back (${lastError})`);
}

async function checkRestart(page) {
  const oldPid = (await coreRpc(page.url(), 'app.info')).pid;
  if (!Number.isInteger(oldPid) || oldPid <= 0 || !processAlive(oldPid)) {
    throw new Error(`app.info.pid ${oldPid} is not a running process`);
  }
  const before = await windowState(page);
  const startedBefore = startedArgvs();
  const oldArgv = startedBefore.at(-1) ?? [];
  console.log(`restart:       editor pid ${oldPid}, window ${formatState(before)}`);
  console.log(`restart:       argv ${JSON.stringify(oldArgv)}`);
  if (restartVariant === 'max' && !before.maximized) {
    throw new Error(`the window should be maximised before the restart, got ${formatState(before)}`);
  }
  if (restartVariant === 'normal' && before.maximized) {
    throw new Error(`the window should not be maximised before the restart, got ${formatState(before)}`);
  }

  // The Body caret in a known paragraph: the restart must remember it (feature 004 US8).
  const caretPath = await placeCaret(page);

  const { language, asked } = await askForRestart(page);

  if (restartMustFail) {
    // The shell could not start the new instance: the page says so and everything stays.
    const failed = page.locator('[data-testid="dialog-restart-failed"]');
    await failed.waitFor({ state: 'visible', timeout: timeoutMs });
    const text = (await failed.innerText()).replace(/\s+/g, ' ').trim();
    console.log(`restart:       failure reported: "${text.slice(0, 160)}"`);
    if (!/nonexistent|No such file|не вдалося|not be restarted/i.test(text)) {
      throw new Error(`the failure message does not name the reason: ${text}`);
    }
    await failed.locator('[data-testid="dialog-restart-failed-button-ok"]').click();
    await failed.waitFor({ state: 'hidden', timeout: timeoutMs });
    await sleep(1000);
    if (!processAlive(oldPid)) {
      throw new Error(`the editor (pid ${oldPid}) exited although the restart failed`);
    }
    const again = await coreRpc(page.url(), 'app.info');
    if (again.pid !== oldPid) {
      throw new Error(`a different editor answers after the failed restart: pid ${again.pid}`);
    }
    await page.screenshot({ path: screenshotPath });
    console.log(`restart:       the editor (pid ${oldPid}) is still running; screenshot ${screenshotPath}`);
    return;
  }

  // The old process exits, a new one comes up on the same CDP port with the book open.
  const deadline = asked + restartBudgetMs;
  await waitUntil(`the exit of pid ${oldPid}`, () => !processAlive(oldPid), restartBudgetMs);
  console.log(`restart:       pid ${oldPid} exited after ${Date.now() - asked} ms`);
  const restarted = await reconnect(deadline + timeoutMs);
  try {
    const newPage = await waitForPage(restarted);
    await newPage.waitForLoadState('domcontentloaded', { timeout: timeoutMs });
    await waitForTitle(newPage);
    const ready = Date.now() - asked;
    console.log(`restart:       the book is open again after ${ready} ms`);
    if (ready > restartBudgetMs) {
      throw new Error(`the restart took ${ready} ms, more than the ${restartBudgetMs} ms of SC-005`);
    }
    const info = await coreRpc(newPage.url(), 'app.info');
    const newPid = info.pid;
    if (newPid === oldPid || !processAlive(newPid)) {
      throw new Error(`the restarted editor has pid ${newPid} (old ${oldPid})`);
    }
    // The argument list of the new instance: written to the log by a test-hook shell only
    // (MFBE_SHELL_TEST_HOOKS; the release shell of the CI app job prints none - its restart
    // is then judged by what the new instance shows: the book, the language, the window, the
    // caret).
    const startedAfter = startedArgvs();
    if (startedBefore.length === 0) {
      console.log(`restart:       new pid ${newPid} (no "shelltest: argv" lines: a shell without test hooks, argv not checked)`);
    } else {
      if (startedAfter.length !== startedBefore.length + 1) {
        throw new Error(
          `expected one more editor start in the log, found ${startedAfter.length - startedBefore.length}`,
        );
      }
      const argv = startedAfter.at(-1);
      console.log(`restart:       new pid ${newPid}, argv ${JSON.stringify(argv)}`);
      const waitIndex = argv.indexOf('--wait-for-exit');
      if (waitIndex < 0 || argv[waitIndex + 1] !== String(oldPid)) {
        throw new Error(`the new instance was not told to wait for pid ${oldPid}`);
      }
      const geometryIndex = argv.indexOf('--window-geometry');
      if (geometryIndex < 0 || !/^-?\d+,-?\d+,\d+,\d+(,max)?$/.test(argv[geometryIndex + 1] ?? '')) {
        throw new Error('the new instance got no --window-geometry');
      }
      const geometry = argv[geometryIndex + 1];
      if ((restartVariant === 'max') !== geometry.endsWith(',max')) {
        throw new Error(`--window-geometry ${geometry} does not match the ${restartVariant} window`);
      }
      if (argv.at(-1) !== openFile) {
        throw new Error(`the new instance was not given the book ${openFile} as FILE`);
      }
      if (argv.some((arg) => arg === '--lang' || arg.startsWith('--lang=') || arg === '--new')) {
        throw new Error('--lang / --new must not be carried over');
      }
      // The start-up options of the old instance (the debugging port, the sandbox choice) stay;
      // its own --window-geometry and FILE were replaced.
      for (const kept of oldArgv) {
        if (
          (kept.startsWith('--remote-debugging-port') ||
            kept === '--no-sandbox' ||
            kept.startsWith('--ozone-platform')) &&
          !argv.includes(kept)
        ) {
          throw new Error(`${kept} was not carried over`);
        }
      }
    }
    const lang = await newPage.evaluate(() => document.documentElement.lang);
    if (lang !== language) {
      throw new Error(`the restarted interface is "${lang}", not the chosen "${language}"`);
    }
    console.log(`restart:       interface language "${lang}" as chosen`);
    const after = await windowState(newPage);
    console.log(`restart:       window ${formatState(after)} (was ${formatState(before)})`);
    if (restartVariant === 'max') {
      if (!after.maximized) {
        throw new Error(`the restarted window is not maximised: ${formatState(after)}`);
      }
    } else {
      for (const key of ['x', 'y', 'width', 'height']) {
        if (Math.abs(after[key] - before[key]) > 2) {
          throw new Error(`window ${key} moved from ${before[key]} to ${after[key]}`);
        }
      }
    }
    const bookShown = await newPage.locator('[data-testid="body-editor"]').innerText();
    if (bookShown.trim().length === 0) {
      throw new Error('the Body view is empty after the restart');
    }
    // The position remembered before the restart was recorded and is back in the new instance.
    const remembered = storedPosition(openFile);
    if (!remembered || remembered.path !== caretPath || remembered.offset !== caretOffset) {
      throw new Error(
        `positions.json does not hold ${caretPath}:${caretOffset} for the book (got ${JSON.stringify(remembered)})`,
      );
    }
    await expectCaretRestored(newPage, { path: caretPath, offset: caretOffset }, 'after the restart');
    await newPage.screenshot({ path: screenshotPath });
    console.log(`restart:       OK (${restartVariant}); screenshot ${screenshotPath}`);
  } finally {
    await restarted.close().catch(() => {});
  }
}

/* ---------------------------------------------------------------------------------------- */
/* The window's close button runs the Exit flow (feature 003 FR-017)                         */
/* ---------------------------------------------------------------------------------------- */

// The X display the shell runs on, as shell-smoke.sh's launcher recorded it.
function shellDisplayEnv() {
  if (!displayFile) {
    throw new Error('this scenario needs MFBE_SMOKE_DISPLAY_FILE (set by shell-smoke.sh)');
  }
  const env = { ...process.env };
  for (const line of fs.readFileSync(displayFile, 'utf8').split('\n')) {
    const match = /^(DISPLAY|XAUTHORITY)=(.*)$/.exec(line);
    if (match && match[2]) {
      env[match[1]] = match[2];
    }
  }
  if (!env.DISPLAY) {
    throw new Error(`${displayFile} names no DISPLAY`);
  }
  return env;
}

// Asks the window manager to close the editor's window, as the title-bar button does: the
// window is activated and Alt+F4 pressed (openbox's default binding sends WM_DELETE_WINDOW).
function requestWindowClose(env) {
  const xdotool = (...args) =>
    execFileSync('xdotool', args, { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const ids = xdotool('search', '--onlyvisible', '--name', expectTitle).split(/\s+/).filter(Boolean);
  if (ids.length === 0) {
    throw new Error(`no visible window titled "${expectTitle}" on ${env.DISPLAY}`);
  }
  xdotool('windowactivate', '--sync', ids[0]);
  xdotool('key', '--clearmodifiers', 'alt+F4');
  return ids[0];
}

async function checkWindowClose(page) {
  const env = shellDisplayEnv();
  const pid = (await coreRpc(page.url(), 'app.info')).pid;
  if (!Number.isInteger(pid) || pid <= 0 || !processAlive(pid)) {
    throw new Error(`app.info.pid ${pid} is not a running process`);
  }
  const prompt = page.locator('[data-testid="dialog-save-changes"]');

  // Modify the document: the title carries the marker.
  await page.locator('[data-testid="body-editor"] p').first().click();
  await page.keyboard.type('Changed before closing ');
  await waitUntil('the modified marker in the title', async () => (await page.title()).includes('*'), timeoutMs);
  console.log(`close:         document modified ("${await page.title()}"), editor pid ${pid}`);

  // The close button with a modified document: the save prompt, the window stays.
  const first = Date.now();
  const windowId = requestWindowClose(env);
  await prompt.waitFor({ state: 'visible', timeout: closePromptBudgetMs });
  console.log(`close:         window ${windowId} asked to close: "Save changes?" after ${Date.now() - first} ms`);
  if (!processAlive(pid)) {
    throw new Error('the editor exited although the save prompt was up');
  }

  // Cancel: the editor stays open, the document stays modified.
  await prompt.locator('[data-testid="dialog-save-changes-button-cancel"]').click();
  await prompt.waitFor({ state: 'hidden', timeout: timeoutMs });
  await sleep(1000);
  if (!processAlive(pid)) {
    throw new Error('the editor exited although Cancel was chosen');
  }
  if (!(await page.title()).includes('*')) {
    throw new Error('the document lost its modified marker after Cancel');
  }
  console.log('close:         Cancel keeps the editor open and the document modified');

  // The Body caret in a known paragraph: the close request must remember it (feature 004 US8).
  const caretPath = await placeCaret(page);
  if (storedPosition(openFile) !== null) {
    throw new Error('positions.json already holds a position for the book before the close');
  }

  // The close button again, right after Cancel: asked again (no dead time), No closes.
  const second = Date.now();
  requestWindowClose(env);
  await prompt.waitFor({ state: 'visible', timeout: closePromptBudgetMs });
  console.log(`close:         asked again after ${Date.now() - second} ms`);
  await prompt.locator('[data-testid="dialog-save-changes-button-no"]').click();
  await waitUntil(`the exit of pid ${pid}`, () => !processAlive(pid), closeExitBudgetMs);
  console.log(`close:         No: the editor (pid ${pid}) exited after ${Date.now() - second} ms`);

  // positions.json beside the settings file records the caret of the document that was left.
  const remembered = storedPosition(openFile);
  if (!remembered || remembered.path !== caretPath || remembered.offset !== caretOffset) {
    throw new Error(
      `positions.json does not hold ${caretPath}:${caretOffset} for the book (got ${JSON.stringify(remembered)})`,
    );
  }
  console.log(`close:         positions.json remembers ${caretPath}:${caretOffset} for the book`);
}

/* ---------------------------------------------------------------------------------------- */
/* The browser engine's own keys (feature 007, contracts/shell.md §3-§5)                     */
/* ---------------------------------------------------------------------------------------- */

const ENGINE_EDIT = 'ENGINE-KEYS-EDIT';
/** How long a key may take to show its effect (a window, a reload, a save). */
const engineKeySettleMs = 1500;

/**
 * The key sets of feature 007, filled by its stories (US1 `save`; US2 `reload`, `navigate`,
 * `close`; US5 `windows`, `dialogs`, `devtools`, `kept`). Each entry:
 * - `keys`: an xdotool chord ("ctrl+s") or `{ button: 8 }` for a mouse button;
 * - `state`: 'body' (the focus in the Body view) or 'modal' (Help > About open);
 * - `logs`: the gate's decisions a test-hook shell must print ("IDC_SAVE_PAGE blocked");
 * - `outcome`: 'kept' (the page, the edit and the windows stay), 'saved' (the book file is
 *   rewritten and the modified marker goes), 'devtools' (exactly one new "DevTools" window -
 *   this run is a developer run - closed again), or a function `async (ctx) => description`
 *   for a check of its own, called after the key with the context of checkEngineKeys.
 */
const KEY_SETS = {
  // US1 (FR-001): Ctrl+S saves the book where Save is available, and never offers to save the
  // editor's page - with a modal dialog open the engine's Save page is refused by the gate.
  save: [
    { keys: 'ctrl+s', state: 'body', logs: [], outcome: 'saved' },
    { keys: 'ctrl+s', state: 'modal', logs: ['IDC_SAVE_PAGE blocked'], outcome: 'kept' },
  ],
  // US2 (FR-002 to FR-004): no key reloads the editor's page. In the Body view F5 and Ctrl+F5
  // keep their editor meanings (Fast Mode, the Document Tree), as in FictionBook Editor, and
  // Shift+F5 opens Preview (feature 011, D44); the engine's own reload stays blocked.
  reload: [
    { keys: 'ctrl+r', state: 'body', logs: ['IDC_RELOAD blocked'], outcome: 'kept' },
    { keys: 'ctrl+r', state: 'modal', logs: ['IDC_RELOAD blocked'], outcome: 'kept' },
    { keys: 'F5', state: 'body', logs: [], outcome: (ctx) => toggled(ctx, 'F5', 'Fast Mode', fastModeOn) },
    { keys: 'F5', state: 'modal', logs: ['IDC_RELOAD blocked'], outcome: 'kept' },
    {
      keys: 'shift+F5',
      state: 'body',
      logs: ['IDC_RELOAD_BYPASSING_CACHE blocked'],
      outcome: (ctx) => openedAndClosed(ctx, 'shift+F5', 'Preview', previewShown),
    },
    { keys: 'shift+F5', state: 'modal', logs: ['IDC_RELOAD_BYPASSING_CACHE blocked'], outcome: 'kept' },
    { keys: 'ctrl+F5', state: 'body', logs: [], outcome: (ctx) => toggled(ctx, 'ctrl+F5', 'the Document Tree', treeShown) },
    { keys: 'ctrl+F5', state: 'modal', logs: ['IDC_RELOAD_BYPASSING_CACHE blocked'], outcome: 'kept' },
    { keys: 'ctrl+shift+r', state: 'body', logs: ['IDC_RELOAD_BYPASSING_CACHE blocked'], outcome: 'kept' },
    { keys: 'ctrl+shift+r', state: 'modal', logs: ['IDC_RELOAD_BYPASSING_CACHE blocked'], outcome: 'kept' },
  ],
  // US2: no key or mouse button navigates away from it. On Linux the engine turns none of these
  // into a command here (observed on 2026-10-31 for feature 007's T033: no gate line); if a
  // build ever does, the gate blocks it (IDC_BACK, IDC_FORWARD, IDC_HOME) and the navigation
  // guard refuses the navigation - the outcome is the check.
  navigate: [
    { keys: 'alt+Left', state: 'body', logs: [], outcome: 'kept' },
    { keys: 'alt+Left', state: 'modal', logs: [], outcome: 'kept' },
    { keys: 'alt+Right', state: 'body', logs: [], outcome: 'kept' },
    { keys: 'alt+Right', state: 'modal', logs: [], outcome: 'kept' },
    { keys: 'alt+Home', state: 'body', logs: [], outcome: 'kept' },
    { keys: 'alt+Home', state: 'modal', logs: [], outcome: 'kept' },
    { keys: { button: 8 }, state: 'body', logs: [], outcome: 'kept' },
    { keys: { button: 8 }, state: 'modal', logs: [], outcome: 'kept' },
    { keys: { button: 9 }, state: 'body', logs: [], outcome: 'kept' },
    { keys: { button: 9 }, state: 'modal', logs: [], outcome: 'kept' },
  ],
  // US2 (FR-005): no key closes the window or ends the editor around the close question. In
  // the Body view Ctrl+W is the editor's own command (a footnote, where one can be added; where
  // none can, the engine's Close tab reaches the gate). Ctrl+Shift+Q reaches no command here
  // (observed on 2026-10-31); the gate blocks IDC_EXIT if it ever does.
  close: [
    { keys: 'ctrl+w', state: 'body', logs: [], outcome: 'kept' },
    { keys: 'ctrl+w', state: 'modal', logs: ['IDC_CLOSE_TAB blocked'], outcome: 'kept' },
    { keys: 'ctrl+F4', state: 'body', logs: ['IDC_CLOSE_TAB blocked'], outcome: 'kept' },
    { keys: 'ctrl+F4', state: 'modal', logs: ['IDC_CLOSE_TAB blocked'], outcome: 'kept' },
    { keys: 'ctrl+shift+w', state: 'body', logs: ['IDC_CLOSE_WINDOW blocked'], outcome: 'kept' },
    { keys: 'ctrl+shift+w', state: 'modal', logs: ['IDC_CLOSE_WINDOW blocked'], outcome: 'kept' },
    { keys: 'ctrl+shift+q', state: 'body', logs: [], outcome: 'kept' },
    { keys: 'ctrl+shift+q', state: 'modal', logs: [], outcome: 'kept' },
  ],
  // US5 (FR-002): no key opens a window of the engine - a new window or tab, an incognito
  // window, history, downloads, bookmarks, the clearing of browsing data, the task manager.
  // With a modal dialog open the editor's own hotkeys are off, so each key reaches the engine.
  // Ctrl+D (bookmark) and Shift+Esc (task manager) reach no command on Linux (observed on
  // 2026-10-31, T095); the gate blocks every command it does not allow, should a build map them.
  windows: [
    { keys: 'ctrl+n', state: 'modal', logs: ['IDC_NEW_WINDOW blocked'], outcome: 'kept' },
    { keys: 'ctrl+t', state: 'modal', logs: ['IDC_NEW_TAB blocked'], outcome: 'kept' },
    { keys: 'ctrl+shift+n', state: 'modal', logs: ['IDC_NEW_INCOGNITO_WINDOW blocked'], outcome: 'kept' },
    { keys: 'ctrl+h', state: 'modal', logs: ['IDC_SHOW_HISTORY blocked'], outcome: 'kept' },
    { keys: 'ctrl+j', state: 'modal', logs: ['IDC_SHOW_DOWNLOADS blocked'], outcome: 'kept' },
    { keys: 'ctrl+d', state: 'modal', logs: [], outcome: 'kept' },
    { keys: 'ctrl+shift+o', state: 'modal', logs: ['IDC_SHOW_BOOKMARK_MANAGER blocked'], outcome: 'kept' },
    { keys: 'ctrl+shift+Delete', state: 'modal', logs: ['IDC_CLEAR_BROWSING_DATA blocked'], outcome: 'kept' },
    { keys: 'shift+Escape', state: 'modal', logs: [], outcome: 'kept' },
  ],
  // US5 (FR-006, FR-007): no print dialog, find bar or caret browsing of the engine. With a modal
  // dialog open the gate refuses them; in the Body view the same keys are the editor's Add >
  // Poem, Find and spell check (FictionBook Editor's keys), which run.
  dialogs: [
    { keys: 'ctrl+p', state: 'modal', logs: ['IDC_PRINT blocked'], outcome: 'kept' },
    { keys: 'ctrl+f', state: 'modal', logs: ['IDC_FIND blocked'], outcome: 'kept' },
    { keys: 'F7', state: 'modal', logs: ['IDC_CARET_BROWSING_TOGGLE blocked'], outcome: 'kept' },
    { keys: 'ctrl+p', state: 'body', logs: [], outcome: (ctx) => poemAdded(ctx) },
    { keys: 'ctrl+f', state: 'body', logs: [], outcome: (ctx) => editorDialog(ctx, 'ctrl+f', 'Find', 'dialog-find') },
    { keys: 'F7', state: 'body', logs: [], outcome: (ctx) => editorDialog(ctx, 'F7', 'spell check', 'dialog-spelling') },
  ],
  // US5 (FR-009): the engine functions the editor keeps - zoom and full screen.
  kept: [
    { keys: 'ctrl+equal', state: 'body', logs: ['IDC_ZOOM_PLUS allowed'], outcome: (ctx) => zoomed(ctx, 'ctrl+=', true) },
    { keys: 'ctrl+0', state: 'body', logs: ['IDC_ZOOM_NORMAL allowed'], outcome: (ctx) => zoomed(ctx, 'ctrl+0', false) },
    { keys: 'F11', state: 'body', logs: ['IDC_FULLSCREEN allowed'], outcome: (ctx) => fullScreen(ctx, 'F11', true) },
    { keys: 'F11', state: 'body', logs: ['IDC_FULLSCREEN allowed'], outcome: (ctx) => fullScreen(ctx, 'F11 again', false) },
  ],
  // US5 (FR-008): in a developer run (this one has the debugging port) F12 opens the engine's
  // DevTools; the run without the port (MFBE_SMOKE_NONDEV_BIN, shell-smoke.sh) checks that no
  // DevTools key opens anything there.
  devtools: [{ keys: 'F12', state: 'body', logs: ['IDC_DEV_TOOLS_TOGGLE allowed'], outcome: 'devtools' }],
  // US5 (FR-002): a link asked for in a new tab or window - middle-click, Ctrl+click,
  // Shift+click - opens no engine window. In the Body view the book's external link is edited
  // text, which the engine never follows (on Linux a middle-click there pastes the selection, as
  // in every text field); on a link of the interface the engine of CEF 150 in Chrome style asks
  // for nothing either (no OnOpenURLFromTab, no OnBeforePopup; observed 2026-10-31 with real X
  // clicks that reach the link). The interface opens its links in the system browser itself
  // (ExternalLink, app.openUrl), which a smoke run must not start. Since feature 009 (FR-037)
  // Ctrl+click on the book's web link follows it the same way: the address goes to the system
  // browser through the core, here to shell-smoke.sh's stand-in xdg-open, which opens nothing.
  links: [
    { keys: { link: 'middle', where: 'body' }, state: 'body', logs: [], outcome: 'kept' },
    { keys: { link: 'Control', where: 'body' }, state: 'body', logs: [], outcome: (ctx) => linkHandedOver(ctx) },
    { keys: { link: 'Shift', where: 'body' }, state: 'body', logs: [], outcome: 'kept' },
    { keys: { link: 'middle', where: 'about' }, state: 'modal', logs: [], outcome: 'kept' },
  ],
  // US5 (FR-002): window.open from a real click - the call the version check's Yes button made
  // before feature 007 - opens no engine window. The engine of CEF 150 in Chrome style asks for
  // nothing either (no OnBeforePopup, so no system browser; observed 2026-10-31), which is why
  // the interface opens every web page through the editor (app.openUrl) instead. Only in a
  // test-hook shell: should an engine ask after all, OnBeforePopup's OpenExternal would start
  // the browser of a shell without hooks; a test-hook shell logs it and opens nothing.
  popups: [{ keys: { popup: 'window.open' }, state: 'body', logs: [], outcome: (ctx) => popupProbe(ctx), hooksOnly: true }],
};

/** The address of the popup probe (popups set): never fetched, a test-hook shell opens nothing. */
const POPUP_URL = 'https://example.org/mfbe-smoke-popup';

// A probe button, laid over the page, whose click calls window.open as the version check did;
// a real X click on it gives the call the user gesture of a real click. The click marks the page,
// so the outcome knows the call was made.
async function clickPopupProbe(ctx) {
  const point = await ctx.page.evaluate((url) => {
    const button = document.createElement('button');
    button.textContent = 'popup probe';
    button.style.cssText = 'position:fixed;right:40px;bottom:80px;width:160px;height:40px;z-index:2147483647';
    button.addEventListener('click', () => {
      window.__mfbePopupProbe = 'clicked';
      window.open(url, '_blank', 'noopener');
      button.remove();
    });
    document.body.appendChild(button);
    const rect = button.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, ratio: window.devicePixelRatio };
  }, POPUP_URL);
  xdotool(ctx.env, 'windowactivate', '--sync', ctx.window);
  xdotool(ctx.env, 'mousemove', '--window', ctx.window, String(Math.round(point.x * point.ratio)), String(Math.round(point.y * point.ratio)));
  xdotool(ctx.env, 'click', '1');
}

// The probe's click reached the page and called window.open; no engine window opened (checked by
// the runner before this). What the engine asked the shell for is reported: nothing, with CEF 150.
async function popupProbe(ctx) {
  if ((await ctx.page.evaluate(() => window.__mfbePopupProbe)) !== 'clicked') {
    throw new Error('window.open: the probe button did not get the click');
  }
  const asked = ctx.shelltestLines().slice(ctx.linesBefore).filter((l) => / (before-popup|open-url-from-tab|open-external) /.test(`${l} `));
  return asked.length === 0
    ? 'window.open was called; the engine asked for nothing: no window, no system browser'
    : `window.open was called; the engine asked the shell: ${asked.map((l) => l.replace(/^shelltest: /, '')).join('; ')}; no engine window`;
}

/** The external link of the smoke book (modern-utf8.fb2, paragraph p1). */
const EXTERNAL_LINK = 'https://example.org/';

// Add > Poem (Ctrl+P in the Body view) added a poem; Ctrl+Z takes it away again.
async function poemAdded(ctx) {
  const poems = ctx.page.locator('[data-testid="body-editor"] .fb-poem');
  await waitUntil('the poem Ctrl+P adds', async () => (await poems.count()) > (ctx.poems ?? 0), timeoutMs);
  ctx.press('ctrl+z');
  await waitUntil('the poem to go with Ctrl+Z', async () => (await poems.count()) === (ctx.poems ?? 0), timeoutMs);
  return 'Ctrl+P ran Add > Poem (the editor\'s own command), undone with Ctrl+Z';
}

// The editor's own dialog the key opened; Escape closes it.
async function editorDialog(ctx, chord, what, testId) {
  const dialog = ctx.page.locator(`[data-testid="${testId}"]`);
  await dialog.waitFor({ state: 'visible', timeout: timeoutMs });
  await ctx.page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden', timeout: timeoutMs });
  return `${chord} opened the editor's ${what} (its own dialog), closed with Escape`;
}

// The engine's zoom: Ctrl+= enlarges the page (devicePixelRatio grows), Ctrl+0 restores it.
async function zoomed(ctx, chord, larger) {
  const ratio = await ctx.page.evaluate(() => window.devicePixelRatio);
  if (larger ? !(ratio > ctx.ratio) : Math.abs(ratio - ctx.ratio) > 1e-6) {
    throw new Error(`${chord}: devicePixelRatio ${ratio}, ${larger ? 'not above' : 'not back at'} ${ctx.ratio}`);
  }
  return `${chord}: devicePixelRatio ${ctx.ratio} -> ${ratio} (the engine's zoom, kept)`;
}

// Full screen through the window manager's state (_NET_WM_STATE_FULLSCREEN, read with xprop).
async function fullScreen(ctx, chord, on) {
  const state = () => execFileSync('xprop', ['-id', ctx.window, '_NET_WM_STATE'], { env: ctx.env, encoding: 'utf8' });
  await waitUntil(`full screen ${on ? 'on' : 'off'} after ${chord}`, async () => state().includes('_NET_WM_STATE_FULLSCREEN') === on, timeoutMs);
  return `${chord}: full screen ${on ? 'on' : 'off'} (_NET_WM_STATE_FULLSCREEN; the engine's full screen, kept)`;
}


async function fastModeOn(ctx) {
  return (await ctx.page.locator('[data-testid="body-view"]').getAttribute('data-fast-mode')) === 'true';
}

async function treeShown(ctx) {
  return ctx.page.locator('[data-testid="panel-tree"]').isVisible();
}

async function previewShown(ctx) {
  return ctx.page.locator('[data-testid="preview"]').isVisible();
}

// An editor key that opens an overlay (feature 011: Shift+F5, Preview): it opened; Escape closes
// it again, so the next key finds the editor as it was.
async function openedAndClosed(ctx, chord, what, shown) {
  await waitUntil(`${what} open after ${chord}`, async () => shown(ctx), timeoutMs);
  ctx.press('Escape');
  await waitUntil(`${what} closed after Escape`, async () => !(await shown(ctx)), timeoutMs);
  return `${chord} opened ${what} (the editor's own command), Escape closed it`;
}

// An editor key that toggles a state: the key changed it; pressed again, it changes it back.
async function toggled(ctx, chord, what, state) {
  const after = await state(ctx);
  ctx.press(chord);
  await sleep(engineKeySettleMs);
  if ((await state(ctx)) === after) {
    throw new Error(`${chord} did not toggle ${what} (the editor's own command)`);
  }
  return `${chord} toggled ${what} (the editor's own command), and back`;
}

// The editor's X window on the display of this run, found by the book's name in its title.
function editorWindow(env) {
  const ids = xdotool(env, 'search', '--onlyvisible', '--name', path.basename(openFile))
    .split(/\s+/)
    .filter(Boolean);
  if (ids.length === 0) {
    throw new Error(`no visible window showing ${path.basename(openFile)} on ${env.DISPLAY}`);
  }
  return ids[0];
}

// The visible top-level windows of the display: id -> title. A search can fail while a window
// goes away during it (a transient window of the engine): it is tried again before an empty
// list is believed.
async function visibleWindows(env) {
  let ids = [];
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      ids = xdotool(env, 'search', '--onlyvisible', '--name', '.').split(/\s+/).filter(Boolean);
      if (ids.length > 0) break;
    } catch {
      // xdotool exits with 1 while nothing matches, and fails on a window that went meanwhile
    }
    await sleep(300);
  }
  const windows = new Map();
  for (const id of ids) {
    let name = '';
    try {
      name = xdotool(env, 'getwindowname', id);
    } catch {
      // the window went meanwhile
    }
    windows.set(id, name);
  }
  return windows;
}

function newWindows(before, after) {
  return [...after].filter(([id]) => !before.has(id));
}

// The shell printed "shelltest: argv" at start: a test-hook build, which reports the gate's
// decisions too.
function testHookShell() {
  const log = process.env.MFBE_SMOKE_LOG;
  return Boolean(log) && fs.existsSync(log) && /^shelltest: argv /m.test(fs.readFileSync(log, 'utf8'));
}

// The gate's and the guard's lines of the shell's log ("shelltest: chrome-command …",
// "shelltest: navigation-refused …"), in order.
function shelltestLines() {
  const log = process.env.MFBE_SMOKE_LOG;
  if (!log || !fs.existsSync(log)) {
    return [];
  }
  return fs
    .readFileSync(log, 'utf8')
    .split('\n')
    .filter((line) => /^shelltest: (chrome-command|navigation-refused) /.test(line));
}

function readBook() {
  return fs.readFileSync(openFile);
}

async function engineKeysContext(page, env) {
  const ctx = {
    page,
    env,
    window: editorWindow(env),
    hooks: testHookShell(),
    marker: `engine-keys-${process.pid}-${Date.now()}`,
    url: page.url(),
    edits: 0,
  };
  await page.evaluate((marker) => {
    window.__mfbeEngineKeysMarker = marker;
  }, ctx.marker);
  ctx.focusEditor = () => focusEditor(ctx);
  ctx.typeEdit = () => typeEdit(ctx);
  ctx.openAbout = () => openAbout(ctx);
  ctx.closeAbout = () => closeAbout(ctx);
  ctx.press = (chord) => pressKey(ctx, chord);
  ctx.click = (button) => clickButton(ctx, button);
  ctx.windows = () => visibleWindows(env);
  ctx.pageAlive = () => pageAlive(ctx);
  ctx.editKept = () => editKept(ctx);
  ctx.shelltestLines = shelltestLines;
  return ctx;
}

// The editor's window gets the X focus, the Body view the page's focus.
async function focusEditor(ctx) {
  xdotool(ctx.env, 'windowactivate', '--sync', ctx.window);
  await ctx.page.locator('[data-testid="body-editor"] p').first().click();
}

// Types the unsaved edit into the Body view; the title carries the modified marker.
async function typeEdit(ctx) {
  await focusEditor(ctx);
  await ctx.page.keyboard.press(process.platform === 'darwin' ? 'Meta+Home' : 'Control+Home');
  await ctx.page.keyboard.type(`${ENGINE_EDIT} `);
  ctx.edits += 1;
  await waitUntil('the modified marker after the edit', async () => (await ctx.page.title()).includes('*'), timeoutMs);
}

// Help > About through the page's own menu, as a user's clicks.
async function openAbout(ctx) {
  const dialog = ctx.page.locator('[data-testid="dialog-about"]');
  if (await dialog.isVisible()) {
    return;
  }
  await ctx.page.locator('[data-testid="menu-help"]').click();
  await ctx.page.locator('[data-testid="menu-help-about"]').click();
  await dialog.waitFor({ state: 'visible', timeout: timeoutMs });
  xdotool(ctx.env, 'windowactivate', '--sync', ctx.window);
}

async function closeAbout(ctx) {
  const dialog = ctx.page.locator('[data-testid="dialog-about"]');
  if (await dialog.isVisible()) {
    await ctx.page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden', timeout: timeoutMs });
  }
}

// A real key on the editor's window: xdotool sends it through the X server, so it reaches the
// engine's accelerators as a user's key does.
function pressKey(ctx, chord) {
  xdotool(ctx.env, 'windowactivate', '--sync', ctx.window);
  xdotool(ctx.env, 'key', '--clearmodifiers', chord);
}

// A click on a link - the book's external link in the Body view, or About's repository link:
// the middle button, or the left one with Ctrl or Shift. A real click through the X server
// (xdotool, at the link's place in the window), as a user's: the engine takes it as a user
// gesture, which a click sent through the page's own input protocol is not.
async function clickLink(ctx, how, where) {
  const link =
    where === 'about'
      ? ctx.page.locator('[data-testid="about-repository"]')
      : ctx.page.locator(`[data-testid="body-editor"] a[href="${EXTERNAL_LINK}"]`).first();
  await link.scrollIntoViewIfNeeded();
  // The middle of the link's first line: a link that wraps has a gap in the middle of its box.
  const point = await link.evaluate((el) => {
    const rect = el.getClientRects()[0];
    return rect ? { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, ratio: window.devicePixelRatio } : null;
  });
  if (!point) {
    throw new Error(`the ${where === 'about' ? 'About' : 'Body view'} link is not shown`);
  }
  const x = String(Math.round(point.x * point.ratio));
  const y = String(Math.round(point.y * point.ratio));
  xdotool(ctx.env, 'windowactivate', '--sync', ctx.window);
  xdotool(ctx.env, 'mousemove', '--window', ctx.window, x, y);
  if (how === 'middle') {
    xdotool(ctx.env, 'click', '2');
  } else {
    const key = how === 'Control' ? 'ctrl' : 'shift';
    xdotool(ctx.env, 'keydown', key);
    xdotool(ctx.env, 'click', '1');
    xdotool(ctx.env, 'keyup', key);
  }
}

// Feature 009 (FR-037): the book's web link, Ctrl+clicked, reached the system browser - here
// shell-smoke.sh's stand-in xdg-open, which records the address and opens nothing. Exactly once:
// the middle-click before it handed nothing over.
async function linkHandedOver() {
  const file = process.env.MFBE_SMOKE_OPENED_URLS ?? '';
  const count = () =>
    fs.existsSync(file)
      ? fs.readFileSync(file, 'utf8').split('\n').filter((line) => line === EXTERNAL_LINK).length
      : 0;
  await waitUntil(`${EXTERNAL_LINK} handed to the system browser`, async () => count() > 0, timeoutMs);
  if (count() !== 1) {
    throw new Error(`${EXTERNAL_LINK} was handed to the system browser ${count()} times`);
  }
  return `${EXTERNAL_LINK} handed to the system browser (the smoke's stand-in xdg-open)`;
}

// A real mouse button over the page (8 = back, 9 = forward).
function clickButton(ctx, button) {
  xdotool(ctx.env, 'windowactivate', '--sync', ctx.window);
  xdotool(ctx.env, 'mousemove', '--window', ctx.window, '400', '300');
  xdotool(ctx.env, 'click', String(button));
}

// The page that was loaded at the start is still there: not reloaded, not replaced.
async function pageAlive(ctx) {
  if (ctx.page.isClosed() || ctx.page.url() !== ctx.url) {
    return false;
  }
  try {
    return (await ctx.page.evaluate(() => window.__mfbeEngineKeysMarker)) === ctx.marker;
  } catch {
    return false;
  }
}

// The unsaved edit is still in the Body view and the title still marks the book modified.
async function editKept(ctx) {
  const text = await ctx.page.locator('[data-testid="body-editor"]').innerText();
  return text.includes(ENGINE_EDIT) && (await ctx.page.title()).includes('*');
}

function chordLabel(keys) {
  if (typeof keys === 'string') {
    return keys;
  }
  if (keys.popup) {
    return `${keys.popup} from a click`;
  }
  if (keys.link) {
    const what = keys.where === 'about' ? "About's link" : "the book's link";
    return keys.link === 'middle' ? `middle-click on ${what}` : `${keys.link}+click on ${what}`;
  }
  return `mouse button ${keys.button}`;
}

async function runEngineKey(ctx, set, entry) {
  const label = `${set}: ${chordLabel(entry.keys)} (${entry.state})`;
  if (entry.hooksOnly && !ctx.hooks) {
    console.log(`engine keys:   ${label} - skipped: needs a test-hook shell`);
    return false;
  }
  if (entry.state === 'modal') {
    await ctx.openAbout();
  } else {
    await ctx.closeAbout();
    await ctx.focusEditor();
  }
  const windowsBefore = await ctx.windows();
  const linesBefore = ctx.shelltestLines().length;
  ctx.linesBefore = linesBefore;
  const bookBefore = readBook();
  ctx.poems = await ctx.page.locator('[data-testid="body-editor"] .fb-poem').count();
  if (typeof entry.keys === 'string') {
    ctx.press(entry.keys);
  } else if (entry.keys.link) {
    await clickLink(ctx, entry.keys.link, entry.keys.where);
  } else if (entry.keys.popup) {
    await clickPopupProbe(ctx);
  } else {
    ctx.click(entry.keys.button);
  }
  await sleep(engineKeySettleMs);

  // The gate's decisions this key caused, in a test-hook shell.
  if (ctx.hooks && !observeEngineKeys) {
    const deadline = Date.now() + timeoutMs;
    for (const expected of entry.logs ?? []) {
      const line = `shelltest: chrome-command ${expected}`;
      while (!ctx.shelltestLines().slice(linesBefore).includes(line)) {
        if (Date.now() > deadline) {
          throw new Error(`${label}: the shell did not log "${line}" (logged: ${JSON.stringify(ctx.shelltestLines().slice(linesBefore))})`);
        }
        await sleep(100);
      }
    }
  }
  if (!(await ctx.pageAlive())) {
    throw new Error(`${label}: the editor's page was replaced (url ${ctx.page.url()})`);
  }
  const windowsAfter = await ctx.windows();
  if (!windowsAfter.has(ctx.window)) {
    throw new Error(`${label}: the editor's window ${ctx.window} closed`);
  }
  const added = newWindows(windowsBefore, windowsAfter);
  let result;
  if (entry.outcome === 'devtools') {
    if (added.length !== 1 || !/DevTools/.test(added[0][1])) {
      throw new Error(`${label}: expected one DevTools window, got ${JSON.stringify(added)}`);
    }
    xdotool(ctx.env, 'windowclose', added[0][0]);
    await sleep(500);
    result = `DevTools window "${added[0][1]}" opened (a developer run) and closed`;
  } else {
    if (added.length > 0) {
      throw new Error(`${label}: new top-level window(s) ${JSON.stringify(added)}`);
    }
    if (entry.outcome === 'saved') {
      const bookAfter = readBook();
      if (bookAfter.equals(bookBefore) || !bookAfter.toString('utf8').includes(ENGINE_EDIT)) {
        throw new Error(`${label}: the book file was not rewritten with the edit`);
      }
      await waitUntil('the modified marker to go after the save', async () => !(await ctx.page.title()).includes('*'), timeoutMs);
      result = 'the book file was rewritten, the modified marker went';
      await ctx.typeEdit();  // a new unsaved edit for the keys that follow
    } else {
      if (!(await ctx.editKept())) {
        throw new Error(`${label}: the unsaved edit or the modified marker was lost`);
      }
      if (!readBook().equals(bookBefore)) {
        throw new Error(`${label}: the book file changed`);
      }
      result =
        typeof entry.outcome === 'function'
          ? await entry.outcome(ctx)
          : 'nothing happened: page, edit, file and windows kept';
    }
  }
  const logged = ctx.hooks ? ctx.shelltestLines().slice(linesBefore).map((l) => l.replace(/^shelltest: /, '')) : [];
  console.log(`engine keys:   ${label} - ${result}${logged.length ? ` [${logged.join('; ')}]` : ''}`);
  return true;
}

async function checkEngineKeysScenario(page) {
  const env = shellDisplayEnv();
  const ctx = await engineKeysContext(page, env);
  console.log(
    `engine keys:   window ${ctx.window}, ${ctx.hooks ? 'a test-hook shell (the gate logs its decisions)' : 'a shell without test hooks (outcomes only)'}`,
  );
  await ctx.typeEdit();
  ctx.ratio = await page.evaluate(() => window.devicePixelRatio);
  let count = 0;
  for (const [set, entries] of Object.entries(KEY_SETS)) {
    for (const entry of entries) {
      if (await runEngineKey(ctx, set, entry)) {
        count += 1;
      }
    }
  }
  await ctx.closeAbout();
  const shotPath = screenshotPath.replace(/\.png$/, '-engine-keys.png');
  await page.screenshot({ path: shotPath });
  console.log(`engine keys:   ${count} key(s) of ${Object.keys(KEY_SETS).length} set(s) passed; screenshot ${shotPath}`);
}

/* ---------------------------------------------------------------------------------------- */
/* The native GTK Save dialog with the proposed and a typed Cyrillic name (feature 004 US6)  */
/* ---------------------------------------------------------------------------------------- */

const SAVE_AS_AUTHOR = { last: 'Толстой', first: 'Лев', middle: 'Николаевич' };
const SAVE_AS_TITLE = 'Война и мир';
const SAVE_AS_PROPOSED = 'Толстой Лев - Война и мир.fb2';
const SAVE_AS_TYPED = 'Новая книга.fb2';

// The interface text `key` (a.b.c) of the base catalogue of `lang`, without `&` markers: the
// title of the Save As dialog is the interface's own text (cmd.file.saveAs.tooltip).
function catalogueText(lang, key) {
  const file = path.join(root, 'ui', 'src', 'i18n', `${lang}.json`);
  let node = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const part of key.split('.')) {
    node = node?.[part];
  }
  if (typeof node !== 'string') {
    throw new Error(`no "${key}" in ${file}`);
  }
  return node.replace(/&(&?)/g, (_, literal) => literal);
}

function xdotool(env, ...args) {
  return execFileSync('xdotool', args, { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

// The visible window titled exactly `title` on the shell's display, within the step timeout.
async function waitForWindow(env, title) {
  const pattern = `^${title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    let ids = [];
    try {
      ids = xdotool(env, 'search', '--onlyvisible', '--name', pattern).split(/\s+/).filter(Boolean);
    } catch {
      // xdotool exits with 1 while nothing matches
    }
    if (ids.length > 0) {
      return ids[0];
    }
    await sleep(200);
  }
  throw new Error(`no visible window titled "${title}" appeared on ${env.DISPLAY} within ${timeoutMs} ms`);
}

async function fillDescriptionField(page, testId, value) {
  const field = page.locator(`[data-testid="${testId}"]`);
  await field.fill(value);
  await field.blur();
}

// File > Save As through the page's menu, the GTK dialog driven through xdotool: `type` (when
// given) replaces the proposed name (Ctrl+A first), Return saves. The page's "save anyway?"
// prompt of an incomplete description is answered with Yes. Resolves once `file` exists and
// the window title starts with its name.
async function saveThroughGtkDialog(page, env, dialogTitle, file, typed) {
  if (fs.existsSync(file)) {
    throw new Error(`${file} exists before Save As`);
  }
  await page.locator('[data-testid="menu-file"]').click();
  const item = page.locator('[data-testid="menu-file-saveAs"]');
  await item.waitFor({ state: 'visible', timeout: timeoutMs });
  await item.click();
  // Since feature 009 the validation question of an invalid book comes before the dialog (the
  // requester at the smoke test of 0.0.7-rc.5): Yes, then the dialog. A valid book asks nothing.
  const question = page.locator('[data-testid="dialog-validation-failed"]');
  try {
    await question.waitFor({ state: 'visible', timeout: 5000 });
    await question.locator('[data-testid="dialog-validation-failed-button-yes"]').click();
  } catch {
    // no question: the book is valid
  }
  const dialog = await waitForWindow(env, dialogTitle);
  const submitDialog = async () => {
    xdotool(env, 'windowactivate', '--sync', dialog);
    try {
      xdotool(env, 'windowfocus', '--sync', dialog);
    } catch {
      // windowfocus may fail if the window manager handles focus asynchronously
    }
    await sleep(800);
    if (typed) {
      xdotool(env, 'key', '--clearmodifiers', 'ctrl+a');
      await sleep(200);
      xdotool(env, 'key', '--clearmodifiers', 'BackSpace');
      await sleep(150);
      xdotool(env, 'type', '--clearmodifiers', '--delay', '60', typed);
      await sleep(300);
    }
    xdotool(env, 'key', '--clearmodifiers', 'Return');
  };
  await submitDialog();
  const prompt = page.locator('[data-testid="dialog-validation-failed"]');
  // On a loaded Xvfb runner the GTK Save As dialog can still be populating its folder listing
  // when the first keystrokes land; if the dialog stays open after 8 s, re-submit once.
  const deadline = Date.now() + timeoutMs;
  let retried = false;
  while (Date.now() < deadline) {
    if (fs.existsSync(file) || (await prompt.count()) > 0) {
      break;
    }
    if (!retried && deadline - Date.now() < timeoutMs - 8000) {
      retried = true;
      let stillOpen = false;
      try {
        const pattern = `^${dialogTitle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`;
        stillOpen = xdotool(env, 'search', '--onlyvisible', '--name', pattern).trim().length > 0;
      } catch {
        stillOpen = false;
      }
      if (stillOpen) {
        await submitDialog();
      }
    }
    await sleep(100);
  }
  if (!fs.existsSync(file) && (await prompt.count()) === 0) {
    let entries = [];
    try {
      entries = fs.readdirSync(path.dirname(file));
    } catch {
      // ignore
    }
    throw new Error(
      `the file ${file} or the validation prompt did not happen within ${timeoutMs} ms (folder holds ${JSON.stringify(entries)})`,
    );
  }
  if ((await prompt.count()) > 0) {
    await prompt.locator('[data-testid="dialog-validation-failed-button-yes"]').click();
  }
  await waitUntil(`the file ${file}`, () => fs.existsSync(file), timeoutMs);
  const name = path.basename(file);
  await waitUntil(
    `the window title starting with "${name}"`,
    async () => (await page.title()).startsWith(`${name} - `),
    timeoutMs,
  );
  const text = fs.readFileSync(file, 'utf8');
  if (!text.includes(`<book-title>${SAVE_AS_TITLE}</book-title>`)) {
    throw new Error(`${file} does not hold the book title in UTF-8`);
  }
}

async function checkSaveAsDialog(page) {
  if (!saveAsFolder || !fs.existsSync(saveAsFolder)) {
    throw new Error('MFBE_SMOKE_SAVE_AS needs MFBE_SMOKE_SAVE_AS_FOLDER (seeded by shell-smoke.sh)');
  }
  const env = shellDisplayEnv();
  const lang = await page.evaluate(() => document.documentElement.lang);
  const dialogTitle = catalogueText(lang, 'cmd.file.saveAs.tooltip');
  const untitled = catalogueText(lang, 'app.untitled');

  // File > New, then the author and the title in the Description view. The start-up document is
  // untitled too, so the title alone does not show that New is done: the Body view's document id
  // changes as well. (On a slow shell the fills otherwise went into the old document's form, which
  // the new document then replaced.)
  const bodyView = page.locator('[data-testid="body-view"]');
  const docIdOf = async () => ((await bodyView.count()) > 0 ? await bodyView.getAttribute('data-doc-id') : null);
  const docBefore = await docIdOf();
  await page.locator('[data-testid="menu-file"]').click();
  const newMenu = page.locator('[data-testid="menu-file-newMenu"]');
  await newMenu.waitFor({ state: 'visible', timeout: timeoutMs });
  await newMenu.click();
  const item = page.locator('[data-testid="menu-file-newMenu-new"]');
  await item.waitFor({ state: 'visible', timeout: timeoutMs });
  await item.click();
  await waitUntil(
    `the new document "${untitled}"`,
    async () => {
      if (!(await page.title()).startsWith(`${untitled} - `)) return false;
      if (docBefore === null) return true;
      const docNow = await docIdOf();
      return docNow !== null && docNow !== docBefore;
    },
    timeoutMs,
  );
  await page.locator('[data-testid="view-description"]').click();
  await page.locator('[data-testid="description-book-title"]').waitFor({ state: 'visible', timeout: timeoutMs });
  await fillDescriptionField(page, 'description-author-0-last', SAVE_AS_AUTHOR.last);
  await fillDescriptionField(page, 'description-author-0-first', SAVE_AS_AUTHOR.first);
  await fillDescriptionField(page, 'description-author-0-middle', SAVE_AS_AUTHOR.middle);
  await fillDescriptionField(page, 'description-book-title', SAVE_AS_TITLE);
  console.log(`save as:       interface "${lang}", dialog "${dialogTitle}", folder ${saveAsFolder}`);

  // The proposed name, accepted as the dialog shows it.
  const proposed = path.join(saveAsFolder, SAVE_AS_PROPOSED);
  await saveThroughGtkDialog(page, env, dialogTitle, proposed, '');
  console.log(`save as:       "${SAVE_AS_PROPOSED}" proposed by the GTK dialog and saved`);

  // A name typed into the dialog.
  const typed = path.join(saveAsFolder, SAVE_AS_TYPED);
  await saveThroughGtkDialog(page, env, dialogTitle, typed, SAVE_AS_TYPED);
  console.log(`save as:       "${SAVE_AS_TYPED}" typed into the GTK dialog and saved`);

  // The folder lists exactly the two names (the bytes Node decodes as UTF-8).
  const listed = fs.readdirSync(saveAsFolder).sort();
  const expected = [SAVE_AS_PROPOSED, SAVE_AS_TYPED].sort();
  if (JSON.stringify(listed) !== JSON.stringify(expected)) {
    throw new Error(`${saveAsFolder} holds ${JSON.stringify(listed)}, expected ${JSON.stringify(expected)}`);
  }
  await page.screenshot({ path: screenshotPath });
  console.log(`save as:       OK; screenshot ${screenshotPath}`);
}

/* ---------------------------------------------------------------------------------------- */
/* View > Status Bar reaches settings.json (the Windows journey's step, feature 002)         */
/* ---------------------------------------------------------------------------------------- */

// `session.toolbars.status` as the settings file has it (undefined while the file is missing,
// being rewritten or without the key).
function storedStatusFlag() {
  try {
    return JSON.parse(fs.readFileSync(settingsFile, 'utf8'))?.session?.toolbars?.status;
  } catch {
    return undefined;
  }
}

async function toggleStatusBar(page) {
  // The View menu once stayed closed after its click in the rpm container (CI, 2026-11-19): the window was still
  // settling and the menu closed again. Each try waits a few seconds for the item, and the menu is opened again.
  const item = page.locator('[data-testid="menu-view-statusBar"]');
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (!(await item.isVisible())) await page.locator('[data-testid="menu-view"]').click();
    const shown = await item
      .waitFor({ state: 'visible', timeout: Math.min(5000, Math.max(1, deadline - Date.now())) })
      .then(
        () => true,
        () => false,
      );
    if (shown) break;
    if (Date.now() >= deadline) throw new Error('View > Status Bar did not appear after the View menu was opened');
  }
  await item.click();
}

// View > Status Bar hides the status bar, and the settings file records it within
// settingsBudgetMs - although the core reports the settings right after the click, as it does
// after every settings.set (here one of another key, like the start-up version check's record
// of its time on a networked machine), with the status bar still shown in that report: the
// window's own flags must not follow such a report (0.0.3 regression seen in the Windows
// journey). Then the status bar is shown again and recorded so, for the runs sharing the file.
async function checkStatusBarSetting(page) {
  const statusbar = page.locator('[data-testid="statusbar"]');
  await statusbar.waitFor({ state: 'visible', timeout: timeoutMs });
  if (storedStatusFlag() === false) {
    throw new Error(`${settingsFile} records a hidden status bar while the status bar is shown`);
  }
  await toggleStatusBar(page);
  await coreRpc(page.url(), 'settings.set', {
    patch: { session: { lastVersionCheck: new Date().toISOString() } },
  });
  await statusbar.waitFor({ state: 'hidden', timeout: timeoutMs });
  const hiddenAt = Date.now();
  await waitUntil(
    `session.toolbars.status = false in ${settingsFile}`,
    () => storedStatusFlag() === false,
    settingsBudgetMs,
  );
  if ((await statusbar.count()) !== 0) {
    throw new Error('the status bar came back after it was hidden');
  }
  console.log(`status bar:    hidden; recorded in ${settingsFile} after ${Date.now() - hiddenAt} ms`);
  await toggleStatusBar(page);
  await statusbar.waitFor({ state: 'visible', timeout: timeoutMs });
  await waitUntil(
    `session.toolbars.status = true in ${settingsFile}`,
    () => storedStatusFlag() === true,
    settingsBudgetMs,
  );
  console.log('status bar:    shown again and recorded');
}

// Pictures in table cells in CEF (feature 006, research R9.5): the gates of the layout journey
// (ui/tests/e2e/us3-table-images-layout.spec.ts) on every table of tables-images.fb2 and its
// control, Fast Mode off and then on, in the window width shell-smoke.sh started the shell with.
/**
 * The irregular-table marks of the open book in CEF (feature 006 US8, FR-057; C54): read from the
 * Body view's DOM in the page. Throws with every finding.
 */
async function checkTableMarksLayout(page) {
  const deadline = Date.now() + timeoutMs;
  let report = null;
  while (Date.now() < deadline) {
    report = await page.evaluate(() => {
      const findings = [];
      const tables = [...document.querySelectorAll('[data-testid="body-editor"] [data-testid="body-table"]')];
      const marked = tables.filter((table) => table.getAttribute('data-irregular') === 'true');
      for (const table of tables) {
        const name = table.getAttribute('data-node-id') || '?';
        const marks = table.querySelectorAll('[data-testid="body-table-mark"]');
        if (table.getAttribute('data-irregular') !== 'true') {
          if (marks.length > 0) findings.push(`${name}: a regular table has a mark`);
          continue;
        }
        if (marks.length !== 1) {
          findings.push(`${name}: ${marks.length} marks`);
          continue;
        }
        const box = table.getBoundingClientRect();
        const mark = marks[0].getBoundingClientRect();
        const centre = (mark.left + mark.right) / 2;
        if (Math.abs(centre - box.right) > 1) {
          findings.push(`${name}: the mark's centre ${centre.toFixed(1)} is not on the right edge ${box.right.toFixed(1)}`);
        }
        for (const cell of table.querySelectorAll(':scope > tbody > tr > :is(td, th)')) {
          const r = cell.getBoundingClientRect();
          const style = getComputedStyle(cell);
          const px = (name) => parseFloat(style.getPropertyValue(name)) || 0;
          const content = {
            left: r.left + px('border-left-width') + px('padding-left'),
            right: r.right - px('border-right-width') - px('padding-right'),
            top: r.top + px('border-top-width') + px('padding-top'),
            bottom: r.bottom - px('border-bottom-width') - px('padding-bottom'),
          };
          if (mark.left < content.right && mark.right > content.left && mark.top < content.bottom && mark.bottom > content.top) {
            findings.push(`${name}: the mark meets the content box of the cell ${cell.getAttribute('data-node-id') || '?'}`);
          }
        }
        const above = table.previousElementSibling;
        if (above && mark.top < above.getBoundingClientRect().bottom - 0.5) {
          findings.push(`${name}: the mark covers the block above the table`);
        }
        const caption = table.querySelector(':scope > caption');
        if (caption) {
          caption.style.display = 'none';
          const hidden = table.getBoundingClientRect();
          caption.style.display = '';
          const moved = ['x', 'y', 'width', 'height'].filter((key) => Math.abs(hidden[key] - box[key]) > 0.01);
          if (moved.length > 0) findings.push(`${name}: the caption moves the table (${moved.join(', ')})`);
        }
      }
      return { marked: marked.length, findings };
    });
    if (report.marked > 0) break;
    await sleep(250);
  }
  if (!report || report.marked === 0) {
    throw new Error('table marks: no marked table in the Body view');
  }
  if (report.findings.length > 0) {
    throw new Error(`table marks: ${report.marked} tables, ${report.findings.length} findings:\n  ${report.findings.join('\n  ')}`);
  }
  console.log(`table marks: ${report.marked} tables, 0 findings`);
}

async function checkTableLayout(page) {
  const helper = path.join(root, 'ui', 'tests', 'e2e', 'fixtures', 'tableLayout.ts');
  const { MEASURE_TABLES, PICTURES_SETTLED, checkLayout, describeFailures } = await import(
    pathToFileURL(helper).href
  );
  const expected = JSON.parse(
    fs.readFileSync(path.join(root, 'tests', 'fixtures', 'books', 'tables-images.expected.json'), 'utf8'),
  );
  const scope = '[data-testid="body-editor"]';
  const curated = Object.keys(expected.tables);
  const sc006 = Object.keys(expected.sc006);
  const view = page.locator('[data-testid="body-view"]');
  for (const fastMode of [false, true]) {
    await coreRpc(page.url(), 'settings.set', { patch: { view: { fastMode } } });
    await waitUntil(
      `Fast Mode ${fastMode ? 'on' : 'off'} in the Body view`,
      async () => /\bmfbe-body-view--fast\b/.test((await view.getAttribute('class')) ?? '') === fastMode,
      timeoutMs,
    );
    await page.evaluate(`(${PICTURES_SETTLED})(${JSON.stringify({ scope, timeoutMs })})`);
    const where = `${tableLayoutWidth} px, Fast Mode ${fastMode ? 'on' : 'off'}`;
    const failures = [];
    let vanished = 0;
    for (const [ids, words] of [
      [curated, true],
      [sc006, false],
    ]) {
      const measurement = await page.evaluate(
        `(${MEASURE_TABLES})(${JSON.stringify({ scope, ids, words })})`,
      );
      const result = checkLayout(measurement, expected, ids, { words });
      failures.push(...result.failures);
      vanished += result.metrics.vanishedPictures.count;
    }
    if (failures.length) {
      throw new Error(describeFailures(`table layout: ${where}`, failures));
    }
    console.log(
      `table layout:  ${where}: ${curated.length + sc006.length} tables, 0 findings, ${vanished} vanished pictures`,
    );
  }
  await coreRpc(page.url(), 'settings.set', { patch: { view: { fastMode: null } } });
}

let browser;
try {
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: timeoutMs });
} catch (error) {
  fail(`connectOverCDP(127.0.0.1:${port}) failed: ${error?.message ?? error}`);
}

try {
  const page = await waitForPage(browser);
  await page.waitForLoadState('domcontentloaded', { timeout: timeoutMs });
  const title = await waitForTitle(page);
  await page.locator(expectSelector).first().waitFor({ state: 'visible', timeout: timeoutMs });

  fs.mkdirSync(path.dirname(screenshotPath), { recursive: true });
  await page.screenshot({ path: screenshotPath });

  const viewport = await page.evaluate(() => ({ w: innerWidth, h: innerHeight }));
  console.log(`page url:      ${page.url()}`);
  console.log(`page title:    ${title}`);
  console.log(`selector:      ${expectSelector} visible`);
  console.log(`viewport:      ${viewport.w}x${viewport.h}`);
  console.log(`screenshot:    ${screenshotPath}`);

  // The engine's own spell checking was switched off before the window came up (feature 004
  // US9): every run, whatever the scenario.
  checkSpellcheckEngine();

  // File given on the command line (mfbe <file>): the Body view shows its text.
  if (openFile) {
    const body = page.locator('[data-testid="body-editor"]');
    await body.waitFor({ state: 'visible', timeout: timeoutMs });
    const deadline = Date.now() + timeoutMs;
    let bodyText = '';
    while (Date.now() < deadline) {
      bodyText = (await body.innerText()).trim();
      if (bodyText.length > 0 && (!expectText || bodyText.includes(expectText))) {
        break;
      }
      await sleep(250);
    }
    if (bodyText.length === 0) {
      throw new Error(`the Body view is empty after opening ${openFile}`);
    }
    if (expectText && !bodyText.includes(expectText)) {
      throw new Error(`the Body view does not contain "${expectText}" (got "${bodyText.slice(0, 120)}")`);
    }
    console.log(`open file:     ${path.basename(openFile)} shown in the Body view (${bodyText.length} chars)`);
  }

  if (checkAbout) {
    await checkAboutDialog(page);
  }

  // Pictures in table cells laid out by CEF (feature 006): the layout gates on the opened book.
  if (tableLayoutWidth) {
    if (!openFile) {
      throw new Error('MFBE_SMOKE_TABLE_LAYOUT needs MFBE_SMOKE_OPEN_FILE (tables-images.fb2)');
    }
    await checkTableLayout(page);
  }

  // The warning marks of irregular tables laid out by CEF (feature 006 US8, FR-057).
  if (checkTableMarks) {
    if (!openFile) {
      throw new Error('MFBE_SMOKE_TABLE_MARKS needs MFBE_SMOKE_OPEN_FILE (tables.fb2)');
    }
    await checkTableMarksLayout(page);
  }

  // View > Status Bar is recorded in the settings file (real UI; not in the restart, close,
  // Save As and table-layout scenarios, whose runs are about those alone).
  if (
    settingsFile &&
    !restartVariant &&
    !checkClose &&
    !checkSaveAs &&
    !tableLayoutWidth &&
    !checkTableMarks &&
    !checkEngineKeys
  ) {
    await checkStatusBarSetting(page);
  }

  // The browser engine's own keys pass one gate (feature 007): real X keys, real outcomes.
  if (checkEngineKeys) {
    if (!openFile) {
      throw new Error('MFBE_SMOKE_ENGINE_KEYS needs MFBE_SMOKE_OPEN_FILE (the book to edit and save)');
    }
    await checkEngineKeysScenario(page);
  }

  // The native GTK Save dialog with the proposed and a typed Cyrillic name (feature 004 US6).
  if (checkSaveAs) {
    await checkSaveAsDialog(page);
  }

  // The window's close button runs the Exit flow (feature 003 FR-017); the editor ends.
  if (checkClose) {
    if (!openFile) {
      throw new Error('MFBE_SMOKE_CLOSE needs MFBE_SMOKE_OPEN_FILE (the book to modify)');
    }
    await checkWindowClose(page);
  }

  // The editor restarts itself (feature 003 US3): the first connection ends with the old
  // process; checkRestart() connects to the new one on the same port.
  if (restartVariant) {
    if (restartVariant !== 'normal' && restartVariant !== 'max') {
      throw new Error(`MFBE_SMOKE_RESTART must be "normal" or "max", got "${restartVariant}"`);
    }
    if (!openFile) {
      throw new Error('MFBE_SMOKE_RESTART needs MFBE_SMOKE_OPEN_FILE (the book to reopen)');
    }
    await checkRestart(page);
  }

  // Optional: the shell was started with MFBE_SHELL_SELFTEST=messagebox (dev/test builds) and
  // shows a native message box ~2 s after start-up as a second CDP page (data: URL). Click OK
  // and let shell-smoke.sh verify the shell's "selftest: messagebox button=ok" line.
  if (process.env.MFBE_SMOKE_MESSAGEBOX === '1') {
    const deadline = Date.now() + timeoutMs;
    let dialogPage;
    while (Date.now() < deadline && !dialogPage) {
      dialogPage = browser
        .contexts()
        .flatMap((context) => context.pages())
        .find((p) => p.url().startsWith('data:text/html'));
      if (!dialogPage) {
        await sleep(250);
      }
    }
    if (!dialogPage) {
      throw new Error(`message box page did not appear within ${timeoutMs} ms`);
    }
    const okButton = dialogPage.locator('[data-testid="msgbox-ok"]');
    await okButton.waitFor({ state: 'visible', timeout: timeoutMs });
    const messageText = await dialogPage.locator('#message').innerText();
    const shotPath = screenshotPath.replace(/\.png$/, '-messagebox.png');
    await dialogPage.screenshot({ path: shotPath });
    console.log(`message box:   "${messageText.split('\n')[0]}" (screenshot ${shotPath})`);
    await okButton.click();
    console.log('message box:   OK clicked');
  }

  console.log('SHELL SMOKE OK');
  process.exitCode = 0;
} catch (error) {
  console.error(`SHELL SMOKE FAILED: ${error?.message ?? error}`);
  // What the page showed when the check failed (the first page, if it is still there).
  const failedShot = screenshotPath.replace(/\.png$/, '-failed.png');
  const pages = browser.contexts().flatMap((context) => context.pages());
  const shown = pages.find((p) => /^https?:/.test(p.url()));
  if (shown) {
    await shown
      .screenshot({ path: failedShot })
      .then(() => console.error(`SHELL SMOKE FAILED: screenshot ${failedShot}`))
      .catch(() => {});
  }
  process.exitCode = 1;
} finally {
  // For a connected (not launched) browser this only disconnects; the shell keeps running
  // until shell-smoke.sh terminates it.
  await browser.close().catch(() => {});
}
