import { MEDIA_PROVIDERS } from '../media-ingest/media-providers.js';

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
  { key: 'openai_api_key', label: 'OpenAI', group: 'LLM keys', kind: 'secret' },
  {
    key: 'openai_base_url',
    label: 'OpenAI base URL',
    group: 'LLM keys',
    kind: 'url',
    hint: 'Any OpenAI-compatible endpoint, e.g. CLIProxyAPI',
  },
  { key: 'anthropic_api_key', label: 'Anthropic', group: 'LLM keys', kind: 'secret' },
  { key: 'gemini_api_key', label: 'Gemini', group: 'LLM keys', kind: 'secret' },
  { key: 'openrouter_api_key', label: 'OpenRouter', group: 'LLM keys', kind: 'secret' },
  {
    key: 'api_token',
    label: 'Bearer token',
    group: 'Agent API',
    kind: 'secret',
    hint: 'Enables /api/v1 and the tldr CLI; use a long random string',
  },
] as const satisfies readonly SettingDefinition[];

export type SettingKey = (typeof SETTINGS)[number]['key'];

export function settingDefinition(key: string): SettingDefinition | undefined {
  return SETTINGS.find((setting) => setting.key === key);
}
