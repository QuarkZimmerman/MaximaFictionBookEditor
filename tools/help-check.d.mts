export interface HelpCheckStats {
  categories: number;
  topics: number;
  languages: number;
  commandsTotal: number;
  commandsCovered: number;
  commandsAllowlisted: number;
  settingsTotal: number;
  maxObservedBytes: number;
}

export function verifyHelpCorpus(options?: {
  repoRoot?: string;
  helpDir?: string;
}): {
  ok: boolean;
  errors: string[];
  stats: HelpCheckStats | null;
};
