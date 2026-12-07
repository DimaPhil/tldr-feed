import { MEDIA_PROVIDERS } from '../media-ingest/media-providers.js';

export interface SettingDefinition {
  key: string;
  label: string;
  group: string;
  secret: boolean;
  hint?: string;
  /** A choice between these values instead of free input. */
  options?: readonly { id: string; label: string }[];
}

export const SETTINGS = [
  { key: 'media_ingest_url', label: 'URL', group: 'Media Ingest', secret: false },
  { key: 'media_ingest_token', label: 'Owner token', group: 'Media Ingest', secret: true },
  {
    key: 'media_provider',
    label: 'Provider',
    group: 'Media Ingest',
    secret: false,
    hint: 'Analyzes media and writes video articles (Gemini writes a plain summary); a channel can choose its own',
    options: MEDIA_PROVIDERS,
  },
  { key: 'telegram_proxy_url', label: 'URL', group: 'Telegram proxy', secret: false },
  {
    key: 'telegram_proxy_token',
    label: 'Bearer token',
    group: 'Telegram proxy',
    secret: true,
    hint: 'Only when the proxy enforces bearer auth',
  },
  { key: 'youtube_api_key', label: 'Data API key', group: 'YouTube', secret: true },
  { key: 'discord_bot_token', label: 'Bot token', group: 'Discord', secret: true },
  { key: 'openai_api_key', label: 'OpenAI', group: 'LLM keys', secret: true },
  {
    key: 'openai_base_url',
    label: 'OpenAI base URL',
    group: 'LLM keys',
    secret: false,
    hint: 'Any OpenAI-compatible endpoint, e.g. CLIProxyAPI',
  },
  { key: 'anthropic_api_key', label: 'Anthropic', group: 'LLM keys', secret: true },
  { key: 'gemini_api_key', label: 'Gemini', group: 'LLM keys', secret: true },
  { key: 'openrouter_api_key', label: 'OpenRouter', group: 'LLM keys', secret: true },
  {
    key: 'api_token',
    label: 'Bearer token',
    group: 'Agent API',
    secret: true,
    hint: 'Enables /api/v1 and the tldr CLI; use a long random string',
  },
] as const satisfies readonly SettingDefinition[];

export type SettingKey = (typeof SETTINGS)[number]['key'];

export function settingDefinition(key: string): SettingDefinition | undefined {
  return SETTINGS.find((setting) => setting.key === key);
}
