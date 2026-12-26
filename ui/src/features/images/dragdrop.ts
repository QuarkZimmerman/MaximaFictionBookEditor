/**
 * Drag-and-drop of image files onto the Body editor (T093, FR-038): document-level
 * `dragover` / `drop` handlers (capture phase, scoped to the mounted editor's DOM so no change
 * to the Body view is needed). The caret moves to the drop position, every dropped image file
 * is uploaded through the core's upload route (`binaryUploadUrl`) and inserted as an image node (inline where the
 * paragraph allows it, otherwise block / section image). While a file drag hovers the editor
 * the `mfbe-drop-target` class is set on it for visual feedback. Feature 006 (US3, FR-025): the
 * handlers act on the active editing target (`imageTargetFor`), so files dropped on a table
 * cell become inline images at the drop point in that cell, in their order, each one undo step.
 * US10 (FR-025, FR-044): a drop on a description field - also one that is not the active one -
 * goes to that field's adapter when the drop point lies in a cell, the caret moved there first.
 */

import { TextSelection } from 'prosemirror-state';

import { fieldTargetFor } from '@/features/tables/target';
import type { AppStore } from '@/model/store';

import type { ImageTarget } from './insert';
import { imageMimeType, isImageType } from './binaries';
import {
  imageFilesFromDataTransfer,
  imageTargetFor,
  pasteImageFile,
  reportImageFailure,
} from './paste';

export const DROP_TARGET_CLASS = 'mfbe-drop-target';

function isFileDrag(data: DataTransfer | null): boolean {
  if (!data) return false;
  return Array.from(data.types ?? []).includes('Files') || (data.files?.length ?? 0) > 0;
}

function hasImageFilesForDragOver(data: DataTransfer | null): boolean {
  if (!data || !isFileDrag(data)) return false;
  // When explicit File objects are attached (synthetic tests / some browsers), inspect directly.
  if (data.files && data.files.length > 0) {
    return Array.from(data.files).some(
      (file) => isImageType(file.type) || Boolean(imageMimeType(file.name)),
    );
  }
  // In real Chromium OS drags, `data.items` exposes file MIME types from Chromium's built-in
  // extension table (images always map to `image/*`, while `.fb2`/`.fb2ocr`/`.xml`/`.zip` do not).
  // Refusing non-image drags during `dragover` lets Chrome-style CEF deliver dropped document
  // `file://` URLs to `MfbeClient::OnOpenURLFromTab` even when dropped directly on the Body editor.
  if (data.items && data.items.length > 0) {
    const fileItems = Array.from(data.items).filter((item) => item.kind === 'file');
    if (fileItems.length > 0) {
      return fileItems.some((item) => isImageType(item.type));
    }
  }
  return true;
}

/** Moves the caret of `target` to the drop coordinates (best effort; a selection only). */
export function moveCaretToPoint(target: ImageTarget, point: { x: number; y: number }): void {
  const view = target.view;
  const state = target.state;
  if (!view || !state) return;
  const found = view.posAtCoords({ left: point.x, top: point.y });
  if (!found) return;
  const pos = Math.max(0, Math.min(found.pos, state.doc.content.size));
  target.setSelection(state.tr.setSelection(TextSelection.near(state.doc.resolve(pos))));
}

/** `dragover`: accept image file drags over the editor. Returns true when handled. */
export function handleImageDragOver(store: AppStore, event: DragEvent): boolean {
  const target = imageTargetFor(store, event.target, { x: event.clientX, y: event.clientY });
  if (isFileDrag(event.dataTransfer) && !hasImageFilesForDragOver(event.dataTransfer)) {
    // ProseMirror (Body, Description, OCR Verification) and CodeMirror (Source XML) call
    // preventDefault() on file drags/drops, which would block Chrome-style CEF from forwarding
    // dropped `.fb2`/`.fbd`/`.fb2ocr`/`.xml`/`.zip` files to `MfbeClient::OnOpenURLFromTab` (or
    // paste raw XML text into Source view). Stop propagation globally without preventing default.
    target?.dom?.classList.remove(DROP_TARGET_CLASS);
    event.stopPropagation();
    return false;
  }
  if (!target) return false;
  if (!hasImageFilesForDragOver(event.dataTransfer)) {
    return false;
  }
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
  target.dom?.classList.add(DROP_TARGET_CLASS);
  return true;
}

export function handleImageDragLeave(store: AppStore, event: DragEvent): void {
  const dom = (fieldTargetFor(event.target) ?? imageTargetFor(store, event.target))?.dom;
  if (!dom) return;
  const related = event.relatedTarget;
  if (related instanceof Node && dom.contains(related)) return;
  dom.classList.remove(DROP_TARGET_CLASS);
}

/**
 * `drop`: uploads the dropped image files and inserts them at the drop position. Returns the
 * promise of the insertion (null when the event was not an image drop into the editor).
 */
export function handleImageDrop(store: AppStore, event: DragEvent): Promise<number> | null {
  const point = { x: event.clientX, y: event.clientY };
  const target = imageTargetFor(store, event.target, point);
  const files = imageFilesFromDataTransfer(event.dataTransfer);
  target?.dom?.classList.remove(DROP_TARGET_CLASS);
  if (files.length === 0) {
    if (isFileDrag(event.dataTransfer)) {
      event.stopPropagation();
    }
    return null;
  }
  if (!target) return null;
  event.preventDefault();
  event.stopPropagation();
  moveCaretToPoint(target, point);
  return (async () => {
    let inserted = 0;
    // One after another, in the dropped order: each file is one insertion and one undo step.
    for (const file of files) {
      try {
        if (await pasteImageFile(store, target, file)) inserted += 1;
      } catch (error) {
        reportImageFailure(store, error);
      }
    }
    return inserted;
  })();
}

/** Installs the drag-and-drop handlers on the document; returns the uninstall function. */
export function installImageDragDrop(store: AppStore, target: Document = document): () => void {
  const onDragEnter = (event: Event) => {
    const dragEvent = event as DragEvent;
    if (isFileDrag(dragEvent.dataTransfer) && !hasImageFilesForDragOver(dragEvent.dataTransfer)) {
      const editorTarget = imageTargetFor(store, dragEvent.target, {
        x: dragEvent.clientX,
        y: dragEvent.clientY,
      });
      editorTarget?.dom?.classList.remove(DROP_TARGET_CLASS);
      dragEvent.stopPropagation();
    }
  };
  const onDragOver = (event: Event) => {
    handleImageDragOver(store, event as DragEvent);
  };
  const onDragLeave = (event: Event) => {
    handleImageDragLeave(store, event as DragEvent);
  };
  const onDrop = (event: Event) => {
    handleImageDrop(store, event as DragEvent);
  };
  target.addEventListener('dragenter', onDragEnter, true);
  target.addEventListener('dragover', onDragOver, true);
  target.addEventListener('dragleave', onDragLeave, true);
  target.addEventListener('drop', onDrop, true);
  return () => {
    target.removeEventListener('dragenter', onDragEnter, true);
    target.removeEventListener('dragover', onDragOver, true);
    target.removeEventListener('dragleave', onDragLeave, true);
    target.removeEventListener('drop', onDrop, true);
  };
}
