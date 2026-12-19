/**
 * File > Import > Description from FictionBook file... (feature 004 US4; spec FR-030 to
 * FR-036; research R3.2 steps 1-7, data-model §4.3):
 *
 *  1. pending Source text is parsed back first; malformed XML refuses with the usual message;
 *  2. the native open dialog offers the three document types, descriptors selected, in the
 *     folder last used (the core remembers it for every document dialog - FR-053);
 *  3. `doc.readDescription` reads the file as Open does (a job with Open's progress above
 *     2 MB) into a hidden import session; nothing importable is reported and nothing changes;
 *  4. an untouched new document (never saved, description equal to its baseline) takes every
 *     entry silently; otherwise the confirmation dialog lists the entries with unticked
 *     checkboxes and Import takes the ticked ones; Cancel changes nothing;
 *  5. the image data of the chosen covers comes across through `binary.copy` (inside the
 *     core), building the `#old -> #new` map the applied references follow;
 *  6. the result is shown through the Body controller's `showModel` (the blocks follow) or
 *     the store, the Source text reloaded when that view is active, as one undo step holding
 *     the document before and after (the snapshot entry of a script run);
 *  7. the status bar counts the imported entries; the active view stays; the import session
 *     is closed whatever happened.
 *
 * Errors of the read are Open's: 1004 not a FictionBook document, 1001 not well-formed (no
 * Source-only fallback here), 1002 unreadable or missing - one message, the document untouched.
 */

import { withSchemaPersons } from '@/views/description/model';
import i18next from 'i18next';
import { createElement } from 'react';

import type { CommandContext } from '@/app/commands';
import { describeError, isClientSideError, logUiError } from '@/app/diagnostics';
import { bookOpenFileTypes } from '@/dialogs/fileTypes';
import { showArchiveBookChooser } from '@/dialogs/show';
import { archiveErrorMessage } from '@/features/file/fileCommands';
import type { Document } from '@/model/document';
import { actions } from '@/model/store';
import { RpcError } from '@/rpc/client';
import { RpcErrorCode, type DocParseErrorData, type FileFilter } from '@/rpc/types';
import { getBodyController, hasBodyController } from '@/views/body/bodyEditor';
import { getSourceEditor } from '@/views/source/sourceEditor';
import { commitPendingSource } from '@/views/source/sourceSession';

import {
  applyPackageCoverToDocument,
  clearPackageCoverFromDocument,
  hasNonEmptyDescription,
  importSinglePackageCover,
} from '@/features/package';
import { ImportDescriptionDialog } from './ImportDescriptionDialog';
import {
  applyEntries,
  importableEntries,
  type ImportableEntry,
  type ReadDescriptionResult,
} from './importEntries';
import { isUntouchedNewDocument } from './untouched';

/**
 * The open dialog's types: all supported book/archive kinds (`*.fb2;*.fbd;*.zip`) first and
 * selected by default, followed by individual `.fb2`, `.fbd`, `.zip`, and All files.
 */
export function importFileTypes(t: CommandContext['t']): FileFilter[] {
  return bookOpenFileTypes(t);
}

