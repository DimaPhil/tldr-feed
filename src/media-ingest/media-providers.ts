/** Media Ingest understanding providers (see its `understandingProviderSchema`). */
export const MEDIA_PROVIDERS = [
  { id: 'google-gemini', label: 'Gemini' },
  { id: 'codex', label: 'Codex' },
  { id: 'claude-code', label: 'Claude Code' },
] as const;

export function isMediaProvider(id: string): boolean {
  return MEDIA_PROVIDERS.some((provider) => provider.id === id);
}

export const ALL_MEDIA_PROVIDERS = 'all';
