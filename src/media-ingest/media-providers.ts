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

/**
 * How speech is transcribed for agent providers (the `transcription` setting, overridden by
 * `channels.transcription`): `auto` leaves it to Media Ingest (original YouTube captions, else
 * local Parakeet); `codex` asks for Codex's audio model.
 */
export const TRANSCRIPTIONS = [
  { id: 'auto', label: 'Parakeet (local)' },
  { id: 'codex', label: 'Codex audio (Astra)' },
] as const;

export type TranscriptionId = (typeof TRANSCRIPTIONS)[number]['id'];

export const DEFAULT_TRANSCRIPTION: TranscriptionId = 'auto';

export function isTranscription(id: string): id is TranscriptionId {
  return TRANSCRIPTIONS.some((transcription) => transcription.id === id);
}

export function transcriptionLabel(id: string): string {
  return TRANSCRIPTIONS.find((transcription) => transcription.id === id)?.label ?? id;
}

/** A channel's transcription: its own choice, else the global setting, else `auto`. */
export function resolveTranscription(
  channel: string | null,
  global: string | null,
): TranscriptionId {
  return (
    [channel, global].find((id): id is TranscriptionId => id !== null && isTranscription(id)) ??
    DEFAULT_TRANSCRIPTION
  );
}

/** Providers that write video articles and take a `speech` choice. */
export function isAgentProvider(id: string): boolean {
  return id === 'codex' || id === 'claude-code';
}

/** Stored in `prompts.provider` for media prompts, which do not choose a provider. */
export const NO_PROMPT_PROVIDER = 'all';

export const WRITER_FALLBACKS = [
  { id: 'off', label: 'Off' },
  { id: 'claude-code', label: 'Claude Code' },
  { id: 'codex', label: 'Codex' },
] as const;
export const TRANSCRIPTION_FALLBACKS = [
  { id: 'off', label: 'Off' },
  { id: 'auto', label: 'Captions or local Parakeet' },
] as const;

export type WriterFallback = (typeof WRITER_FALLBACKS)[number]['id'];
export type TranscriptionFallback = (typeof TRANSCRIPTION_FALLBACKS)[number]['id'];

/** Only null inherits. An explicit off or unknown target never authorizes another provider. */
export function resolveWriterFallback(channel: string | null, global: string | null) {
  const target = channel ?? global;
  return target === 'codex' || target === 'claude-code' ? target : null;
}

export function resolveTranscriptionFallback(channel: string | null, global: string | null) {
  return (channel ?? global) === 'auto' ? 'auto' : null;
}
