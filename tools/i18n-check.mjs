#!/usr/bin/env node
/**
 * i18n parity checker (developer tooling, never shipped).
 *
 * Compares the UI catalogues `ui/src/i18n/<lang>.json` (plus the feature catalogues
 * `<feature>.<lang>.json`, and `resources/messages/<lang>.json` when present) of every language
 * passed with `--languages` (default `en,ru,uk`) against the base language `en`:
 *   - a requested language without a `<lang>.json` catalogue                -> error, exit 1
 *   - keys missing from a language or extra compared to `en`                -> error, exit 1
 *   - `{{placeholder}}` sets that differ from `en`                           -> error, exit 1
 *   - plural families (`key_one`, `key_few`, ...) lacking a category         -> error, exit 1
 *     required by `Intl.PluralRules` for that language (`en`: one/other, `ru` and `uk`:
 *     one/few/many/other)
 *   - values identical to `en`                                               -> warning, unless the
 *     key is listed in `ui/src/i18n/identical-allowlist.json` (brand names, "OK", codes) or
 *     the value is made of placeholders and punctuation only;
 *     `--strict-identical` turns these warnings into errors
 *   - `--accelerators`: in any language, a `&` accelerator letter used twice within one menu
 *     (the menu bar, every `menu.<name>.*` group, the Scripts menu including
 *     `scripting.menu.*`, the tree context menu `tree.menu.*`), within one dialog
 *     (`dialog.<name>.*` plus the shared OK/Cancel/Close buttons; the Replace dialog also
 *     embeds the Find fields) or within one message-box button set        -> error, exit 1
 * Every comparison is a pair `en` vs. one other language; the other languages are not
 * compared with each other. Plural completeness and accelerators are checked per language,
 * `en` included.
 *
 * Usage: node tools/i18n-check.mjs [--languages en,ru,uk] [--strict-identical] [--accelerators]
 *                                  [--quiet] [--catalogues <dir>]...
 * Usage errors (unknown option, a language list without `en`) exit with status 2.
 * No dependencies beyond Node.js >= 20.
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE_LANGUAGE = 'en';
const DEFAULT_LANGUAGES = ['en', 'ru', 'uk'];
/** Catalogue file names are primary language subtags, as `primaryLanguage()` in switch.ts. */
const LANGUAGE_CODE = /^[a-z]{2,3}$/;
const PLURAL_SUFFIXES = ['zero', 'one', 'two', 'few', 'many', 'other'];

const USAGE = `Usage: node tools/i18n-check.mjs [options]
  --languages <codes>  comma-separated languages to check (default ${DEFAULT_LANGUAGES.join(',')});
                       the list must include the base language "${BASE_LANGUAGE}"
  --strict-identical   values identical to ${BASE_LANGUAGE} are errors instead of warnings
  --accelerators       also report "&" accelerator letters used twice in a menu or dialog
  --quiet              print errors only
  --catalogues <dir>   catalogue directory, repeatable (default ui/src/i18n and, when present,
                       resources/messages)`;

class UsageError extends Error {}

/** Parses `en,ru,uk` into a de-duplicated list; the base language must be part of it. */
function parseLanguages(value) {
  const languages = [];
  for (const code of value.split(',').map((item) => item.trim())) {
    if (code === '') continue;
    if (!LANGUAGE_CODE.test(code)) {
      throw new UsageError(`--languages: "${code}" is not a language code such as "en" or "uk"`);
    }
    if (Intl.PluralRules.supportedLocalesOf([code]).length === 0) {
      throw new UsageError(
        `--languages: Intl.PluralRules does not know "${code}" (Node.js without full ICU?)`,
      );
    }
    if (!languages.includes(code)) languages.push(code);
  }
  if (languages.length === 0) throw new UsageError('--languages requires at least one language');
  if (!languages.includes(BASE_LANGUAGE)) {
    throw new UsageError(
      `--languages must include the base language "${BASE_LANGUAGE}" (got ${languages.join(',')})`,
    );
  }
  return languages;
}

