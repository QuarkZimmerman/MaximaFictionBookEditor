#!/usr/bin/env node
/**
 * Feature 028 (`FR-014`, `SC-003`, `SC-004`, `contracts/help-format.md`): automated CI and local
 * verification gate for the bundled offline trilingual Help knowledge base (`help/`).
 *
 * Checks:
 *   1. Manifest schema, unique topic IDs, valid categories & contexts
 *   2. Exact 3-language (`en`, `ru`, `uk`) file & required-section parity, zero orphan files
 *   3. Strict <= 4096 UTF-8 byte ceiling per compiled topic chunk
 *   4. Cross-reference (`related[]`) integrity (no broken IDs, no self-loops)
 *   5. No raw HTML in prose
 *   6. 100% registered menu command coverage against `tests/inventory/menus-hotkeys.json`
 *      (excluding only documented `coverageAllowlist` entries; stale IDs fail)
 *   7. 100% Settings page + Export subtab coverage against `ui/src/dialogs/SettingsDialog.tsx`
 *      and `ui/src/dialogs/settings/ExportsPage.tsx`
 *
 * Usage: node tools/help-check.mjs [--help-dir <dir>] [--repo-root <dir>] [--quiet]
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { HELP_LANGUAGES, loadAndCompileHelpCorpus } from './help/parser.mjs';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function extractRegisteredMenuCommands(menusInventoryPath) {
  const inventory = JSON.parse(readFileSync(menusInventoryPath, 'utf8'));
  const commands = new Set();
  function walk(items) {
    for (const item of items) {
      if (typeof item === 'string') {
        if (item !== '---') commands.add(item);
      } else if (item && Array.isArray(item.items)) {
        walk(item.items);
      }
    }
  }
  for (const menu of inventory.menus ?? []) {
    walk(menu.items ?? []);
  }
  return commands;
}

export function extractRegisteredSettingsKeys(settingsDialogPath, exportsPagePath) {
  const keys = new Set();
  const settingsSrc = readFileSync(settingsDialogPath, 'utf8');
  const pagesMatch = settingsSrc.match(/const\s+PAGES\s*:\s*readonly\s+SettingsPageId\[\]\s*=\s*\[([\s\S]*?)\];/);
  if (!pagesMatch) {
    throw new Error(`Could not locate PAGES array in ${settingsDialogPath}`);
  }
  for (const m of pagesMatch[1].matchAll(/['"]([A-Za-z0-9_]+)['"]/g)) {
    keys.add(`settings.${m[1]}`);
  }

  const exportsSrc = readFileSync(exportsPagePath, 'utf8');
  const formatsMatch = exportsSrc.match(/const\s+FORMATS\s*=\s*\[([\s\S]*?)\]\s*as\s+const/);
  if (!formatsMatch) {
    throw new Error(`Could not locate FORMATS array in ${exportsPagePath}`);
  }
  for (const m of formatsMatch[1].matchAll(/['"]([A-Za-z0-9_]+)['"]/g)) {
    keys.add(`settings.exports.${m[1]}`);
  }
  return keys;
}

export function verifyHelpCorpus({
  repoRoot = DEFAULT_ROOT,
  helpDir = path.join(repoRoot, 'help'),
} = {}) {
  const { manifest, indexes, topics, errors } = loadAndCompileHelpCorpus(helpDir, {
    allowMissing: false,
  });

  if (!manifest) {
    return { ok: false, errors, stats: null };
  }

  // Verify structural parity of optional sections presence & non-empty fields across en/ru/uk.
  for (const entry of manifest.topics ?? []) {
    const enChunk = topics.en[entry.id];
    if (!enChunk) continue;
    for (const lang of HELP_LANGUAGES) {
      if (lang === 'en') continue;
      const localized = topics[lang][entry.id];
      if (!localized) continue;
      if (Boolean(enChunk.options) !== Boolean(localized.options)) {
        errors.push(
          `help/${lang}/${entry.id}.md optional "{#options}" presence differs from help/en/${entry.id}.md`,
        );
      }
      if (Boolean(enChunk.tips) !== Boolean(localized.tips)) {
        errors.push(
          `help/${lang}/${entry.id}.md optional "{#tips}" presence differs from help/en/${entry.id}.md`,
        );
      }
    }
  }

  // Command coverage against tests/inventory/menus-hotkeys.json.
  const menusInventoryPath = path.join(repoRoot, 'tests', 'inventory', 'menus-hotkeys.json');
  const registeredCommands = extractRegisteredMenuCommands(menusInventoryPath);
  const coveredCommands = new Set();
  for (const entry of manifest.topics ?? []) {
    for (const cmd of entry.coversCommands ?? []) {
      if (!registeredCommands.has(cmd)) {
        errors.push(`Topic "${entry.id}" covers stale/unknown menu command "${cmd}"`);
      }
      coveredCommands.add(cmd);
    }
  }
  const allowlistedCommands = new Set();
  for (const item of manifest.coverageAllowlist ?? []) {
    if (!registeredCommands.has(item.commandId)) {
      errors.push(`coverageAllowlist contains stale/unknown menu command "${item.commandId}"`);
    }
    if (coveredCommands.has(item.commandId)) {
      errors.push(
        `Command "${item.commandId}" is both in coversCommands and coverageAllowlist (remove from allowlist)`,
      );
    }
    allowlistedCommands.add(item.commandId);
  }
  for (const cmd of registeredCommands) {
    if (!coveredCommands.has(cmd) && !allowlistedCommands.has(cmd)) {
      errors.push(
        `Registered menu command "${cmd}" is not mapped in any Help topic's coversCommands (or coverageAllowlist)`,
      );
    }
  }

  // Settings coverage against SettingsDialog.tsx + ExportsPage.tsx.
  const settingsDialogPath = path.join(repoRoot, 'ui', 'src', 'dialogs', 'SettingsDialog.tsx');
  const exportsPagePath = path.join(
    repoRoot,
    'ui',
    'src',
    'dialogs',
    'settings',
    'ExportsPage.tsx',
  );
  const registeredSettings = extractRegisteredSettingsKeys(settingsDialogPath, exportsPagePath);
  const coveredSettings = new Set();
  for (const entry of manifest.topics ?? []) {
    for (const settingKey of entry.coversSettings ?? []) {
      if (!registeredSettings.has(settingKey)) {
        errors.push(`Topic "${entry.id}" covers stale/unknown settings key "${settingKey}"`);
      }
      coveredSettings.add(settingKey);
    }
  }
  for (const settingKey of registeredSettings) {
    if (!coveredSettings.has(settingKey)) {
      errors.push(`Registered settings section "${settingKey}" is not mapped in any Help topic's coversSettings`);
    }
  }

  const maxObservedBytes = Math.max(
    0,
    ...HELP_LANGUAGES.flatMap((lang) => indexes[lang].map((item) => item.chunkBytes)),
  );

  return {
    ok: errors.length === 0,
    errors,
    stats: {
      categories: manifest.categories.length,
      topics: manifest.topics.length,
      languages: HELP_LANGUAGES.length,
      commandsTotal: registeredCommands.size,
      commandsCovered: coveredCommands.size,
      commandsAllowlisted: allowlistedCommands.size,
      settingsTotal: registeredSettings.size,
      maxObservedBytes,
    },
  };
}

function main(argv) {
  let repoRoot = DEFAULT_ROOT;
  let helpDir = null;
  let quiet = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--repo-root' && argv[i + 1]) {
      repoRoot = path.resolve(argv[++i]);
    } else if (arg === '--help-dir' && argv[i + 1]) {
      helpDir = path.resolve(argv[++i]);
    } else if (arg === '--quiet') {
      quiet = true;
    } else {
      console.error(`Unknown argument: ${arg}`);
      process.exit(2);
    }
  }
  const result = verifyHelpCorpus({
    repoRoot,
    helpDir: helpDir ?? path.join(repoRoot, 'help'),
  });
  if (!result.ok) {
    for (const err of result.errors) console.error(`help-check: ERROR: ${err}`);
    console.error(`help-check: FAILED (${result.errors.length} error(s))`);
    process.exit(1);
  }
  if (!quiet && result.stats) {
    const s = result.stats;
    console.log(
      `help-check: OK (${s.topics} topics x ${s.languages} languages across ${s.categories} categories; ` +
        `${s.commandsCovered}/${s.commandsTotal} commands mapped + ${s.commandsAllowlisted} allowlisted; ` +
        `${s.settingsTotal}/${s.settingsTotal} settings mapped; max chunk ${s.maxObservedBytes}/4096 bytes)`,
    );
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2));
}
