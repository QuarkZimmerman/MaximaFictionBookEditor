/**
 * Feature 028 (`FR-003`, `FR-007`, `FR-029`, `SC-002`, `SC-006`): shared payload-size bounds and
 * privacy sanitization helpers for MCP tool responses.
 *
 * Lives under `src/ai/tools/` so it stays inside the lazy `ai-assistant` chunk.
 */

export const MAX_TOOL_RESPONSE_BYTES = 16_384;
export const MAX_HELP_SEARCH_BYTES = 8_192;
export const MAX_HELP_CHUNK_BYTES = 4_096;

const encoder = new TextEncoder();

export function utf8ByteLength(text: string): number {
  return encoder.encode(text).length;
}

/**
 * Truncates a string cleanly on UTF-16 codepoint boundaries so its UTF-8 encoding fits within
 * `maxBytes` (appending `ellipsis` when truncated).
 */
export function truncateUtf8(text: string, maxBytes: number, ellipsis = '…'): string {
  if (maxBytes <= 0) return '';
  if (utf8ByteLength(text) <= maxBytes) return text;
  const suffixBytes = utf8ByteLength(ellipsis);
  const limit = Math.max(0, maxBytes - suffixBytes);
  let out = '';
  let used = 0;
  for (const ch of text) {
    const len = utf8ByteLength(ch);
    if (used + len > limit) break;
    out += ch;
    used += len;
  }
  return out + ellipsis;
}

/**
 * Extracts only the leaf folder name from a local filesystem path so hosted AI services never
 * receive OS directory trees (`C:\Users\...`, `/home/...`). Returns `null` when empty.
 */
export function sanitizeFolderLabel(rawPath: string | null | undefined): string | null {
  if (!rawPath) return null;
  const normalized = rawPath.replace(/\\/g, '/').replace(/\/+$/, '').trim();
  if (!normalized) return null;
  const parts = normalized.split('/').filter((segment) => segment.length > 0);
  if (parts.length === 0) return null;
  const leaf = parts[parts.length - 1]!;
  // Avoid leaking bare Windows drive letters like "C:" as folder labels.
  if (/^[A-Za-z]:$/.test(leaf)) return 'root';
  return truncateUtf8(leaf, 120);
}

/**
 * Sanitizes a Batch Converter relative display path so no accidental absolute prefix, Windows
 * drive letter, or UNC prefix can ever leave the computer.
 */
export function sanitizeRelativeDisplayPath(raw: string): string {
  const normalized = raw.replace(/\\/g, '/').trim();
  const withoutDrive = normalized.replace(/^[A-Za-z]:/, '').replace(/^\/+/, '');
  const segments = withoutDrive
    .split('/')
    .filter((segment) => segment.length > 0 && segment !== '.' && segment !== '..');
  const joined = segments.join('/');
  return truncateUtf8(joined || 'file', 240);
}

const RAW_OS_PATH_PATTERNS: readonly RegExp[] = [
  /[A-Za-z]:\\[^\s"'`]+/,
  /(?:^|[\s"'`(])\/(?:home|Users|root|tmp|var|etc|opt|mnt|Volumes|private)\/[^\s"'`]+/,
  /\\\\[^\\\s"'`]+\\[^\\\s"'`]+/,
  /\bfile:\/\/\/[^\s"'`]+/i,
];

/**
 * Detects raw absolute OS path strings inside any serialized tool payload (used by dev guards and
 * unit/E2E privacy assertions for `SC-006`).
 */
export function containsRawOsPath(value: unknown, maxDepth = 12): boolean {
  if (maxDepth <= 0 || value === null || value === undefined) return false;
  if (typeof value === 'string') {
    return RAW_OS_PATH_PATTERNS.some((pattern) => pattern.test(value));
  }
  if (Array.isArray(value)) {
    return value.some((item) => containsRawOsPath(item, maxDepth - 1));
  }
  if (typeof value === 'object') {
    for (const member of Object.values(value as Record<string, unknown>)) {
      if (containsRawOsPath(member, maxDepth - 1)) return true;
    }
  }
  return false;
}

/** Clamps pagination parameters consistently across paginated list/search tools. */
export function clampPagination(
  offset: number | undefined,
  limit: number | undefined,
  defaultLimit: number,
  maxLimit: number,
): { offset: number; limit: number } {
  const safeOffset =
    typeof offset === 'number' && Number.isFinite(offset) ? Math.max(0, Math.floor(offset)) : 0;
  const rawLimit =
    typeof limit === 'number' && Number.isFinite(limit) ? Math.floor(limit) : defaultLimit;
  const safeLimit = Math.max(1, Math.min(maxLimit, rawLimit));
  return { offset: safeOffset, limit: safeLimit };
}

/**
 * Shrinks an array field (`itemsKey`) inside a tool result object until `JSON.stringify(result)`
 * stays strictly within `maxBytes` (`<= 16,384` UTF-8 bytes), marking `truncated: true` and
 * updating `hasMore` when items had to be trimmed.
 */
export function fitArrayPayload<T extends Record<string, unknown>>(
  payload: T,
  itemsKey: keyof T,
  maxBytes: number = MAX_TOOL_RESPONSE_BYTES,
): T {
  if (utf8ByteLength(JSON.stringify(payload)) <= maxBytes) return payload;
  const list = payload[itemsKey];
  if (!Array.isArray(list)) return payload;
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const candidate = {
      ...payload,
      [itemsKey]: list.slice(0, mid),
      truncated: true,
      ...('hasMore' in payload ? { hasMore: true } : {}),
    };
    if (utf8ByteLength(JSON.stringify(candidate)) <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return {
    ...payload,
    [itemsKey]: list.slice(0, lo),
    truncated: true,
    ...('hasMore' in payload ? { hasMore: true } : {}),
  } as T;
}