function parseArgs(argv) {
  const options = {
    languages: DEFAULT_LANGUAGES,
    strictIdentical: false,
    accelerators: false,
    quiet: false,
    catalogueDirs: [],
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--strict-identical') options.strictIdentical = true;
    else if (arg === '--accelerators') options.accelerators = true;
    else if (arg === '--quiet') options.quiet = true;
    else if (arg === '--languages' || arg.startsWith('--languages=')) {
      let value = arg.slice('--languages='.length); // '' for the bare `--languages`
      if (arg === '--languages') {
        value = argv[i + 1];
        if (value === undefined)
          throw new UsageError('--languages requires a list such as en,ru,uk');
        i += 1;
      }
      options.languages = parseLanguages(value);
    } else if (arg === '--catalogues') {
      const dir = argv[i + 1];
      if (!dir) throw new UsageError('--catalogues requires a directory');
      options.catalogueDirs.push(path.resolve(dir));
      i += 1;
    } else if (arg === '--help' || arg === '-h') {
      console.log(USAGE);
      process.exit(0);
    } else {
      throw new UsageError(`Unknown argument: ${arg}`);
    }
  }
  if (options.catalogueDirs.length === 0) {
    options.catalogueDirs.push(path.join(ROOT, 'ui', 'src', 'i18n'));
    const coreMessages = path.join(ROOT, 'resources', 'messages');
    if (existsSync(path.join(coreMessages, `${BASE_LANGUAGE}.json`))) {
      options.catalogueDirs.push(coreMessages);
    }
  }
  return options;
}

