/**
 * The human summaries of the activity list's `tool.call` entries (feature 005 T055;
 * ai-catalogue §6.16, data-model §5.2; review C14): *Read section 3 "Title" (2 300
 * characters, part 1 of 2)*, *Searched "ё" (12 matches)*, *Replaced paragraph
 * body[1]/section[2]/p[4]*, *Changed the description (titleInfo.genres)*. The entry is the
 * privacy record of what left the computer (US7 scenario 3), so it names the part - element,
 * path, title - and never the text of the book or the values written (`set_description` names
 * its dotted fields only). Every text is localised; the element names come from the catalogue
 * (`ai.activity.element.*`), the paths and titles are the document's own.
 *
 * `callSummary` is written before the call from the arguments alone (the reference resolved
 * against the working copy of the moment); `resultSummary` completes it from the result - the
 * sizes, the match counts, the fields - once the call has answered. Part of the lazy chunk.
 */

import type { TFunction } from 'i18next';

import { gridOfModel } from '@/editor/table/grid';
import type { Document, TableNode } from '@/model/document';

import { indexDocument, pathOf, resolveReference, titleText, type Entry } from './tools/model';

/** What the summaries know about a tool call: its name and its (coerced or raw) arguments. */
export interface SummarisedCall {
  name: string;
  args: Record<string, unknown>;
}

/** The element names the summaries localise; every other element keeps its FB2 name. */
const ELEMENT_KEYS: Record<string, string> = {
  p: 'p',
  section: 'section',
  body: 'body',
  title: 'title',
  'empty-line': 'emptyLine',
  image: 'image',
  poem: 'poem',
  stanza: 'stanza',
  v: 'v',
  cite: 'cite',
  epigraph: 'epigraph',
  subtitle: 'subtitle',
  table: 'table',
  'text-author': 'textAuthor',
  annotation: 'annotation',
};

/** The localised name of an element (`p` → "paragraph"); an unknown one as it is. */
export function elementName(t: TFunction, type: string): string {
  const key = ELEMENT_KEYS[type];
  return key ? t(`ai.activity.element.${key}`) : type;
}

/** The model's arguments as a record (a JSON string parsed when possible, else empty). */
export function argumentsOf(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return {};
    }
  }
  return {};
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** The last `[n]` of a structural path. */
function lastIndex(path: string): string {
  const match = /\[(\d+)\]$/.exec(path);
  return match ? match[1]! : '';
}

/**
 * The telling form of a node: `section 1 "Title"` for a section, `body "notes"` / `body 1` for
 * a body, `paragraph body[1]/section[2]/p[4]` for everything else.
 */
export function nodeLabel(
  t: TFunction,
  node: { type: string; path: string; title?: string; name?: string },
): string {
  const element = elementName(t, node.type);
  if (node.type === 'section') {
    const index = lastIndex(node.path);
    const title = node.title ? ` "${node.title}"` : '';
    return `${element} ${index}${title}`.trim();
  }
  if (node.type === 'body') {
    return node.name ? `${element} "${node.name}"` : `${element} ${lastIndex(node.path)}`.trim();
  }
  return `${element} ${node.path}`;
}

/** `nodeLabel` of an entry of the working copy. */
function entryLabel(t: TFunction, entry: Entry): string {
  const node = entry.node;
  const name = node.attrs?.name;
  return nodeLabel(t, {
    type: node.type,
    path: pathOf(entry),
    title: node.type === 'section' ? titleText(node) : '',
    ...(typeof name === 'string' ? { name } : {}),
  });
}

/** The label of a node reference of the arguments, resolved against `document` when it can be. */
export function referenceLabel(t: TFunction, document: Document, reference: string): string {
  if (!reference) return '';
  let entry: Entry | null;
  try {
    entry = resolveReference(indexDocument(document), reference);
  } catch {
    entry = null;
  }
  return entry ? entryLabel(t, entry) : reference;
}

