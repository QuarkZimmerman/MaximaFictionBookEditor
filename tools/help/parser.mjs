/**
 * Feature 028 (`FR-008`–`FR-014`, `contracts/help-format.md`): zero-dependency parser and chunk
 * compiler for the bundled offline trilingual Help knowledge base (`help/manifest.json` +
 * `help/<lang>/<topic-id>.md`).
 *
 * Shared by both the Vite virtual-module plugin (`ui/vite.config.ts`) and the CI verification gate
 * (`tools/help-check.mjs`). No external dependencies beyond Node.js >= 20.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

export const HELP_SCHEMA_VERSION = 1;
export const HELP_LANGUAGES = ['en', 'ru', 'uk'];
export const HELP_MAX_CHUNK_BYTES = 4096;
export const HELP_ALLOWED_CONTEXTS = new Set([
  'global',
  'fb2',
  'package',
  'ocr',
  'font_training',
  'batch',
  'settings',
]);
export const HELP_ALLOWED_SECTIONS = new Set(['what-it-is', 'how-to-use-it', 'options', 'tips']);
const TOPIC_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const RAW_HTML_RE = /<\/?[A-Za-z][A-Za-z0-9-]*(?:\s[^>]*)?>/;

export function utf8Bytes(text) {
  return Buffer.byteLength(text, 'utf8');
}

/**
 * Strips inline backtick code spans before scanning for raw HTML tags so literal FB2/XML tags
 * documented inside code spans (e.g. `` `<description>` ``) remain allowed while raw HTML in
 * prose is rejected.
 */