/** Flattens nested objects into `a.b.c` keys; arrays are not allowed in catalogues. */
function flatten(value, prefix, out, file) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${file}: "${prefix}" must be an object or string, got ${typeof value}`);
  }
  for (const [key, child] of Object.entries(value)) {
    if (key.startsWith('$')) continue; // "$comment" style metadata
    const full = prefix ? `${prefix}.${key}` : key;
    if (typeof child === 'string') out.set(full, child);
    else flatten(child, full, out, file);
  }
  return out;
}

function loadCatalogue(file) {
  const json = JSON.parse(readFileSync(file, 'utf8'));
  return flatten(json, '', new Map(), file);
}

/**
 * Loads `<lang>.json` plus every feature catalogue `<feature>.<lang>.json` in the directory
 * (mirrors the deep merge in ui/src/i18n/index.ts). Duplicate keys across files are errors.
 */
function loadLanguage(dir, language, report) {
  const merged = new Map();
  const owners = new Map();
  const files = [path.join(dir, `${language}.json`)];
  for (const name of readdirSync(dir).sort()) {
    if (name.endsWith(`.${language}.json`) && name !== `${language}.json`)
      files.push(path.join(dir, name));
  }
  for (const file of files) {
    if (!existsSync(file)) continue;
    for (const [key, text] of loadCatalogue(file)) {
      if (merged.has(key)) {
        report.errors.push(
          `${path.relative(ROOT, file)}: key "${key}" already defined in ${path.relative(ROOT, owners.get(key))}`,
        );
        continue;
      }
      merged.set(key, text);
      owners.set(key, file);
    }
  }
  return merged;
}

/** Base catalogues (`<lang>.json`) present in the directory, whatever `--languages` says. */
function presentLanguages(dir) {
  const languages = [];
  for (const name of readdirSync(dir).sort()) {
    const match = /^([a-z]{2,3})\.json$/.exec(name);
    if (match) languages.push(match[1]);
  }
  return languages;
}

function loadAllowlist(dir) {
  const file = path.join(dir, 'identical-allowlist.json');
  if (!existsSync(file)) return new Set();
  const json = JSON.parse(readFileSync(file, 'utf8'));
  const keys = Array.isArray(json) ? json : json.keys;
  if (!Array.isArray(keys)) throw new Error(`${file}: expected an array or {"keys": [...]}`);
  return new Set(keys);
}

/** Splits `msg.items_one` into { base: 'msg.items', category: 'one' } or { base, category: null }. */
function splitPlural(key) {
  const underscore = key.lastIndexOf('_');
  if (underscore > 0) {
    const suffix = key.slice(underscore + 1);
    if (PLURAL_SUFFIXES.includes(suffix))
      return { base: key.slice(0, underscore), category: suffix };
  }
  return { base: key, category: null };
}

function placeholders(text) {
  const found = new Set();
  for (const match of text.matchAll(/\{\{\s*([\w.-]+)\s*\}\}/g)) found.add(match[1]);
  return found;
}

function sameSet(a, b) {
  if (a.size !== b.size) return false;
  for (const item of a) if (!b.has(item)) return false;
  return true;
}

function pluralCategories(language) {
  return new Set(new Intl.PluralRules(language).resolvedOptions().pluralCategories);
}

/* ------------------------------------------------------------------------ */
/* Accelerators                                                             */
/* ------------------------------------------------------------------------ */

/** Mirrors `parseAccelerator()` of ui/src/i18n/index.ts: first `&x` wins, `&&` is a literal. */
function acceleratorOf(label) {
  for (let i = 0; i < label.length; i += 1) {
    if (label[i] !== '&') continue;
    const next = label[i + 1];
    if (next === '&') {
      i += 1;
      continue;
    }
    if (next !== undefined && next !== ' ') return next.toLowerCase();
  }
  return null;
}

/** Message-box button sets of ui/src/dialogs/buttonSets.ts (`dialog.buttons.*`). */
const MESSAGE_BOX_SETS = {
  ok: ['ok'],
  okCancel: ['ok', 'cancel'],
  yesNo: ['yes', 'no'],
  yesNoCancel: ['yes', 'no', 'cancel'],
  abortRetryIgnore: ['abort', 'retry', 'ignore'],
  close: ['close'],
};

/** Dialog buttons shared by every `Dialog` (OK / Cancel / Close). */
const SHARED_DIALOG_BUTTONS = ['ok', 'cancel', 'close'];

/**
 * Groups of labels whose accelerators must not collide. Menus and dialogs are discovered from
 * the key names; the compositions that the UI builds at run time (Scripts menu, Replace dialog
 * embedding the Find fields, message-box button sets, custom prompts) are listed explicitly.
 */
function acceleratorGroups(flat) {
  const groups = new Map();
  const add = (group, key) => {
    if (!flat.has(key)) return;
    if (!groups.has(group)) groups.set(group, new Set());
    groups.get(group).add(key);
  };
  for (const key of flat.keys()) {
    // The File menu's New, Import, and Export submenus (ui/src/app/menus.ts) are menus of their
    // own: their items' accelerators only have to differ from each other.
    if (
      key === 'menu.file.new' ||
      key === 'menu.file.newPackage' ||
      key === 'menu.file.newOcrProject'
    ) {
      add('menu.file.new', key);
      continue;
    }
    const fileSubmenu = /^menu\.file\.(import|export)[A-Z]/.exec(key);
    if (fileSubmenu) {
      add(`menu.file.${fileSubmenu[1]}`, key);
      continue;
    }
    // The OCR menu's 5 submenus (ui/src/app/menus.ts) are separate popup menus; group each
    // submenu's command labels independently from the top-level OCR menu entries.
    if (key.startsWith('menu.ocr.')) {
      const sub = key.slice('menu.ocr.'.length);
      if (sub.startsWith('tool')) {
        add('menu.ocr.tools', key);
        continue;
      }
      if (
        sub === 'analyzeLayout' ||
        sub === 'recognizeArea' ||
        sub === 'reRecognizeArea' ||
        sub === 'extractEmbeddedText' ||
        sub === 'recognizeScope'
      ) {
        add('menu.ocr.recognition', key);
        continue;
      }
      if (sub === 'saveTemplate' || sub === 'manageTemplates' || sub === 'clearAreas') {
        add('menu.ocr.areasTemplates', key);
        continue;
      }
      if (
        sub === 'rotateCw' ||
        sub === 'rotateCcw' ||
        sub === 'rotate180' ||
        sub === 'autoRotate' ||
        sub === 'autoDeskew' ||
        sub === 'splitPage' ||
        sub === 'scanCleanup' ||
        sub === 'resetPageTransforms'
      ) {
        add('menu.ocr.pageTransforms', key);
        continue;
      }
      if (
        sub === 'addPages' ||
        sub === 'insertPagesBefore' ||
        sub === 'insertPagesAfter' ||
        sub === 'insertPageClipboard' ||
        sub === 'replacePageImage' ||
        sub === 'extractPagePng' ||
        sub === 'copyPageImage' ||
        sub === 'deletePages' ||
        sub === 'toggleIgnorePage' ||
        sub === 'markPageAsImage' ||
        sub === 'toggleCover'
      ) {
        add('menu.ocr.pages', key);
        continue;
      }
    }
    const menu = /^menu\.([^.]+)\.(.+)$/.exec(key);
    if (menu) {
      add(menu[2] === 'caption' ? 'menubar' : `menu.${menu[1]}`, key);
      continue;
    }
    if (key.startsWith('scripting.menu.')) {
      add('menu.scripts', key);
      continue;
    }
    if (key.startsWith('tree.menu.')) {
      add('tree.menu', key);
      continue;
    }
    const dialog = /^dialog\.([^.]+)\./.exec(key);
    if (dialog && dialog[1] !== 'buttons') add(`dialog.${dialog[1]}`, key);
  }
  for (const group of [...groups.keys()]) {
    if (!group.startsWith('dialog.')) continue;
    for (const button of SHARED_DIALOG_BUTTONS) add(group, `dialog.buttons.${button}`);
  }
  for (const key of groups.get('dialog.find') ?? []) add('dialog.replace', key);
  for (const [set, buttons] of Object.entries(MESSAGE_BOX_SETS)) {
    for (const button of buttons) add(`messageBox.${set}`, `dialog.buttons.${button}`);
  }
  add('msg.scriptStillRunning', 'msg.scriptWait');
  add('msg.scriptStillRunning', 'msg.scriptCancel');
  return groups;
}

/** Returns `{group, letter, keys: [{key, text}]}` for every accelerator used twice in a group. */
function findAcceleratorConflicts(flat) {
  const conflicts = [];
  for (const [group, keys] of acceleratorGroups(flat)) {
    const byLetter = new Map();
    for (const key of keys) {
      const text = flat.get(key);
      const letter = acceleratorOf(text);
      if (letter === null) continue;
      if (!byLetter.has(letter)) byLetter.set(letter, []);
      byLetter.get(letter).push({ key, text });
    }
    for (const [letter, users] of byLetter) {
      if (users.length > 1) conflicts.push({ group, letter, keys: users });
    }
  }
  return conflicts;
}

function checkAccelerators(catalogues, label, report) {
  for (const [language, flat] of catalogues) {
    for (const { group, letter, keys } of findAcceleratorConflicts(flat)) {
      const list = keys.map(({ key, text }) => `"${key}" ("${text}")`).join(', ');
      report.errors.push(
        `${label}: ${language}: accelerator "${letter}" is used more than once in ${group}: ${list}`,
      );
    }
  }
}

function checkDirectory(dir, options, report) {
  const label = path.relative(ROOT, dir) || '.';
  const catalogues = new Map(); // language -> Map<key, text>, requested languages that exist
  for (const language of options.languages) {
    if (!existsSync(path.join(dir, `${language}.json`))) {
      report.errors.push(`${label}: missing catalogue ${language}.json`);
      continue;
    }
    catalogues.set(language, loadLanguage(dir, language, report));
  }
  if (!catalogues.has(BASE_LANGUAGE)) return; // nothing to compare against
  for (const language of presentLanguages(dir)) {
    if (!options.languages.includes(language)) {
      report.warnings.push(
        `${label}: ${language}.json is not checked (pass --languages ` +
          `${[...options.languages, language].join(',')})`,
      );
    }
  }
  const allowlist = loadAllowlist(dir);
  const others = [...catalogues.keys()].filter((language) => language !== BASE_LANGUAGE);

  // Logical keys: plural families collapse to their base key.
  const logical = new Map(); // language -> Map<base, Map<category|'', text>>
  for (const [language, flat] of catalogues) {
    const map = new Map();
    for (const [key, text] of flat) {
      const { base, category } = splitPlural(key);
      if (!map.has(base)) map.set(base, new Map());
      map.get(base).set(category ?? '', text);
    }
    logical.set(language, map);
  }

  // Key parity: every other language against the base language.
  const base = logical.get(BASE_LANGUAGE);
  for (const language of others) {
    const other = logical.get(language);
    for (const key of base.keys()) {
      if (!other.has(key))
        report.errors.push(`${label}: "${key}" exists in ${BASE_LANGUAGE} but not in ${language}`);
    }
    for (const key of other.keys()) {
      if (!base.has(key))
        report.errors.push(`${label}: "${key}" exists in ${language} but not in ${BASE_LANGUAGE}`);
    }
  }

  // Plural completeness per language (the base language included).
  for (const [language, map] of logical) {
    const required = pluralCategories(language);
    for (const [key, forms] of map) {
      const isPlural = [...forms.keys()].some((category) => category !== '');
      if (!isPlural) continue;
      for (const category of required) {
        if (!forms.has(category)) {
          report.errors.push(
            `${label}: plural "${key}" lacks the "_${category}" form in ${language}`,
          );
        }
      }
      for (const category of forms.keys()) {
        if (category !== '' && !required.has(category)) {
          report.warnings.push(
            `${label}: plural "${key}_${category}" is never used by Intl.PluralRules("${language}")`,
          );
        }
      }
    }
  }

  // Placeholder parity and identical values: every other language against the base language.
  for (const [key, baseForms] of base) {
    for (const language of others) {
      const otherForms = logical.get(language).get(key);
      if (!otherForms) continue;
      const basePlaceholders = new Set();
      const otherPlaceholders = new Set();
      for (const text of baseForms.values())
        for (const p of placeholders(text)) basePlaceholders.add(p);
      for (const text of otherForms.values())
        for (const p of placeholders(text)) otherPlaceholders.add(p);
      if (!sameSet(basePlaceholders, otherPlaceholders)) {
        report.errors.push(
          `${label}: "${key}" placeholders differ: ${BASE_LANGUAGE} ` +
            `{${[...basePlaceholders].join(', ')}} vs ${language} ` +
            `{${[...otherPlaceholders].join(', ')}}`,
        );
      }
      for (const [category, text] of baseForms) {
        const otherText = otherForms.get(category);
        if (otherText === undefined || otherText !== text) continue;
        if (/^\W*$/.test(text.replace(/\{\{[^}]*\}\}/g, ''))) continue; // placeholders / punctuation only
        const fullKey = category ? `${key}_${category}` : key;
        if (allowlist.has(fullKey) || allowlist.has(key)) continue;
        const message = `${label}: "${fullKey}" is identical in ${BASE_LANGUAGE} and ${language}: "${text}"`;
        if (options.strictIdentical) report.errors.push(message);
        else report.warnings.push(message);
      }
    }
  }

  for (const key of allowlist) {
    if (!base.has(splitPlural(key).base)) {
      report.warnings.push(
        `${label}: allow-list entry "${key}" does not exist in ${BASE_LANGUAGE}.json`,
      );
    }
  }

  if (options.accelerators) checkAccelerators(catalogues, label, report);

  const counts = options.languages.map((language) =>
    catalogues.has(language)
      ? `${language}=${catalogues.get(language).size} strings`
      : `${language}=missing`,
  );
  report.summary.push(`${label}: ${counts.join(', ')}, ${base.size} logical keys`);
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    console.error(`i18n-check: ${error.message}`);
    console.error(USAGE);
    process.exit(2);
  }
  const report = { errors: [], warnings: [], summary: [] };
  for (const dir of options.catalogueDirs) checkDirectory(dir, options, report);

  if (!options.quiet) {
    for (const line of report.summary) console.log(line);
    for (const warning of report.warnings) console.warn(`warning: ${warning}`);
  }
  for (const error of report.errors) console.error(`error: ${error}`);
  if (report.errors.length > 0) {
    console.error(
      `i18n-check: ${report.errors.length} error(s), ${report.warnings.length} warning(s)`,
    );
    process.exit(1);
  }
  if (!options.quiet) {
    console.log(
      `i18n-check: OK for ${options.languages.join(', ')} (${report.warnings.length} warning(s))`,
    );
  }
}

main();
