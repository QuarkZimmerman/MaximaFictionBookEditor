export type HelpLanguage = 'en' | 'ru' | 'uk';
export type HelpContextTag =
  | 'global'
  | 'fb2'
  | 'package'
  | 'ocr'
  | 'font_training'
  | 'batch'
  | 'settings';

export interface HelpCategoryDef {
  id: string;
  order: number;
  titles: Record<HelpLanguage, string>;
  descriptions: Record<HelpLanguage, string>;
}

export interface HelpTopicManifestEntry {
  id: string;
  category: string;
  order: number;
  contexts: HelpContextTag[];
  related: string[];
  coversCommands: string[];
  coversSettings: string[];
}

export interface HelpCoverageAllowlistEntry {
  commandId: string;
  reason: string;
}

export interface HelpManifest {
  schemaVersion: 1;
  maxChunkBytes: 4096;
  languages: ['en', 'ru', 'uk'];
  categories: HelpCategoryDef[];
  topics: HelpTopicManifestEntry[];
  coverageAllowlist: HelpCoverageAllowlistEntry[];
}

export interface HelpIndexEntry {
  id: string;
  category: string;
  order: number;
  contexts: HelpContextTag[];
  title: string;
  summary: string;
  keywords: string[];
  related: string[];
  chunkBytes: number;
}

export interface HelpOptionItem {
  name: string;
  description: string;
}

export interface HelpTopicChunk {
  id: string;
  language: HelpLanguage;
  category: string;
  contexts: HelpContextTag[];
  title: string;
  summary: string;
  keywords: string[];
  whatItIs: string[];
  howToUse: string[];
  options?: HelpOptionItem[];
  tips?: string[];
  related: string[];
}

export const HELP_MAX_CHUNK_BYTES: number;

export function parseHelpTopicMarkdown(
  raw: string,
  meta: {
    id: string;
    language: HelpLanguage;
    category: string;
    contexts: HelpContextTag[];
    related: string[];
    filePath: string;
  },
): HelpTopicChunk;

export function loadAndCompileHelpCorpus(
  helpDir: string,
  options?: { allowMissing?: boolean },
): {
  manifest: HelpManifest | null;
  indexes: Record<HelpLanguage, HelpIndexEntry[]>;
  topics: Record<HelpLanguage, Record<string, HelpTopicChunk>>;
  errors: string[];
};
