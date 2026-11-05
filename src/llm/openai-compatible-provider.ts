import { fetchJson, joinUrl } from '../lib/http.js';
import type { SettingKey } from '../settings/definitions.js';
import type { SettingsReader } from '../settings/settings-store.js';
import type { CompletionRequest, TextLlmProvider } from './text-llm-provider.js';

interface Options {
  id: string;
  label: string;
  keySetting: SettingKey;
  /** Fixed base URL, or the setting holding it. */
  baseUrl: string | { setting: SettingKey };
}

interface ChatResponse {
  choices: { message: { content: string | null } }[];
}

/** Chat Completions API: OpenAI, OpenRouter and compatible proxies. */
export class OpenAiCompatibleProvider implements TextLlmProvider {
  readonly id: string;
  readonly label: string;

  constructor(
    private readonly settings: SettingsReader,
    private readonly options: Options,
  ) {
    this.id = options.id;
    this.label = options.label;
  }

  async isConfigured(): Promise<boolean> {
    return Boolean(await this.settings.get(this.options.keySetting));
  }

  async listModels(): Promise<string[]> {
    const response = await this.request<{ data: { id: string }[] }>('/models');
    return response.data.map((model) => model.id).toSorted();
  }

  async complete({ model, system, prompt }: CompletionRequest): Promise<string> {
    const response = await this.request<ChatResponse>('/chat/completions', {
      model,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: prompt },
      ],
    });
    return response.choices[0]?.message.content ?? '';
  }

  private async request<T>(path: string, body?: unknown): Promise<T> {
    const { baseUrl, keySetting } = this.options;
    const base =
      typeof baseUrl === 'string'
        ? baseUrl
        : await this.settings.require(baseUrl.setting, this.label);
    const key = await this.settings.require(keySetting, `${this.label} API key`);
    return fetchJson(joinUrl(base, path), {
      method: body ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      timeoutMs: 180_000,
    });
  }
}
