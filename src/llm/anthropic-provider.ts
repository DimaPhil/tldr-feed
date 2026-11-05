import { fetchJson } from '../lib/http.js';
import type { SettingsReader } from '../settings/settings-store.js';
import type { CompletionRequest, TextLlmProvider } from './text-llm-provider.js';

const API = 'https://api.anthropic.com/v1';

interface MessageResponse {
  content: { type: string; text?: string }[];
}

export class AnthropicProvider implements TextLlmProvider {
  readonly id = 'anthropic';
  readonly label = 'Anthropic';

  constructor(
    private readonly settings: SettingsReader,
    private readonly api = API,
  ) {}

  async isConfigured(): Promise<boolean> {
    return Boolean(await this.settings.get('anthropic_api_key'));
  }

  async listModels(): Promise<string[]> {
    const response = await this.request<{ data: { id: string }[] }>('/models?limit=1000');
    return response.data.map((model) => model.id);
  }

  async complete({ model, system, prompt }: CompletionRequest): Promise<string> {
    const response = await this.request<MessageResponse>('/messages', {
      model,
      max_tokens: 4096,
      system,
      messages: [{ role: 'user', content: prompt }],
    });
    return response.content.map((block) => block.text ?? '').join('');
  }

  private async request<T>(path: string, body?: unknown): Promise<T> {
    const key = await this.settings.require('anthropic_api_key', 'Anthropic API key');
    return fetchJson(`${this.api}${path}`, {
      method: body ? 'POST' : 'GET',
      headers: {
        'x-api-key': key,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
      },
      body: body ? JSON.stringify(body) : undefined,
      timeoutMs: 180_000,
    });
  }
}
