import { afterEach, describe, expect, it, vi } from 'vitest';
import { AnthropicProvider } from '../../src/llm/anthropic-provider.js';
import { GeminiProvider } from '../../src/llm/gemini-provider.js';
import { OpenAiCompatibleProvider } from '../../src/llm/openai-compatible-provider.js';
import type { SettingsReader } from '../../src/settings/settings-store.js';

const settings: SettingsReader = {
  get: async () => 'key',
  require: async () => 'key',
};
const request = { model: 'm', system: 's', prompt: 'p' };

function respond(body: unknown) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json(body)),
  );
}

describe('text LLM providers', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('ends a completion when the analysis is stopped, for every provider', async () => {
    const fetch = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_, reject) => {
          if (init.signal!.aborted) reject(init.signal!.reason);
          init.signal!.addEventListener('abort', () => reject(init.signal!.reason));
        }),
    );
    vi.stubGlobal('fetch', fetch);
    const providers = [
      new AnthropicProvider(settings),
      new GeminiProvider(settings),
      new OpenAiCompatibleProvider(settings, {
        id: 'openai',
        label: 'OpenAI',
        keySetting: 'openai_api_key',
        baseUrl: 'https://api.test/v1',
      }),
    ];
    for (const provider of providers) {
      const abort = new AbortController();
      const done = provider.complete({ ...request, signal: abort.signal });
      abort.abort(new Error('stopped'));
      await expect(done).rejects.toThrow('stopped');
    }
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('keeps only Gemini’s answer, not its thought parts', async () => {
    respond({
      candidates: [
        {
          content: { parts: [{ text: 'thinking…', thought: true }, { text: 'Answer' }] },
          finishReason: 'STOP',
        },
      ],
    });
    await expect(new GeminiProvider(settings).complete(request)).resolves.toBe('Answer');
  });

  it('fails a blocked Gemini prompt instead of returning nothing', async () => {
    respond({ promptFeedback: { blockReason: 'SAFETY' } });
    await expect(new GeminiProvider(settings).complete(request)).rejects.toThrow(/SAFETY/);
  });

  it('fails an answer cut off at the token limit', async () => {
    respond({ content: [{ type: 'text', text: 'Half a sum' }], stop_reason: 'max_tokens' });
    await expect(new AnthropicProvider(settings).complete(request)).rejects.toThrow(/cut off/);
  });

  it('fails an empty or refused chat completion', async () => {
    const openai = new OpenAiCompatibleProvider(settings, {
      id: 'openai',
      label: 'OpenAI',
      keySetting: 'openai_api_key',
      baseUrl: 'https://api.test/v1',
    });
    respond({ choices: [{ message: { content: null }, finish_reason: 'stop' }] });
    await expect(openai.complete(request)).rejects.toThrow(/empty/);
    respond({ choices: [{ message: { content: null, refusal: 'no' }, finish_reason: 'stop' }] });
    await expect(openai.complete(request)).rejects.toThrow(/refused/);
    respond({ choices: [{ message: { content: 'Fine' }, finish_reason: 'eos' }] });
    await expect(openai.complete(request)).resolves.toBe('Fine');
  });
});
