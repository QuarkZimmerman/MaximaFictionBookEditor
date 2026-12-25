/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Dev override of the core origin (e.g. `http://127.0.0.1:41237`) for the RPC client. */
  readonly VITE_MFBE_CORE?: string;
}

// Compile-time constants injected by `define` in vite.config.ts.

/** Core session token taken from MFBE_TOKEN at build/dev time; empty when not provided. */
declare const __MFBE_TOKEN__: string;

/** UI package version (package.json). */
declare const __MFBE_UI_VERSION__: string;

// Feature 028 (D1): compiled lazy Help knowledge base virtual modules (`ui/vite.config.ts`).
declare module 'virtual:mfbe-help/manifest' {
  const manifest: {
    schemaVersion: 1;
    maxChunkBytes: 4096;
    languages: ['en', 'ru', 'uk'];
    categories: {
      id: string;
      order: number;
      titles: Record<'en' | 'ru' | 'uk', string>;
      descriptions: Record<'en' | 'ru' | 'uk', string>;
    }[];
    topics: {
      id: string;
      category: string;
      order: number;
      contexts: ('global' | 'fb2' | 'package' | 'ocr' | 'font_training' | 'batch' | 'settings')[];
      related: string[];
      coversCommands: string[];
      coversSettings: string[];
    }[];
    coverageAllowlist: { commandId: string; reason: string }[];
  };
  export default manifest;
}

declare module 'virtual:mfbe-help/index/*' {
  const entries: {
    id: string;
    category: string;
    order: number;
    contexts: ('global' | 'fb2' | 'package' | 'ocr' | 'font_training' | 'batch' | 'settings')[];
    title: string;
    summary: string;
    keywords: string[];
    related: string[];
    chunkBytes: number;
  }[];
  export default entries;
}

declare module 'virtual:mfbe-help/topics/*' {
  const topics: Record<
    string,
    {
      id: string;
      language: 'en' | 'ru' | 'uk';
      category: string;
      contexts: ('global' | 'fb2' | 'package' | 'ocr' | 'font_training' | 'batch' | 'settings')[];
      title: string;
      summary: string;
      keywords: string[];
      whatItIs: string[];
      howToUse: string[];
      options?: { name: string; description: string }[];
      tips?: string[];
      related: string[];
    }
  >;
  export default topics;
}
