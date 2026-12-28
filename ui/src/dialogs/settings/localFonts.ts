/**
 * Lazy local system font family enumeration for Settings -> View comboboxes
 * (feature 029, US2 / FR-004).
 *
 * Queries the Chromium Local Font Access API (`window.queryLocalFonts()`) at most once per
 * session, deduplicates multi-weight font faces case-insensitively, excludes families already
 * listed in built-in recommendations, sorts alphabetically, and falls back silently to an empty
 * array when unsupported or permission-denied.
 */

interface LocalFontDataLike {
  family?: string;
}

type QueryLocalFontsFn = () => Promise<LocalFontDataLike[]>;

let cachedFamiliesPromise: Promise<readonly string[]> | null = null;

/** Resets the module cache (unit tests only). */
export function resetLocalFontsCacheForTest(): void {
  cachedFamiliesPromise = null;
}

/**
 * Returns sorted, case-insensitively deduplicated locally installed font family names,
 * cached across the session. Never throws; returns `[]` if unavailable or rejected.
 */
export async function queryInstalledFontFamilies(): Promise<readonly string[]> {
  if (cachedFamiliesPromise !== null) {
    return cachedFamiliesPromise;
  }
  const queryFn =
    typeof window !== 'undefined'
      ? (window as unknown as { queryLocalFonts?: QueryLocalFontsFn }).queryLocalFonts
      : undefined;
  if (typeof queryFn !== 'function') {
    cachedFamiliesPromise = Promise.resolve([]);
    return cachedFamiliesPromise;
  }
  cachedFamiliesPromise = queryFn()
    .then((entries) => {
      if (!Array.isArray(entries)) return [];
      const seen = new Set<string>();
      const families: string[] = [];
      for (const entry of entries) {
        const raw = typeof entry?.family === 'string' ? entry.family.trim() : '';
        if (!raw) continue;
        const key = raw.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        families.push(raw);
      }
      families.sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
      return families;
    })
    .catch(() => []);
  return cachedFamiliesPromise;
}

/**
 * Deduplicates `installed` font families case-insensitively against `recommended` built-in
 * suggestions while preserving the original order of `recommended`.
 */
export function deduplicateInstalledFonts(
  recommended: readonly string[],
  installed: readonly string[],
): string[] {
  const recommendedLower = new Set(recommended.map((name) => name.trim().toLowerCase()));
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of installed) {
    const family = raw.trim();
    if (!family) continue;
    const key = family.toLowerCase();
    if (recommendedLower.has(key) || seen.has(key)) continue;
    seen.add(key);
    out.push(family);
  }
  return out;
}
