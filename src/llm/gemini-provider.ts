import { fetchJson } from '../lib/http.js';
import type { SettingsReader } from '../settings/settings-store.js';
import type { CompletionRequest, TextLlmProvider } from './text-llm-provider.js';

const API = 'https://generativelanguage.googleapis.com/v1beta';

interface ModelsResponse {
  models: { name: string; supportedGenerationMethods?: string[] }[];
}

interface GenerateResponse {
  candidates?: { content?: { parts?: { text?: string }[] } }[];
}

export class GeminiProvider implements TextLlmProvider {
  readonly id = 'gemini';
  readonly label = 'Gemini';

  constructor(
    private readonly settings: SettingsReader,
    private readonly api = API,
  ) {}

  async isConfigured(): Promise<boolean> {
    return Boolean(await this.settings.get('gemini_api_key'));
  }

  async listModels(): Promise<string[]> {
    const response = await this.request<ModelsResponse>('/models?pageSize=1000');
    return response.models
      .filter((model) => model.supportedGenerationMethods?.includes('generateContent'))
      .map((model) => model.name.replace(/^models\//, ''));
  }

  async complete({ model, system, prompt }: CompletionRequest): Promise<string> {
    const response = await this.request<GenerateResponse>(
      `/models/${encodeURIComponent(model)}:generateContent`,
      {
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
      },
    );
    return (response.candidates?.[0]?.content?.parts ?? []).map((part) => part.text ?? '').join('');
  }

  private async request<T>(path: string, body?: unknown): Promise<T> {
    const key = await this.settings.require('gemini_api_key', 'Gemini API key');
    return fetchJson(`${this.api}${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { 'x-goog-api-key': key, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      timeoutMs: 180_000,
    });
  }
}
