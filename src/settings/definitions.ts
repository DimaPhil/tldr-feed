import {
  MEDIA_PROVIDERS,
  TRANSCRIPTIONS,
  WRITER_FALLBACKS,
  TRANSCRIPTION_FALLBACKS,
} from '../media-ingest/media-providers.js';

interface SettingBase {
  key: string;
  label: string;
  group: string;
  hint?: string;
}

export type SettingDefinition =
  | (SettingBase & { kind: 'url' })
  | (SettingBase & { kind: 'secret' })
  | (SettingBase & {
      kind: 'select';
      /** A choice between these values instead of free input. */
      options: readonly { id: string; label: string }[];
    });

export const SETTINGS = [
  { key: 'media_ingest_url', label: 'URL', group: 'Media Ingest', kind: 'url' },
  { key: 'media_ingest_token', label: 'Owner token', group: 'Media Ingest', kind: 'secret' },
  {
    key: 'media_ingest_admin_url',
    label: 'Admin URL',
    group: 'Media Ingest',
    kind: 'url',
    hint: 'Media Ingest as your browser reaches it, for links to job pages; defaults to the URL above',
  },
  {
    key: 'media_provider',
    label: 'Provider',
    group: 'Media Ingest',
    kind: 'select',
    hint: 'Analyzes media and writes video articles (Gemini writes a plain summary); a channel can choose its own',
    options: MEDIA_PROVIDERS,
  },
  {
    key: 'writer_fallback',
    label: 'Writer fallback',
    group: 'Media Ingest',
    kind: 'select',
    hint: 'Try this writer if the primary writer runs out of quota. Skipped when both are the same.',
    options: WRITER_FALLBACKS,
  },
  {
    key: 'transcription',
    label: 'Transcription',
    group: 'Media Ingest',
    kind: 'select',
    hint: 'For Codex and Claude Code. Parakeet runs locally; Codex audio is slower and uses the Codex quota, better with mixed languages, names and jargon. Parakeet uses a YouTube video’s own captions when it has them; Codex audio always listens; a channel can choose its own',
    options: TRANSCRIPTIONS,
  },
  {
    key: 'transcription_fallback',
    label: 'Transcription fallback',
    group: 'Media Ingest',
    kind: 'select',
    hint: 'If Codex audio runs out of quota, use original YouTube captions when available or transcribe locally.',
    options: TRANSCRIPTION_FALLBACKS,
  },
  { key: 'telegram_proxy_url', label: 'URL', group: 'Telegram proxy', kind: 'url' },
  {
    key: 'telegram_proxy_token',
    label: 'Bearer token',
    group: 'Telegram proxy',
    kind: 'secret',
    hint: 'Only when the proxy enforces bearer auth',
  },
  { key: 'youtube_api_key', label: 'Data API key', group: 'YouTube', kind: 'secret' },
  { key: 'discord_bot_token', label: 'Bot token', group: 'Discord', kind: 'secret' },
  {
    key: 'api_token',
    label: 'Bearer token',
    group: 'Agent API',
    kind: 'secret',
    hint: 'Enables /api/v1 and the tldr CLI; use a long random string',
  },
  {
    key: 'showcase_url',
    label: 'Showcase URL',
    group: 'Showcase',
    kind: 'url',
    hint: 'The public app’s ingest address, e.g. https://ingest.example.page or https://example.vercel.app/api; https only',
  },
  { key: 'showcase_ingest_key', label: 'Ingest key', group: 'Showcase', kind: 'secret' },
  {
    key: 'showcase_publishing',
    label: 'Publishing',
    group: 'Showcase',
    kind: 'select',
    hint: 'Paused: nothing is sent to the public app; what is public stays as it is',
    options: [
      { id: 'on', label: 'On' },
      { id: 'paused', label: 'Paused' },
    ],
  },
] as const satisfies readonly SettingDefinition[];

export type SettingKey = (typeof SETTINGS)[number]['key'];

export function settingDefinition(key: string): SettingDefinition | undefined {
  return SETTINGS.find((setting) => setting.key === key);
}
