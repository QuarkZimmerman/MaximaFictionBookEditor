/**
 * Features 023 & 024 (T021 / T013; contracts/settings.md §3): static entry for
 * File > Export > Export as Document... (DOCX and ODT via 2 file-type filters + independent
 * Save in ZIP archive checkbox). Stays in the main bundle and dynamically loads
 * `./export/docxExportJob` (`docx-export` lazy chunk) only after the user confirms the dialog.
 */
import { createElement } from 'react';

import type { CommandContext, CommandRegistry } from '@/app/commands';
import { startModalJob, type ModalJobHandle } from '@/app/modalJob';
import { docxExportFileTypes } from '@/dialogs/fileTypes';
import { cmdKeys } from '@/features/editing/common';
import { confirmCompletedTarget } from '@/features/file/completedTarget';
import { confirmBookExport } from '@/features/file/exportCheck';
import { keepExportOptions, keptExportOptions } from '@/features/file/keptExportOptions';
import { proposedStem } from '@/features/file/proposedName';
import { PDF_PAGE_SIZES } from '@/features/pdf/pageSizes';
import type { DocumentExportFormat, PdfPageSizeId } from '@/rpc/types';
import { commitPendingSource } from '@/views/source/sourceSession';

import { DocxExportOptions, type DocxExportOptionsChoice } from './DocxExportOptions';
import {
  isDocumentExportFormat,
  isDocxPageSizeId,
  resolveDocxSettings,
  type DocxSettings,
} from './docxSettingsSchema';

export const EXPORT_DOCX_COMMAND = 'file.exportDocx';

export interface DocxExportRun {
  docId: string;
  path: string;
  format: DocumentExportFormat;
  zip: boolean;
  settings: DocxSettings;
  modal: ModalJobHandle;
  cancelled: () => boolean;
}

function folderOf(path: string | null | undefined): string {
  if (!path) return '';
  const at = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  return at >= 0 ? path.slice(0, at + 1) : '';
}

function formatFromTypedExtension(rawPath: string): DocumentExportFormat | null {
  if (/\.odt$/i.test(rawPath)) return 'odt';
  if (/\.docx$/i.test(rawPath)) return 'docx';
  return null;
}

function formatFromFilterIndex(index: number | undefined): DocumentExportFormat | null {
  if (index === 1) return 'odt';
  if (index === 0) return 'docx';
  return null;
}

function finalizeTargetPath(rawPath: string, format: DocumentExportFormat, zip: boolean): string {
  if (zip) {
    return /\.zip$/i.test(rawPath) ? rawPath : `${rawPath.replace(/\.(docx|odt)$/i, '')}.zip`;
  }
  const stripped = rawPath.replace(/\.(docx|odt|zip)$/i, '');
  return `${stripped}.${format}`;
}

const connectedWithDocument = (ctx: CommandContext): boolean =>
  ctx.rpc !== null &&
  ctx.store.getState().connection === 'connected' &&
  ctx.store.getState().document !== null;

export function registerDocxExportFeature(commands: CommandRegistry): void {
  commands.replace({
    id: EXPORT_DOCX_COMMAND,
    group: 'file',
    ...cmdKeys(EXPORT_DOCX_COMMAND, 'menu.file.exportDocx'),
    enabled: connectedWithDocument,
    run: async (ctx) => {
      const { store, rpc } = ctx;
      if (!rpc || (await commitPendingSource(ctx)) === 'error') return;
      const state = store.getState();
      if (!state.document || !state.docId) return;
      const docId = state.docId;
      if (!(await confirmBookExport(ctx)) || store.getState().docId !== docId) return;

      const resolved = resolveDocxSettings(state.settings?.docx);
      const kept = keptExportOptions(docId, 'docx');
      const initFormat: DocumentExportFormat = isDocumentExportFormat(kept?.format)
        ? kept.format
        : resolved.defaultFormat;
      const initPageSize: PdfPageSizeId = isDocxPageSizeId(kept?.pageSize)
        ? kept.pageSize
        : resolved.defaultPageSize;
      const initZip: boolean = kept?.zip ?? resolved.zip;

      const stem = proposedStem(state.document.description, ctx.t('app.untitled'));
      const initExt = initZip ? 'zip' : initFormat;

      const answer = await rpc.call('dialog.saveFile', {
        title: ctx.t('docx.exportTitle'),
        filters: docxExportFileTypes(ctx.t),
        selectedFilter: initFormat === 'odt' ? 1 : 0,
        defaultPath: `${folderOf(state.path)}${stem}.${initExt}`,
        zipChoice: {
          label: ctx.t('docx.zipChoice'),
          checked: initZip,
          rename: 'replace',
        },
        selects: [
          {
            id: 'pageSize',
            label: ctx.t('docx.pageSizeLabel'),
            selected: initPageSize,
            choices: PDF_PAGE_SIZES.map((s) => ({
              value: s.id,
              label: ctx.t(`pdf.sizes.${s.id}`),
            })),
          },
        ],
      });

      if (!answer.path || store.getState().docId !== docId) return;

      const returnedSize = answer.selects?.pageSize;
      let pageSize: PdfPageSizeId | null = isDocxPageSizeId(returnedSize) ? returnedSize : null;
      let zip: boolean | undefined = answer.zip;
      const filterFormat = formatFromFilterIndex(answer.selectedFilter);
      const typedFormat = formatFromTypedExtension(answer.path);
      let format: DocumentExportFormat =
        !(zip ?? initZip) && typedFormat !== null ? typedFormat : (filterFormat ?? initFormat);

      if (pageSize === null || zip === undefined) {
        const asked = await ctx.dialogs.openCustom<DocxExportOptionsChoice | null>((close) =>
          createElement(DocxExportOptions, {
            format,
            pageSize: pageSize ?? initPageSize,
            zip: zip ?? initZip,
            path: answer.path,
            onClose: close,
          }),
        );
        if (!asked) return;
        ({ format, pageSize, zip } = asked);
      } else {
        format = zip ? (filterFormat ?? initFormat) : (typedFormat ?? filterFormat ?? initFormat);
      }

      if (store.getState().docId !== docId) return;

      const finalPath = finalizeTargetPath(answer.path, format, zip);
      if (!(await confirmCompletedTarget(ctx, answer.path, finalPath))) return;
      if (store.getState().docId !== docId) return;

      // Remember choices for this open book once export actually begins (never writes global Settings).
      keepExportOptions(docId, 'docx', { format, pageSize, zip });

      let cancelled = false;
      const modal = startModalJob(ctx.t('docx.exporting'), () => {
        cancelled = true;
      });
      const run: DocxExportRun = {
        docId,
        path: finalPath,
        format,
        zip,
        settings: { ...resolved, defaultFormat: format, defaultPageSize: pageSize, zip },
        modal,
        cancelled: () => cancelled,
      };
      try {
        const { exportDocx } = await import('./export/docxExportJob');
        await exportDocx(ctx, docId, run);
      } catch (error) {
        modal.end();
        throw error;
      }
    },
  });
}
