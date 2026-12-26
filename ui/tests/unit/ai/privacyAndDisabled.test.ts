/**
 * Feature 028 (Phase 8, T052; FR-006, FR-021, FR-029, SC-008): cross-context privacy and
 * AI-Disabled silence regression suite.
 *
 * Verifies:
 * 1. When `settings.ai.mode === 'disabled'`, `registerAiFeature` never imports the lazy
 *    `ai-assistant` chunk, never connects an MCP catalogue, and never sends outbound requests,
 *    while offline Help search & topic reading still work cleanly.
 * 2. Outbound `ChatRequest` payloads across all 4 contexts (`fb2`, `package`, `ocr`, `batch`)
 *    pass `assertChatRequestPrivate` with zero raw OS paths, zero scan-image / PDF / binary data,
 *    zero API keys, and zero `docId` leakage.
 * 3. `containsRawOsPath` reliably detects POSIX, Windows drive, UNC, and file:// paths while
 *    allowing relative display paths and leaf folder names.
 */

import { afterEach, describe, expect, it } from 'vitest';

import {
  assertChatRequestPrivate,
  buildBatchWorkingContext,
  buildWorkingContext,
  systemPrompt,
} from '@/ai/context';
import { registerAiFeature, unregisterAiFeature } from '@/ai/index';
import { containsRawOsPath, sanitizeFolderLabel } from '@/ai/tools/payloadLimits';
import { createAppServices } from '@/app/services';
import { readHelpTopicsByIds, searchHelp } from '@/features/help/search';
import { actions, type AppStore } from '@/model/store';
import type { ChatRequest } from '@/rpc/types';

import { fakeDocument } from '../features/testUtils';
import { defaultSettings } from '../settings/fixtures';

let activeStore: AppStore | null = null;

afterEach(() => {
  if (activeStore) {
    unregisterAiFeature(activeStore);
    activeStore = null;
  }
});

describe('Feature 028 T052 — Cross-context privacy & AI-Disabled silence', () => {
  it('stays completely silent when AI mode is disabled while offline Help works locally', async () => {
    const services = createAppServices();
    const { store } = services;
    activeStore = store;
    const settings = defaultSettings();
    settings.ai.mode = 'disabled';
    actions.setSettings(store, settings);
    actions.setDocument(store, fakeDocument());

    const feature = registerAiFeature({
      commands: services.commands,
      undo: services.undo,
      carets: services.carets,
      store: services.store,
      hotkeys: services.hotkeys,
    });
    expect(feature).toBeDefined();
    expect(store.getState().ai.on).toBe(false);
    expect(store.getState().ai.loaded).toBe(false);
    expect(store.getState().ai.catalogue).toBeNull();

    // Offline Help works completely locally even while AI is disabled.
    const hits = await searchHelp({ query: 'batch', language: 'en' });
    expect(hits.matches.length).toBeGreaterThan(0);
    const topic = await readHelpTopicsByIds([hits.matches[0]!.id], 'en');
    expect(topic.topics).toHaveLength(1);
    expect(topic.topics[0]!.whatItIs.length).toBeGreaterThan(0);
  });

  it('enforces strict privacy boundary on system prompts across all 4 contexts', () => {
    const doc = fakeDocument();
    const contexts = [
      buildWorkingContext({
        document: doc,
        version: '0.0.18-rc',
        activeView: 'body',
        uiLanguage: 'en',
        modified: false,
        selection: null,
        caret: null,
        request: { kind: 'general', source: 'panel' },
        preExistingErrors: 0,
      }),
      buildWorkingContext({
        document: doc,
        version: '0.0.18-rc',
        activeView: 'description',
        uiLanguage: 'en',
        modified: false,
        selection: null,
        caret: null,
        request: { kind: 'general', source: 'panel' },
        preExistingErrors: 0,
        mode: 'package',
        packageFileName: 'book.zip',
      }),
      buildWorkingContext({
        document: doc,
        version: '0.0.18-rc',
        activeView: 'page',
        uiLanguage: 'en',
        modified: false,
        selection: null,
        caret: null,
        request: { kind: 'general', source: 'panel' },
        preExistingErrors: 0,
        mode: 'ocr',
        ocr: {
          sourceFileName: 'scan.pdf',
          pageNumber: 1,
          totalPages: 5,
          activeArea: null,
        },
      }),
      buildBatchWorkingContext({
        editorVersion: '0.0.18-rc',
        uiLanguage: 'en',
      }),
    ];

    for (const ctx of contexts) {
      const body: ChatRequest = {
        messages: [
          { role: 'system', content: systemPrompt(ctx) },
          { role: 'user', content: 'Help me inspect my project.' },
        ],
      };
      expect(() => assertChatRequestPrivate(body)).not.toThrow();
      expect(containsRawOsPath(body)).toBe(false);
    }
  });

  it('detects raw OS paths reliably while permitting leaf names and relative display paths', () => {
    expect(containsRawOsPath({ path: '/Users/alice/Books/novel.fb2' })).toBe(true);
    expect(containsRawOsPath({ path: '/home/bob/scans/p1.png' })).toBe(true);
    expect(containsRawOsPath({ path: 'C:\\Users\\Alice\\Documents\\Book' })).toBe(true);
    expect(containsRawOsPath({ path: '\\\\server\\share\\books' })).toBe(true);
    expect(containsRawOsPath({ url: 'file:///tmp/secret.pdf' })).toBe(true);

    expect(containsRawOsPath({ folderLabel: 'MyBooks', displayPath: 'sub/chapter1.fb2' })).toBe(
      false,
    );
    expect(sanitizeFolderLabel('/home/alice/MyBooks/')).toBe('MyBooks');
    expect(sanitizeFolderLabel('C:\\Users\\Alice\\OutEpub\\')).toBe('OutEpub');
  });
});
