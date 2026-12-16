import { fetchJson, joinUrl } from '../lib/http.js';
import type { SettingKey } from '../settings/definitions.js';
import type { SettingsReader } from '../settings/settings-store.js';
import {
  type CompletionRequest,
  LIST_MODELS_TIMEOUT_MS,
  type TextLlmProvider,
  completionText,
} from './text-llm-provider.js';

interface Options {
  id: string;
  label: string;
  keySetting: SettingKey;
  /** Fixed base URL, or the setting holding it. */
  baseUrl: string | { setting: SettingKey };
}

interface ChatResponse {
  choices: {
    message: { content: string | null; refusal?: string | null };
    finish_reason?: string;
  }[];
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
    const response = await this.request<{ data: { id: string }[] }>(
      '/models',
      undefined,
      LIST_MODELS_TIMEOUT_MS,
    );
    return response.data.map((model) => model.id).toSorted();
  }

  async complete({ model, system, prompt, signal }: CompletionRequest): Promise<string> {
    const response = await this.request<ChatResponse>(
      '/chat/completions',
      {
        model,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: prompt },
        ],
      },
      undefined,
      signal,
    );
    const choice = response.choices[0];
    // Compatible proxies disagree on finish reasons; only the standard failures count.
    const finish = choice?.finish_reason;
    const problem = choice?.message.refusal
      ? `refused: ${choice.message.refusal}`
      : finish === 'length'
        ? 'truncated'
        : finish === 'content_filter'
          ? finish
          : null;
    return completionText(choice?.message.content ?? '', problem);
  }

  private async request<T>(
    path: string,
    body?: unknown,
    timeoutMs = 180_000,
    signal?: AbortSignal,
  ): Promise<T> {
    const { baseUrl, keySetting } = this.options;
    const base =
      typeof baseUrl === 'string'
        ? baseUrl
        : await this.settings.require(baseUrl.setting, this.label);
    const key = await this.settings.require(keySetting, `${this.label} API key`);
    return fetchJson(joinUrl(base, path), {
      service: this.id,
      method: body ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      timeoutMs,
      ...(signal ? { cancel: signal } : {}),
    });
  }
}
