import { fetchJson } from '../lib/http.js';
import type { SettingsReader } from '../settings/settings-store.js';
import {
  type CompletionRequest,
  LIST_MODELS_TIMEOUT_MS,
  type TextLlmProvider,
  completionText,
} from './text-llm-provider.js';

const API = 'https://generativelanguage.googleapis.com/v1beta';

interface ModelsResponse {
  models: { name: string; supportedGenerationMethods?: string[] }[];
}

interface GenerateResponse {
  candidates?: {
    content?: { parts?: { text?: string; thought?: boolean }[] };
    finishReason?: string;
  }[];
  promptFeedback?: { blockReason?: string };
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
    const response = await this.request<ModelsResponse>(
      '/models?pageSize=1000',
      undefined,
      LIST_MODELS_TIMEOUT_MS,
    );
    return response.models
      .filter((model) => model.supportedGenerationMethods?.includes('generateContent'))
      .map((model) => model.name.replace(/^models\//, ''));
  }

  async complete({ model, system, prompt, signal }: CompletionRequest): Promise<string> {
    const response = await this.request<GenerateResponse>(
      `/models/${encodeURIComponent(model)}:generateContent`,
      {
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
      },
      undefined,
      signal,
    );
    const candidate = response.candidates?.[0];
    // Thinking models return their reasoning as `thought` parts; only the answer is kept.
    const text = (candidate?.content?.parts ?? [])
      .filter((part) => !part.thought)
      .map((part) => part.text ?? '')
      .join('');
    const finish = candidate?.finishReason;
    const problem =
      response.promptFeedback?.blockReason ??
      (finish === 'MAX_TOKENS' ? 'truncated' : finish && finish !== 'STOP' ? finish : null);
    return completionText(text, problem);
  }

  private async request<T>(
    path: string,
    body?: unknown,
    timeoutMs = 180_000,
    signal?: AbortSignal,
  ): Promise<T> {
    const key = await this.settings.require('gemini_api_key', 'Gemini API key');
    return fetchJson(`${this.api}${path}`, {
      service: this.id,
      method: body ? 'POST' : 'GET',
      headers: { 'x-goog-api-key': key, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      timeoutMs,
      ...(signal ? { cancel: signal } : {}),
    });
  }
}
