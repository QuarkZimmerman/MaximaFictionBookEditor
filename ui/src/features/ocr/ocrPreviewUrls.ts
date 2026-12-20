/**
 * Static authenticated preview URL builder for Manual OCR Editor mode
 * (feature 025, T025; contracts/rpc-api.md §6).
 *
 * Lives in the main bundle (`index-*.js`) so static views such as `<OcrCoverPreview />` can render
 * cover thumbnails without importing the lazy `ocr-editor` workspace chunk.
 */

import { resolveToken } from '@/rpc/client';

export type OcrRenderKind = 'thumb' | 'page' | 'cover' | 'page-png' | 'area-png';

export interface OcrRenderUrlOptions {
  /** Requested render DPI for `page` renders (`72..220`). */
  dpi?: number;
  /** Whether to apply non-destructive scan cleanup filters (`true` -> `1`, `false` -> `0`). */
  cleanup?: boolean;
  /** Required when `kind === 'area-png'`. */
  areaId?: string;
  /** Optional base URL override (defaults to `import.meta.env.BASE_URL`). */
  baseUrl?: string;
}

/**
 * Builds an authenticated loopback HTTP render URL for `GET /ocr-project/:sessionId/render`.
 * Always appends the monotonic `rev` cache-buster and the active RPC session token when present.
 */
export function ocrRenderUrl(
  sessionId: string,
  pageId: string,
  kind: OcrRenderKind,
  rev: number,
  opts: OcrRenderUrlOptions = {},
): string {
  const baseUrl = opts.baseUrl ?? import.meta.env.BASE_URL ?? '/';
  const params = new URLSearchParams();
  params.set('pageId', pageId);
  params.set('kind', kind);
  params.set('rev', String(Math.max(0, Math.trunc(Number.isFinite(rev) ? rev : 0))));
  if (opts.dpi !== undefined && Number.isFinite(opts.dpi)) {
    params.set('dpi', String(Math.round(opts.dpi)));
  }
  if (opts.cleanup !== undefined) {
    params.set('cleanup', opts.cleanup ? '1' : '0');
  }
  if (opts.areaId) {
    params.set('areaId', opts.areaId);
  }
  const token = resolveToken();
  if (token) {
    params.set('token', token);
  }
  return `${baseUrl}ocr-project/${encodeURIComponent(sessionId)}/render?${params.toString()}`;
}

/**
 * Builds an authenticated loopback HTTP URL for `GET /ocr-project/:sessionId/training-line/:fontId/:lineId`
 * (feature 027, contracts/rpc-api.md §5). Keeps grayscale PNG line snapshots off JSON-RPC.
 */
export function ocrTrainingLineUrl(
  sessionId: string,
  fontId: string,
  lineId: string,
  rev?: number,
  baseUrl?: string,
): string {
  const root = baseUrl ?? import.meta.env.BASE_URL ?? '/';
  const params = new URLSearchParams();
  const token = resolveToken();
  if (token) {
    params.set('token', token);
  }
  if (rev !== undefined && Number.isFinite(rev)) {
    params.set('rev', String(Math.max(0, Math.trunc(rev))));
  }
  const query = params.toString();
  const path = `${root}ocr-project/${encodeURIComponent(sessionId)}/training-line/${encodeURIComponent(fontId)}/${encodeURIComponent(lineId)}`;
  return query ? `${path}?${query}` : path;
}