/**
 * The table a reference of the table tools names (feature 006, Δ§6.16): its structural path - a
 * row or a cell climbed to its table - and its row count; the reference as given when it
 * resolves to no table.
 */
function tableOf(document: Document | null, reference: string): { path: string; rows?: number } {
  if (!document || !reference) return { path: reference };
  let entry: Entry | null;
  try {
    entry = resolveReference(indexDocument(document), reference);
  } catch {
    entry = null;
  }
  if (entry && (entry.node.type === 'td' || entry.node.type === 'th')) entry = entry.parent;
  if (entry && entry.node.type === 'tr') entry = entry.parent;
  if (!entry || entry.node.type !== 'table') return { path: reference };
  return { path: pathOf(entry), rows: gridOfModel(entry.node as unknown as TableNode).height };
}

/** The operation of an `edit_table` call in words (one key per op; attribute names only). */
function tableOperation(t: TFunction, args: Record<string, unknown>): string {
  const op = asString(args.op);
  const amount = (value: unknown) => asNumber(value) ?? 1;
  switch (op) {
    case 'insertRows':
    case 'insertColumns':
      return t(`ai.activity.summary.tableOp.${op}`, { count: amount(args.count) });
    case 'deleteRows':
    case 'moveRows':
    case 'duplicateRows':
      return t(`ai.activity.summary.tableOp.${op}`, { count: amount(args.rows) });
    case 'deleteColumns':
    case 'moveColumns':
    case 'duplicateColumns':
      return t(`ai.activity.summary.tableOp.${op}`, { count: amount(args.columns) });
    case 'merge':
    case 'split':
    case 'repair':
      return t(`ai.activity.summary.tableOp.${op}`);
    case 'setKind':
      return t('ai.activity.summary.tableOp.setKind', { kind: asString(args.kind) });
    case 'setAttributes': {
      const of = asString(args.of);
      const attrs =
        args.attrs && typeof args.attrs === 'object' ? Object.keys(args.attrs as object) : [];
      return t(
        `ai.activity.summary.tableOp.setAttributes.${of === 'rows' || of === 'table' ? of : 'cells'}`,
        { names: attrs.join(', ') },
      );
    }
    default:
      return op;
  }
}

/** The table read's window, when the call names one. */
function windowOf(
  args: Record<string, unknown>,
  rows: number | undefined,
): { from: number; to: number } | null {
  if (args.fromRow === undefined && args.toRow === undefined) return null;
  const from = Number(args.fromRow ?? 1);
  const to = Number(args.toRow ?? rows ?? from);
  return { from, to: rows === undefined ? to : Math.min(to, rows) };
}

/** `NodeInfo` of a result (`{id, path, type, characters?}`) as a label; the id when it is all there is. */
function infoLabel(t: TFunction, info: unknown, document: Document | null): string {
  if (!info || typeof info !== 'object') return '';
  const record = info as Record<string, unknown>;
  const path = asString(record.path);
  const type = asString(record.type);
  const id = asString(record.id);
  if (document && id) {
    const label = referenceLabel(t, document, id);
    if (label !== id) return label;
  }
  if (type && path) return nodeLabel(t, { type, path });
  return path || id;
}

/** Optional Manual OCR context for provisional `callSummary` lines (page number and char count). */
export interface CallSummaryOptions {
  ocrPageNumber?: number;
  ocrCharCount?: number;
}

/**
 * The summary of a call before it runs: what is about to be read or changed, named from the
 * arguments (the reference resolved against the working copy as it stands).
 */
