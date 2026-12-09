/** Media Ingest understanding providers (see its `understandingProviderSchema`). */
export const MEDIA_PROVIDERS = [
  { id: 'google-gemini', label: 'Gemini' },
  { id: 'codex', label: 'Codex' },
  { id: 'claude-code', label: 'Claude Code' },
] as const;

export type MediaProviderId = (typeof MEDIA_PROVIDERS)[number]['id'];

export const DEFAULT_MEDIA_PROVIDER: MediaProviderId = 'codex';

export function isMediaProvider(id: string): id is MediaProviderId {
  return MEDIA_PROVIDERS.some((provider) => provider.id === id);
}

export function mediaProviderLabel(id: string): string {
  return MEDIA_PROVIDERS.find((provider) => provider.id === id)?.label ?? id;
}

/**
 * The provider for a channel's media: its own choice, else the global setting, else Codex.
 * A value Media Ingest no longer offers is skipped.
 */
export function resolveMediaProvider(
  channel: string | null,
  global: string | null,
): MediaProviderId {
  return (
    [channel, global].find((id): id is MediaProviderId => id !== null && isMediaProvider(id)) ??
    DEFAULT_MEDIA_PROVIDER
  );
}

/** Stored in `prompts.provider` for media prompts, which do not choose a provider. */
export const NO_PROMPT_PROVIDER = 'all';