function hasDisallowedRawHtml(text) {
  const withoutCodeSpans = text.replace(/`[^`]*`/g, '');
  return RAW_HTML_RE.test(withoutCodeSpans);
}

/**
 * Parses the strict frontmatter + `{#section-key}` Markdown grammar of `contracts/help-format.md`.
 * Throws an `Error` with file/line context on any grammar or safety violation.
 */
export function parseHelpTopicMarkdown(raw, { id, language, category, contexts, related, filePath }) {
  const normalized = raw.replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) {
    throw new Error(`${filePath}: missing opening YAML frontmatter delimiter "---"`);
  }
  const endIdx = normalized.indexOf('\n---\n', 4);
  if (endIdx < 0) {
    throw new Error(`${filePath}: missing closing YAML frontmatter delimiter "---"`);
  }
  const frontmatterBlock = normalized.slice(4, endIdx);
  const body = normalized.slice(endIdx + 5);

  let title = '';
  let summary = '';
  const keywords = [];
  let currentListKey = null;

  const fmLines = frontmatterBlock.split('\n');
  for (let i = 0; i < fmLines.length; i += 1) {
    const line = fmLines[i];
    if (!line.trim()) continue;
    const listMatch = line.match(/^\s*-\s+(.*)$/);
    if (listMatch) {
      if (currentListKey !== 'keywords') {
        throw new Error(`${filePath}: unexpected list item at frontmatter line ${i + 2}`);
      }
      const value = unquoteScalar(listMatch[1].trim());
      if (!value) {
        throw new Error(`${filePath}: empty keyword at frontmatter line ${i + 2}`);
      }
      keywords.push(value);
      continue;
    }
    const kvMatch = line.match(/^([A-Za-z0-9_]+):\s*(.*)$/);
    if (!kvMatch) {
      throw new Error(`${filePath}: malformed frontmatter line ${i + 2}: "${line}"`);
    }
    const key = kvMatch[1];
    const value = kvMatch[2].trim();
    if (key === 'title') {
      currentListKey = null;
      title = unquoteScalar(value);
    } else if (key === 'summary') {
      currentListKey = null;
      summary = unquoteScalar(value);
    } else if (key === 'keywords') {
      if (value.startsWith('[') && value.endsWith(']')) {
        currentListKey = null;
        for (const item of value.slice(1, -1).split(',')) {
          const cleaned = unquoteScalar(item.trim());
          if (cleaned) keywords.push(cleaned);
        }
      } else if (value === '') {
        currentListKey = 'keywords';
      } else {
        throw new Error(`${filePath}: "keywords" must be a YAML list at line ${i + 2}`);
      }
    } else {
      throw new Error(`${filePath}: unknown frontmatter key "${key}" at line ${i + 2}`);
    }
  }

  if (!title) throw new Error(`${filePath}: frontmatter "title" is required`);
  if (title.length > 120) {
    throw new Error(`${filePath}: frontmatter "title" exceeds 120 characters (${title.length})`);
  }
  if (!summary) throw new Error(`${filePath}: frontmatter "summary" is required`);
  if (summary.length > 240) {
    throw new Error(`${filePath}: frontmatter "summary" exceeds 240 characters (${summary.length})`);
  }
  if (keywords.length < 2 || keywords.length > 12) {
    throw new Error(`${filePath}: frontmatter "keywords" must contain 2..12 items (got ${keywords.length})`);
  }
  if (hasDisallowedRawHtml(title) || hasDisallowedRawHtml(summary)) {
    throw new Error(`${filePath}: raw HTML is prohibited in frontmatter`);
  }

  // Parse ## Localized Heading {#section-key} blocks.
  const sections = new Map();
  let activeKey = null;
  let activeLines = [];
  const bodyLines = body.split('\n');
  for (let i = 0; i < bodyLines.length; i += 1) {
    const line = bodyLines[i];
    const headingMatch = line.match(/^##\s+.+?\s+\{#([a-z0-9-]+)\}\s*$/);
    if (headingMatch) {
      if (activeKey !== null) sections.set(activeKey, activeLines.join('\n').trim());
      const key = headingMatch[1];
      if (!HELP_ALLOWED_SECTIONS.has(key)) {
        throw new Error(`${filePath}: unknown section anchor "{#${key}}"`);
      }
      if (sections.has(key)) {
        throw new Error(`${filePath}: duplicate section anchor "{#${key}}"`);
      }
      activeKey = key;
      activeLines = [];
      continue;
    }
    if (/^##\s+/.test(line)) {
      throw new Error(
        `${filePath}: level-2 heading missing required "{#section-key}" anchor: "${line}"`,
      );
    }
    if (activeKey === null) {
      if (line.trim() !== '') {
        throw new Error(`${filePath}: content found before first "## ... {#what-it-is}" section`);
      }
      continue;
    }
    if (hasDisallowedRawHtml(line)) {
      throw new Error(`${filePath}: raw HTML tag found in section "${activeKey}": "${line.trim()}"`);
    }
    activeLines.push(line);
  }
  if (activeKey !== null) sections.set(activeKey, activeLines.join('\n').trim());

  const whatItIsRaw = sections.get('what-it-is') ?? '';
  const howToUseRaw = sections.get('how-to-use-it') ?? '';
  if (!whatItIsRaw) throw new Error(`${filePath}: required section "{#what-it-is}" is missing or empty`);
  if (!howToUseRaw) throw new Error(`${filePath}: required section "{#how-to-use-it}" is missing or empty`);

  const whatItIs = splitParagraphs(whatItIsRaw);
  const howToUse = parseStepsOrBullets(howToUseRaw);
  if (whatItIs.length === 0) throw new Error(`${filePath}: "{#what-it-is}" has no paragraphs`);
  if (howToUse.length === 0) throw new Error(`${filePath}: "{#how-to-use-it}" has no steps`);

  const chunk = {
    id,
    language,
    category,
    contexts: [...contexts],
    title,
    summary,
    keywords,
    whatItIs,
    howToUse,
    related: [...related],
  };

  if (sections.has('options')) {
    const optionsRaw = sections.get('options') ?? '';
    const options = parseOptions(optionsRaw, filePath);
    if (options.length === 0) throw new Error(`${filePath}: "{#options}" section is empty`);
    chunk.options = options;
  }

  if (sections.has('tips')) {
    const tipsRaw = sections.get('tips') ?? '';
    const tips = parseStepsOrBullets(tipsRaw);
    if (tips.length === 0) throw new Error(`${filePath}: "{#tips}" section is empty`);
    chunk.tips = tips;
  }

  const chunkBytes = Buffer.byteLength(JSON.stringify(chunk), 'utf8');
  if (chunkBytes > HELP_MAX_CHUNK_BYTES) {
    throw new Error(
      `${filePath}: compiled chunk is ${chunkBytes} UTF-8 bytes (exceeds limit ${HELP_MAX_CHUNK_BYTES})`,
    );
  }

  return chunk;
}

function unquoteScalar(value) {
  if (
    (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
    (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
  ) {
    return value.slice(1, -1).replace(/\\"/g, '"').replace(/\\'/g, "'");
  }
  return value;
}

function splitParagraphs(block) {
  return block
    .split(/\n\s*\n/)
    .map((p) => p.replace(/\s*\n\s*/g, ' ').trim())
    .filter(Boolean);
}

function parseStepsOrBullets(block) {
  const lines = block.split('\n');
  const items = [];
  let current = '';
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      if (current) {
        items.push(current);
        current = '';
      }
      continue;
    }
    const itemMatch = line.match(/^(?:\d+\.\s+|[-*]\s+)(.+)$/);
    if (itemMatch) {
      if (current) items.push(current);
      current = itemMatch[1].trim();
    } else if (current) {
      current = `${current} ${line}`;
    } else {
      current = line;
    }
  }
  if (current) items.push(current);
  return items;
}

function parseOptions(block, filePath) {
  const rawItems = parseStepsOrBullets(block);
  const options = [];
  for (const item of rawItems) {
    const match = item.match(/^\*\*([^*]+)\*\*:\s*(.+)$/);
    if (!match) {
      throw new Error(
        `${filePath}: "{#options}" entries must follow "- **Name**: Description" (got "${item}")`,
      );
    }
    options.push({ name: match[1].trim(), description: match[2].trim() });
  }
  return options;
}

/**
 * Loads, validates, and compiles the entire Help knowledge base under `helpDir`.
 * Returns `{ manifest, indexes, topics, errors }` without throwing on validation findings when
 * `collectErrors` is true (used by `tools/help-check.mjs`).
 */
export function loadAndCompileHelpCorpus(helpDir, { allowMissing = false } = {}) {
  const manifestPath = path.join(helpDir, 'manifest.json');
  if (!existsSync(manifestPath)) {
    if (allowMissing) {
      return {
        manifest: {
          schemaVersion: HELP_SCHEMA_VERSION,
          maxChunkBytes: HELP_MAX_CHUNK_BYTES,
          languages: [...HELP_LANGUAGES],
          categories: [],
          topics: [],
          coverageAllowlist: [],
        },
        indexes: { en: [], ru: [], uk: [] },
        topics: { en: {}, ru: {}, uk: {} },
        errors: [],
      };
    }
    return {
      manifest: null,
      indexes: { en: [], ru: [], uk: [] },
      topics: { en: {}, ru: {}, uk: {} },
      errors: [`Missing Help manifest: ${manifestPath}`],
    };
  }

  const errors = [];
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    return {
      manifest: null,
      indexes: { en: [], ru: [], uk: [] },
      topics: { en: {}, ru: {}, uk: {} },
      errors: [`Invalid JSON in ${manifestPath}: ${err instanceof Error ? err.message : String(err)}`],
    };
  }

  if (manifest.schemaVersion !== HELP_SCHEMA_VERSION) {
    errors.push(`manifest.schemaVersion must be ${HELP_SCHEMA_VERSION} (got ${manifest.schemaVersion})`);
  }
  const maxChunkBytes =
    typeof manifest.maxChunkBytes === 'number' && manifest.maxChunkBytes > 0
      ? Math.min(manifest.maxChunkBytes, HELP_MAX_CHUNK_BYTES)
      : HELP_MAX_CHUNK_BYTES;
  if (manifest.maxChunkBytes !== HELP_MAX_CHUNK_BYTES) {
    errors.push(`manifest.maxChunkBytes must be ${HELP_MAX_CHUNK_BYTES} (got ${manifest.maxChunkBytes})`);
  }
  if (
    !Array.isArray(manifest.languages) ||
    manifest.languages.length !== HELP_LANGUAGES.length ||
    HELP_LANGUAGES.some((lang, i) => manifest.languages[i] !== lang)
  ) {
    errors.push(`manifest.languages must be exactly ${JSON.stringify(HELP_LANGUAGES)}`);
  }

  const categoryIds = new Set();
  if (!Array.isArray(manifest.categories) || manifest.categories.length === 0) {
    errors.push('manifest.categories must be a non-empty array');
  } else {
    for (const cat of manifest.categories) {
      if (!cat || typeof cat.id !== 'string' || !TOPIC_ID_RE.test(cat.id)) {
        errors.push(`Invalid category id: ${JSON.stringify(cat?.id)}`);
        continue;
      }
      if (categoryIds.has(cat.id)) errors.push(`Duplicate category id: "${cat.id}"`);
      categoryIds.add(cat.id);
      if (typeof cat.order !== 'number' || !Number.isInteger(cat.order)) {
        errors.push(`Category "${cat.id}" must have integer order`);
      }
      for (const lang of HELP_LANGUAGES) {
        if (!cat.titles?.[lang] || typeof cat.titles[lang] !== 'string') {
          errors.push(`Category "${cat.id}" missing titles.${lang}`);
        }
        if (!cat.descriptions?.[lang] || typeof cat.descriptions[lang] !== 'string') {
          errors.push(`Category "${cat.id}" missing descriptions.${lang}`);
        }
      }
    }
  }

  const topicIds = new Set();
  const manifestTopics = Array.isArray(manifest.topics) ? manifest.topics : [];
  if (manifestTopics.length === 0) {
    errors.push('manifest.topics must be a non-empty array');
  }
  for (const entry of manifestTopics) {
    if (!entry || typeof entry.id !== 'string' || !TOPIC_ID_RE.test(entry.id)) {
      errors.push(`Invalid topic id: ${JSON.stringify(entry?.id)}`);
      continue;
    }
    if (topicIds.has(entry.id)) errors.push(`Duplicate topic id: "${entry.id}"`);
    topicIds.add(entry.id);
    if (!categoryIds.has(entry.category)) {
      errors.push(`Topic "${entry.id}" references unknown category "${entry.category}"`);
    }
    if (typeof entry.order !== 'number' || !Number.isInteger(entry.order)) {
      errors.push(`Topic "${entry.id}" must have integer order`);
    }
    if (!Array.isArray(entry.contexts) || entry.contexts.length === 0) {
      errors.push(`Topic "${entry.id}" must have at least one context tag`);
    } else {
      for (const ctx of entry.contexts) {
        if (!HELP_ALLOWED_CONTEXTS.has(ctx)) {
          errors.push(`Topic "${entry.id}" has unknown context "${ctx}"`);
        }
      }
    }
    if (!Array.isArray(entry.related)) {
      errors.push(`Topic "${entry.id}" must have array "related"`);
    }
    if (!Array.isArray(entry.coversCommands)) {
      errors.push(`Topic "${entry.id}" must have array "coversCommands"`);
    }
    if (!Array.isArray(entry.coversSettings)) {
      errors.push(`Topic "${entry.id}" must have array "coversSettings"`);
    }
  }

  // Validate related[] links after collecting all topicIds.
  for (const entry of manifestTopics) {
    if (!entry || !Array.isArray(entry.related)) continue;
    const seenRelated = new Set();
    for (const rel of entry.related) {
      if (rel === entry.id) {
        errors.push(`Topic "${entry.id}" lists itself in related[]`);
      } else if (!topicIds.has(rel)) {
        errors.push(`Topic "${entry.id}" references unknown related topic "${rel}"`);
      } else if (seenRelated.has(rel)) {
        errors.push(`Topic "${entry.id}" duplicates "${rel}" in related[]`);
      }
      seenRelated.add(rel);
    }
  }

  // Validate coverageAllowlist shape.
  if (!Array.isArray(manifest.coverageAllowlist)) {
    errors.push('manifest.coverageAllowlist must be an array');
  } else {
    for (const item of manifest.coverageAllowlist) {
      if (!item || typeof item.commandId !== 'string' || !item.commandId.trim()) {
        errors.push(`Invalid coverageAllowlist entry: ${JSON.stringify(item)}`);
      }
      if (!item || typeof item.reason !== 'string' || !item.reason.trim()) {
        errors.push(`coverageAllowlist entry "${item?.commandId}" must include a non-empty reason`);
      }
    }
  }

  const indexes = { en: [], ru: [], uk: [] };
  const topics = { en: {}, ru: {}, uk: {} };

  // Check for orphan .md files in each language directory and parse every manifest topic.
  for (const lang of HELP_LANGUAGES) {
    const langDir = path.join(helpDir, lang);
    if (!existsSync(langDir)) {
      errors.push(`Missing Help language directory: ${langDir}`);
      continue;
    }
    const filesOnDisk = readdirSync(langDir)
      .filter((name) => name.endsWith('.md'))
      .map((name) => name.slice(0, -3));
    for (const fileId of filesOnDisk) {
      if (!topicIds.has(fileId)) {
        errors.push(`Orphan Help topic file not listed in manifest.json: help/${lang}/${fileId}.md`);
      }
    }

    for (const entry of manifestTopics) {
      const filePath = path.join(langDir, `${entry.id}.md`);
      if (!existsSync(filePath)) {
        errors.push(`Missing localized Help file: help/${lang}/${entry.id}.md`);
        continue;
      }
      try {
        const raw = readFileSync(filePath, 'utf8');
        const chunk = parseHelpTopicMarkdown(raw, {
          id: entry.id,
          language: lang,
          category: entry.category,
          contexts: entry.contexts,
          related: entry.related,
          filePath: `help/${lang}/${entry.id}.md`,
        });
        const chunkBytes = utf8Bytes(JSON.stringify(chunk));
        if (chunkBytes > maxChunkBytes) {
          errors.push(
            `help/${lang}/${entry.id}.md exceeds ${maxChunkBytes}-byte ceiling (${chunkBytes} bytes)`,
          );
        }
        topics[lang][entry.id] = chunk;
        indexes[lang].push({
          id: entry.id,
          category: entry.category,
          order: entry.order,
          contexts: [...entry.contexts],
          title: chunk.title,
          summary: chunk.summary,
          keywords: chunk.keywords,
          related: [...entry.related],
          chunkBytes,
        });
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
      }
    }
  }

  return { manifest, indexes, topics, errors };
}