export function callSummary(
  t: TFunction,
  call: SummarisedCall,
  document: Document | null,
  options?: CallSummaryOptions,
): string {
  const { name, args } = call;
  const node = asString(args.node);
  const ref = (value: string) => (document ? referenceLabel(t, document, value) : value);
  switch (name) {
    case 'get_context':
      return t('ai.activity.summary.getContext');
    case 'get_outline':
      return node
        ? t('ai.activity.summary.getOutlineOf', { target: ref(node) })
        : t('ai.activity.summary.getOutline');
    case 'read_part':
      return t('ai.activity.summary.readPart', { target: ref(node) });
    case 'get_selection':
      return t('ai.activity.summary.getSelection');
    case 'get_description':
      return t('ai.activity.summary.getDescription');
    case 'find':
      return t('ai.activity.summary.find', { text: asString(args.text) });
    case 'validate':
      return t('ai.activity.summary.validate');
    case 'get_schema': {
      const element = asString(args.element).trim();
      return element
        ? t('ai.activity.summary.getSchemaElement', { element })
        : t('ai.activity.summary.getSchema');
    }
    case 'set_selection':
      return t('ai.activity.summary.setSelection');
    case 'replace_selection':
      return t('ai.activity.summary.replaceSelection');
    case 'replace_node':
      return t('ai.activity.summary.replaceNode', { target: ref(node) });
    case 'insert_node': {
      const where = asString(args.where);
      const known = where === 'before' || where === 'after' || where === 'append';
      return t('ai.activity.summary.insertNode', {
        where: t(`ai.activity.summary.where.${known ? where : 'after'}`),
        target: ref(node),
      });
    }
    case 'remove_node':
      return t('ai.activity.summary.removeNode', { target: ref(node) });
    case 'set_text':
      return t('ai.activity.summary.setText', { target: ref(node) });
    case 'replace_all':
      return t('ai.activity.summary.replaceAll', { text: asString(args.text) });
    case 'set_description':
      return t('ai.activity.summary.setDescription');
    // Feature 025: Manual OCR area plain-text tools report page/area/char counts only, never text.
    case 'list_ocr_page_areas':
      return t('ocrEditor.ai.listAreasSummary', {
        page: asNumber(args.pageNumber) ?? options?.ocrPageNumber ?? '—',
      });
    case 'get_ocr_area_text':
      return t('ocrEditor.ai.readAreaSummary', {
        page: asNumber(args.pageNumber) ?? options?.ocrPageNumber ?? '—',
        chars: options?.ocrCharCount ?? 0,
      });
    case 'set_ocr_area_text':
      return t('ocrEditor.ai.writeAreaSummary', {
        page: asNumber(args.pageNumber) ?? options?.ocrPageNumber ?? '—',
        chars: asString(args.text).length,
      });
    // Feature 028: Help, deferred group meta-tool, Manual OCR workflow, Font Training, and Batch tools.
    case 'search_help':
      return t('ai.activity.summary.searchHelp', { count: 0 });
    case 'read_help_topic': {
      const ids = Array.isArray(args.ids)
        ? args.ids.filter((id): id is string => typeof id === 'string').join(', ')
        : '';
      return t('ai.activity.summary.readHelpTopic', { ids: ids || '—' });
    }
    case 'enable_tool_group':
      return t('ai.activity.summary.enableToolGroup', { group: asString(args.group) || '—' });
    case 'get_ocr_project_status':
      return t('ai.activity.summary.ocrProjectStatus');
    case 'list_ocr_pages':
      return t('ai.activity.summary.listOcrPages', { count: 0 });
    case 'find_ocr_uncertain_words':
      return t('ai.activity.summary.findOcrUncertain', { count: 0 });
    case 'prepare_ocr_pages':
      return t('ai.activity.summary.prepareOcrPages', {
        action: asString(args.action) || '—',
        count: Array.isArray(args.pageNumbers) ? args.pageNumbers.length : 0,
      });
    case 'manage_ocr_areas':
      return t('ai.activity.summary.manageOcrAreas', { action: asString(args.action) || '—' });
    case 'run_ocr_action':
      return t('ai.activity.summary.runOcrAction', { action: asString(args.action) || '—' });
    case 'get_ocr_accuracy_rules':
      return t('ai.activity.summary.getOcrAccuracy', {
        scope: asString(args.scope) || 'effective',
      });
    case 'update_ocr_accuracy_rules':
      return t('ai.activity.summary.updateOcrAccuracy', { action: asString(args.action) || '—' });
    case 'propose_ocr_generate_fb2':
      return t('ai.activity.summary.proposeOcrGenerateFb2');
    case 'get_ocr_font_training_state':
      return t('ai.activity.summary.getFontTrainingState');
    case 'list_ocr_training_lines':
      return t('ai.activity.summary.listTrainingLines', { count: 0 });
    case 'edit_ocr_training_dataset':
      return t('ai.activity.summary.editTrainingDataset', {
        action: asString(args.action) || '—',
      });
    case 'propose_ocr_font_training_run':
      return t('ai.activity.summary.proposeFontTraining');
    case 'manage_ocr_trained_font':
      return t('ai.activity.summary.manageTrainedFont', { action: asString(args.action) || '—' });
    case 'get_batch_config':
      return t('ai.activity.summary.getBatchConfig');
    case 'update_batch_config':
      return t('ai.activity.summary.updateBatchConfig');
    case 'request_batch_folder_selection':
      return t('ai.activity.summary.requestBatchFolder', { target: asString(args.target) || '—' });
    case 'propose_batch_run':
      return t('ai.activity.summary.proposeBatchRun');
    case 'get_batch_report':
      return t('ai.activity.summary.getBatchReport', {
        filter: asString(args.filter) || 'summary',
      });
    // US6: the script tools name the script id or the resource URI - never a file's content.
    case 'list_scripts': {
      // Feature 007: what the list was narrowed to.
      const query = asString(args.query).trim();
      const group = asString(args.group).trim();
      if (query && group) return t('ai.activity.summary.listScriptsGroupQuery', { group, query });
      if (query) return t('ai.activity.summary.listScriptsQuery', { query });
      if (group) return t('ai.activity.summary.listScriptsGroup', { group });
      return t('ai.activity.summary.listScripts');
    }
    case 'read_script':
      return t('ai.activity.summary.readScript', { id: asString(args.id) });
    case 'read_resource':
      return t('ai.activity.summary.readResource', { uri: asString(args.uri) });
    case 'run_script':
      return t('ai.activity.summary.runScript', { id: asString(args.id) });
    case 'propose_script': {
      const files = Array.isArray(args.files) ? args.files.length : 0;
      return t(
        args.mode === 'modify'
          ? 'ai.activity.summary.modifyScript'
          : 'ai.activity.summary.proposeScript',
        { id: asString(args.id), count: files },
      );
    }
    case 'reload_scripts':
      return t('ai.activity.summary.reloadScripts');
    // Feature 007: the backups of a script.
    case 'list_script_backups':
      return t('ai.activity.summary.listScriptBackups', { id: asString(args.id) });
    case 'restore_script_backup':
      return t('ai.activity.summary.restoreScriptBackup', {
        id: asString(args.id),
        backupId: asString(args.backupId),
      });
    // Feature 006 (US11): the table by its path, the rows of a window, the operation.
    case 'read_table': {
      const table = tableOf(document, asString(args.table));
      const window = windowOf(args, table.rows);
      return window
        ? t('ai.activity.summary.readTableRows', { ...window, target: table.path })
        : t('ai.activity.summary.readTable', { target: table.path });
    }
    case 'edit_table':
      return t('ai.activity.summary.editTable', {
        target: tableOf(document, asString(args.table)).path,
        operation: tableOperation(t, args),
      });
    default:
      return name;
  }
}

