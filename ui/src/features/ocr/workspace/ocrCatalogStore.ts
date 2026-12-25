/**
 * Live OCR language-pack catalog cache for Manual OCR Editor mode (feature 025 / feature 027 US3).
 *
 * Lives exclusively inside the lazy `ocr-editor` chunk (`src/features/ocr/workspace/`). Stores
 * the full `OcrCatalogReport` (`packs`, `knownPacks`, diagnostics) per `AppStore`, refreshes
 * automatically when `settings.ocr` changes in OCR mode, and supports immediate updates after
 * `ocr.importPack` or dialog Re-check without circular dependencies.
 */

import { useEffect, useSyncExternalStore } from 'react';

import type { AppStore } from '@/model/store';
import type { RpcClient } from '@/rpc/client';
import type { KnownLanguagePack, OcrCatalogReport, OcrLanguagePack } from '@/rpc/types';

export interface OcrCatalogSnapshot {
  report: OcrCatalogReport | null;
  packs: readonly OcrLanguagePack[];
  knownPacks: readonly KnownLanguagePack[];
  loaded: boolean;
}

interface OcrCatalogEntry {
  snapshot: OcrCatalogSnapshot;
  rpc: RpcClient | null;
  listeners: Set<() => void>;
  unsubStore: () => void;
  lastOcrSettingsRef: unknown;
}

const EMPTY_PACKS: readonly OcrLanguagePack[] = [];
const EMPTY_KNOWN_PACKS: readonly KnownLanguagePack[] = [];
const EMPTY_SNAPSHOT: OcrCatalogSnapshot = {
  report: null,
  packs: EMPTY_PACKS,
  knownPacks: EMPTY_KNOWN_PACKS,
  loaded: false,
};

const catalogByStore = new WeakMap<AppStore, OcrCatalogEntry>();

function catalogEntryFor(store: AppStore): OcrCatalogEntry {
  let entry = catalogByStore.get(store);
  if (!entry) {
    const created: OcrCatalogEntry = {
      snapshot: EMPTY_SNAPSHOT,
      rpc: null,
      listeners: new Set(),
      lastOcrSettingsRef: store.getState().settings?.ocr,
      unsubStore: () => undefined,
    };
    created.unsubStore = store.subscribe((state) => {
      const nextOcrSettings = state.settings?.ocr;
      if (nextOcrSettings !== created.lastOcrSettingsRef) {
        created.lastOcrSettingsRef = nextOcrSettings;
        if (created.rpc && state.editorMode === 'ocr') {
          void refreshOcrCatalog(created.rpc, store);
        }
      }
    });
    catalogByStore.set(store, created);
    entry = created;
  }
  return entry;
}

function notifyCatalogListeners(entry: OcrCatalogEntry): void {
  for (const listener of [...entry.listeners]) listener();
}

export function getOcrCatalogReport(store: AppStore): OcrCatalogReport | null {
  return catalogEntryFor(store).snapshot.report;
}

export function getInstalledOcrPacks(store: AppStore): readonly OcrLanguagePack[] {
  return catalogEntryFor(store).snapshot.packs;
}

export function getKnownOcrPacks(store: AppStore): readonly KnownLanguagePack[] {
  return catalogEntryFor(store).snapshot.knownPacks;
}

/** Applies a freshly returned `OcrCatalogReport` (e.g. from `ocr.importPack` or `ocr.report`). */
export function applyOcrCatalogReport(store: AppStore, report: OcrCatalogReport): void {
  const entry = catalogEntryFor(store);
  entry.snapshot = {
    report,
    packs: report.packs ?? EMPTY_PACKS,
    knownPacks: report.knownPacks ?? EMPTY_KNOWN_PACKS,
    loaded: true,
  };
  notifyCatalogListeners(entry);
}

export async function refreshOcrCatalog(
  rpc: RpcClient | null,
  store: AppStore,
): Promise<OcrCatalogReport | null> {
  const entry = catalogEntryFor(store);
  entry.rpc = rpc;
  if (!rpc) return entry.snapshot.report;
  try {
    const report = await rpc.call('ocr.report');
    applyOcrCatalogReport(store, report);
  } catch {
    // Keep last known catalog if `ocr.report` is temporarily unavailable.
  }
  return entry.snapshot.report;
}

export async function refreshInstalledOcrPacks(
  rpc: RpcClient | null,
  store: AppStore,
): Promise<readonly OcrLanguagePack[]> {
  await refreshOcrCatalog(rpc, store);
  return catalogEntryFor(store).snapshot.packs;
}

export async function ensureOcrCatalogLoaded(
  rpc: RpcClient | null,
  store: AppStore,
): Promise<OcrCatalogSnapshot> {
  const entry = catalogEntryFor(store);
  if (rpc && !entry.snapshot.loaded) {
    await refreshOcrCatalog(rpc, store);
  }
  return entry.snapshot;
}

function attachCatalogRpc(store: AppStore, rpc: RpcClient | null): void {
  const entry = catalogEntryFor(store);
  entry.rpc = rpc;
  if (rpc && !entry.snapshot.loaded) {
    void refreshOcrCatalog(rpc, store);
  }
}

/** React hook providing the live OCR catalog (`packs`, `knownPacks`, `report`, `loaded`). */
export function useOcrCatalog(rpc: RpcClient | null, store: AppStore): OcrCatalogSnapshot {
  useEffect(() => {
    attachCatalogRpc(store, rpc);
  }, [rpc, store]);

  return useSyncExternalStore(
    (listener) => {
      const entry = catalogEntryFor(store);
      entry.listeners.add(listener);
      return () => {
        entry.listeners.delete(listener);
      };
    },
    () => catalogEntryFor(store).snapshot,
    () => EMPTY_SNAPSHOT,
  );
}

/** React hook providing the live installed OCR packs, refreshing automatically on `settings.changed`. */
export function useInstalledOcrPacks(
  rpc: RpcClient | null,
  store: AppStore,
): readonly OcrLanguagePack[] {
  return useOcrCatalog(rpc, store).packs;
}