function fileName(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

/** The reason of a failed call for a message: the core's `data.reason`, else the error's text. */
export function errorReason(error: unknown): string {
  if (error instanceof RpcError) {
    const data = error.data as { reason?: unknown } | undefined;
    if (data && typeof data.reason === 'string' && data.reason) return data.reason;
    // Stable RPC error names (`doc.ioError`, ...) have catalogue entries.
    const key = `error.${error.message}`;
    if (i18next.exists(key)) return i18next.t(key, { ...(error.data as object) });
    return error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

/** The message of a failed read (FR-031: "a message names the problem"). */
function failureText(ctx: CommandContext, path: string, error: unknown): string {
  const archiveMessage = archiveErrorMessage(ctx.t, error, path);
  if (archiveMessage) return archiveMessage;
  if (error instanceof RpcError && error.code === RpcErrorCode.docNotFictionBook) {
    return ctx.t('msg.notFictionBook', { path });
  }
  if (error instanceof RpcError && error.code === RpcErrorCode.docParseError) {
    const data = (error.data ?? {}) as Partial<DocParseErrorData>;
    return ctx.t('msg.xmlParseError', {
      where: fileName(path),
      line: typeof data.line === 'number' ? data.line : 0,
      column: typeof data.column === 'number' ? data.column : 0,
      message: typeof data.message === 'string' ? data.message : error.message,
    });
  }
  return ctx.t('msg.openFailed', { path, reason: errorReason(error) });
}

/** Shows `document` in the editors and the store without switching the view (FR-035). */
function show(ctx: CommandContext, document: Document): void {
  const { store } = ctx;
  if (store.getState().editorMode !== 'package' && hasBodyController(store)) {
    getBodyController(store).showModel(document);
  } else {
    actions.updateDocument(store, document);
  }
  if (store.getState().activeView === 'source') {
    // The Source view loads its text on mount only: without the reload its stale text would
    // be parsed back over the import at the next commit.
    void getSourceEditor(store)?.load(ctx);
  }
}

/**
 * Copies the image data the chosen entries refer to from the import session into the open
 * document; returns the `#old -> #new` map and the metadata of the binaries added.
 */
export async function copyBinaries(
  ctx: CommandContext,
  docId: string,
  importId: string,
  entries: readonly ImportableEntry[],
): Promise<{ map: Map<string, string>; added: Document['binaries'] }> {
  const rpc = ctx.rpc!;
  const map = new Map<string, string>();
  const added: Document['binaries'] = [];
  const hrefs = new Set<string>();
  for (const entry of entries) for (const href of entry.hrefs) hrefs.add(href);
  for (const href of hrefs) {
    const meta = await rpc.call('binary.copy', { docId, fromDocId: importId, id: href.slice(1) });
    map.set(href, `#${meta.id}`);
    if (!meta.existing) {
      const stored: Document['binaries'][number] & { existing?: boolean } = { ...meta };
      delete stored.existing;
      added.push(stored);
    }
  }
  return { map, added };
}

/** The whole flow of the Import command; resolves once the status bar reports the outcome. */
export async function importDescription(ctx: CommandContext): Promise<boolean> {
  const { store, rpc } = ctx;
  if (!rpc) return false;
  if ((await commitPendingSource(ctx)) === 'error') return false;
  const state = store.getState();
  if (!state.document || !state.docId) return false;
  const docId = state.docId;

  const { paths } = await rpc.call('dialog.openFile', {
    title: ctx.t('cmd.file.importDescription.tooltip'),
    filters: importFileTypes(ctx.t),
    selectedFilter: 0,
  });
  const path = paths[0];
  if (!path) return false;

  let read: ReadDescriptionResult;
  try {
    let response = await rpc.runJob(
      'doc.readDescription',
      { docId, path },
      { onProgress: (progress) => actions.setProgress(store, progress) },
    );
    if ('needsChoice' in response) {
      actions.setProgress(store, null);
      const chosen = await showArchiveBookChooser(
        ctx.dialogs,
        response.needsChoice,
        fileName(path),
      );
      if (chosen === null) return false;
      response = await rpc.runJob(
        'doc.readDescription',
        { docId, path, entry: chosen },
        { onProgress: (progress) => actions.setProgress(store, progress) },
      );
      if ('needsChoice' in response) return false;
    }
    read = response;
  } catch (error) {
    if (isClientSideError(error)) {
      void logUiError(rpc, {
        code: 'transfer.importFailed',
        ...describeError(error),
        context: { docId, path },
      });
    }
    await ctx.dialogs.showMessage({
      text: failureText(ctx, path, error),
      caption: ctx.t('dialog.error.caption'),
      icon: 'error',
      testId: 'dialog-import-failed',
    });
    return false;
  } finally {
    actions.setProgress(store, null);
  }

  try {
    const isPackage = store.getState().editorMode === 'package';
    const rawEntries = importableEntries(read);
    const entries = isPackage
      ? rawEntries.filter((entry) => entry.key !== 'srcTitleInfo.coverpage')
      : rawEntries;
    if (entries.length === 0) {
      await ctx.dialogs.showMessage({
        text: ctx.t('transfer.import.nothing', { path }),
        caption: ctx.t('app.name'),
        icon: 'info',
        testId: 'dialog-import-nothing',
      });
      return false;
    }

    let chosen: ImportableEntry[];
    const untouched = isPackage
      ? !hasNonEmptyDescription(store.getState().document!)
      : isUntouchedNewDocument(store.getState());
    if (untouched) {
      chosen = entries;
    } else {
      const ticked = await ctx.dialogs.openCustom<string[] | null>((close) =>
        createElement(ImportDescriptionDialog, {
          importId: read.importId,
          entries,
          onClose: close,
        }),
      );
      if (!ticked || ticked.length === 0) return false;
      const wanted = new Set(ticked);
      chosen = entries.filter((entry) => wanted.has(entry.key));
    }

    // The document may have been replaced while the dialog was up (a reload after an
    // external change); the import then leaves it alone.
    const before = store.getState().document;
    if (!before || store.getState().docId !== docId) return false;

    let after: Document;
    if (isPackage) {
      // Package mode enforces the single `cover.<ext>` Hybrid invariant (FR-014, FR-017):
      // clamp imported covers to at most the first valid cover binary, dropping extra images.
      const coverEntry = chosen.find((e) => e.key === 'titleInfo.coverpage');
      const map = new Map<string, string>();
      const preferred =
        store.getState().settings?.other.pasteImageFormat === 'png' ? 'png' : 'jpeg';
      let importedCover: Document['binaries'][number] | null = null;
      let clearExistingCover = false;

      if (coverEntry) {
        const firstHref = coverEntry.hrefs.find((h) => h.startsWith('#') && h.length > 1);
        if (firstHref) {
          importedCover = await importSinglePackageCover(
            rpc,
            docId,
            read.importId,
            firstHref.slice(1),
            before.binaries.map((b) => b.id),
            preferred,
          );
          map.set(firstHref, `#${importedCover.id}`);
        } else {
          for (const b of before.binaries) {
            await rpc
              .call('binary.remove', { docId, id: b.id, force: true })
              .catch(() => undefined);
          }
          clearExistingCover = true;
        }
      }

      const appliedDesc = withSchemaPersons(
        applyEntries(
          before.description,
          read,
          chosen.map((entry) => entry.key),
          map,
        ),
      );
      let candidate: Document = {
        ...before,
        description: appliedDesc,
      };
      if (importedCover) {
        candidate = applyPackageCoverToDocument(candidate, importedCover);
      } else if (clearExistingCover) {
        candidate = clearPackageCoverFromDocument(candidate);
      } else {
        // Cover was not selected for import: keep existing cover and strip any srcTitleInfo cover.
        if (candidate.description.srcTitleInfo) {
          candidate = {
            ...candidate,
            description: {
              ...candidate.description,
              srcTitleInfo: { ...candidate.description.srcTitleInfo, coverpage: [] },
            },
          };
        }
      }
      after = candidate;
    } else {
      const { map, added } = await copyBinaries(ctx, docId, read.importId, chosen);
      after = {
        ...before,
        // Feature 011 (FR-003): the persons of an imported description take the schema's forms.
        description: withSchemaPersons(
          applyEntries(
            before.description,
            read,
            chosen.map((entry) => entry.key),
            map,
          ),
        ),
        binaries: [...before.binaries, ...added],
      };
    }
    // One undo step independent of any view history, recorded against the view the import
    // was made in (undoing it brings that view back, as every undo does).
    const view = store.getState().activeView;
    show(ctx, after);
    ctx.undo.recordSnapshot(view, ctx.t('transfer.import.undoLabel'), {
      undo: () => show(ctx, before),
      redo: () => show(ctx, after),
    });
    actions.setStatusMessage(store, ctx.t('transfer.import.done', { count: chosen.length }));
    return true;
  } catch (error) {
    if (isClientSideError(error)) {
      void logUiError(rpc, {
        code: 'transfer.importFailed',
        ...describeError(error),
        context: { docId, path },
      });
    }
    await ctx.dialogs.showMessage({
      text: failureText(ctx, path, error),
      caption: ctx.t('dialog.error.caption'),
      icon: 'error',
      testId: 'dialog-import-failed',
    });
    return false;
  } finally {
    await rpc.call('doc.close', { docId: read.importId }).catch(() => {});
  }
}