/** What `resultSummary` needs beside the result: the part index of a continued read. */
export interface ResultSummaryOptions {
  /** The 1-based index of this part when the read was continued with a cursor. */
  part?: number;
}

/**
 * The summary completed from the result: the characters read and the part of a `read_part`,
 * the match counts of `find` / `replace_all`, the number of elements inserted, the dotted
 * fields `set_description` wrote, the size and the part of a `read_table`; a change whose result
 * carries `tableWarning` adds the tables it left irregular (feature 006). `null` when the result
 * adds nothing to the call summary (an error envelope, a tool without sizes).
 */
export function resultSummary(
  t: TFunction,
  call: SummarisedCall,
  result: Record<string, unknown>,
  document: Document | null,
  options: ResultSummaryOptions = {},
): string | null {
  if ('error' in result) return null;
  const own = ownResultSummary(t, call, result, document, options);
  // Feature 006 (FR-053; Δ§6.16): a change that left tables irregular says so, around the
  // result's summary or, without one, the call's.
  const warning = result.tableWarning as { tables?: unknown } | undefined;
  const count = Array.isArray(warning?.tables) ? warning.tables.length : 0;
  if (count === 0) return own;
  const summary = own ?? (document ? callSummary(t, call, document) : call.name);
  return t('ai.activity.summary.tablesLeftIrregular', { summary, count });
}

function ownResultSummary(
  t: TFunction,
  call: SummarisedCall,
  result: Record<string, unknown>,
  document: Document | null,
  options: ResultSummaryOptions,
): string | null {
  const { name, args } = call;
  switch (name) {
    case 'list_scripts': {
      // Feature 007: the part of the list it got.
      const total = asNumber(result.total);
      const shown = Array.isArray(result.entries) ? result.entries.length : undefined;
      if (total === undefined || shown === undefined || !document) return null;
      return t('ai.activity.summary.listScriptsCount', {
        summary: callSummary(t, call, document),
        shown,
        total,
      });
    }
    case 'read_table': {
      const target = tableOf(document, asString(args.table)).path;
      const rows = asNumber(result.rowCount);
      const columns = asNumber(result.columnCount);
      if (rows === undefined || columns === undefined) return null;
      const window = windowOf(args, rows);
      const part = options.part ?? 1;
      const more = result.more as { remaining?: { rows?: unknown } } | undefined;
      const delivered = Array.isArray(result.rows) ? result.rows.length : 0;
      const left = asNumber(more?.remaining?.rows);
      const parts =
        more && left !== undefined
          ? part + Math.max(1, Math.ceil(left / Math.max(1, delivered)))
          : part > 1
            ? part
            : 0;
      const sized = { target, rows, columns };
      if (parts > 0) {
        return window
          ? t('ai.activity.summary.readTableRowsPart', { ...sized, ...window, part, parts })
          : t('ai.activity.summary.readTablePart', { ...sized, part, parts });
      }
      return window
        ? t('ai.activity.summary.readTableRowsSized', { ...sized, ...window })
        : t('ai.activity.summary.readTableSized', sized);
    }
    case 'read_part': {
      const target = document
        ? referenceLabel(t, document, asString(args.node))
        : infoLabel(t, result.node, null);
      const info = result.node as Record<string, unknown> | undefined;
      const characters = asNumber(info?.characters);
      const more = result.more as Record<string, unknown> | undefined;
      const part = options.part ?? 1;
      if (more && typeof more === 'object') {
        const remaining = more.remaining as Record<string, unknown> | undefined;
        const left = asNumber(remaining?.characters) ?? 0;
        const delivered = deliveredCharacters(result);
        const parts = part + Math.max(1, Math.ceil(left / Math.max(1, delivered)));
        return t('ai.activity.summary.readPartPart', {
          target,
          characters: characters ?? delivered,
          part,
          parts,
        });
      }
      if (part > 1) {
        return t('ai.activity.summary.readPartPart', {
          target,
          characters: characters ?? deliveredCharacters(result),
          part,
          parts: part,
        });
      }
      return characters === undefined
        ? null
        : t('ai.activity.summary.readPartSized', { target, characters });
    }
    case 'find': {
      const total = asNumber(result.total);
      return total === undefined
        ? null
        : t('ai.activity.summary.findCount', { text: asString(args.text), count: total });
    }
    case 'replace_all': {
      const count = asNumber(result.count);
      return count === undefined
        ? null
        : t('ai.activity.summary.replaceAllCount', { text: asString(args.text), count });
    }
    case 'validate': {
      const fresh = Array.isArray(result.newErrors) ? result.newErrors.length : undefined;
      const preExisting = Array.isArray(result.preExistingErrors)
        ? result.preExistingErrors.length
        : undefined;
      return fresh === undefined || preExisting === undefined
        ? null
        : t('ai.activity.summary.validateResult', { new: fresh, preExisting });
    }
    case 'get_schema': {
      if (result.known === false) {
        return t('ai.activity.summary.getSchemaUnknown', { element: asString(result.name) });
      }
      return null;
    }
    case 'insert_node': {
      const nodes = Array.isArray(result.nodes) ? result.nodes : [];
      if (nodes.length === 0) return null;
      const where = asString(args.where);
      const known = where === 'before' || where === 'after' || where === 'append';
      return t('ai.activity.summary.insertNodeCount', {
        count: nodes.length,
        where: t(`ai.activity.summary.where.${known ? where : 'after'}`),
        target: document ? referenceLabel(t, document, asString(args.node)) : asString(args.node),
      });
    }
    case 'remove_node': {
      const removed = infoLabel(t, result.removed, null);
      return removed ? t('ai.activity.summary.removeNode', { target: removed }) : null;
    }
    case 'set_description': {
      const fields = Array.isArray(result.fields)
        ? result.fields.filter((f): f is string => typeof f === 'string')
        : [];
      return fields.length === 0
        ? null
        : t('ai.activity.summary.setDescriptionFields', { fields: fields.join(', ') });
    }
    case 'list_ocr_page_areas': {
      const page = asNumber(result.pageNumber);
      const count = Array.isArray(result.areas) ? result.areas.length : undefined;
      if (page === undefined || count === undefined) return null;
      return t('ocrEditor.ai.listAreasCountSummary', { page, count });
    }
    case 'get_ocr_area_text': {
      const page = asNumber(result.pageNumber);
      const text = typeof result.text === 'string' ? result.text : undefined;
      if (page === undefined || text === undefined) return null;
      return t('ocrEditor.ai.readAreaSummary', { page, chars: text.length });
    }
    case 'set_ocr_area_text': {
      const page = asNumber(result.pageNumber);
      const chars = asNumber(result.charCount);
      if (page === undefined || chars === undefined) return null;
      return t('ocrEditor.ai.writeAreaSummary', { page, chars });
    }
    case 'search_help': {
      const matches = Array.isArray(result.matches) ? result.matches.length : undefined;
      return matches === undefined ? null : t('ai.activity.summary.searchHelp', { count: matches });
    }
    case 'list_ocr_pages': {
      const pages = Array.isArray(result.pages) ? result.pages.length : undefined;
      return pages === undefined ? null : t('ai.activity.summary.listOcrPages', { count: pages });
    }
    case 'find_ocr_uncertain_words': {
      const items = Array.isArray(result.items) ? result.items.length : undefined;
      return items === undefined
        ? null
        : t('ai.activity.summary.findOcrUncertain', { count: items });
    }
    case 'list_ocr_training_lines': {
      const lines = Array.isArray(result.lines) ? result.lines.length : undefined;
      return lines === undefined
        ? null
        : t('ai.activity.summary.listTrainingLines', { count: lines });
    }
    default:
      return null;
  }
}

/** The characters a `read_part` part delivered: the sum of its text blocks, else its XML's length. */
function deliveredCharacters(result: Record<string, unknown>): number {
  if (Array.isArray(result.blocks)) {
    return result.blocks.reduce<number>((sum, block) => {
      const text = block && typeof block === 'object' ? (block as { text?: unknown }).text : '';
      return sum + (typeof text === 'string' ? text.length : 0);
    }, 0);
  }
  return typeof result.xml === 'string' ? result.xml.length : 0;
}

/** The key under which the parts of one continued read are counted (the arguments without the cursor). */
export function continuationKey(call: SummarisedCall): string {
  const { cursor: _cursor, ...rest } = call.args;
  void _cursor;
  return `${call.name}:${JSON.stringify(rest)}`;
}
