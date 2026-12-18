import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentProvider } from '../../src/llm/agent-provider.js';
import { MediaIngestClient } from '../../src/media-ingest/media-ingest-client.js';
import type { SettingsReader } from '../../src/settings/settings-store.js';

const values: Record<string, string> = {
  media_ingest_url: 'https://mi.test',
  media_ingest_token: 'token',
};
const settings: SettingsReader = {
  get: async (key) => values[key] ?? null,
  require: async (key) => values[key]!,
};
const request = { model: 'sonnet', system: 'Summarize.', prompt: 'Post body' };

function agent(id: 'codex' | 'claude-code' = 'claude-code') {
  return new AgentProvider(settings, new MediaIngestClient(settings), id, 'Agent');
}

describe('subscription agent provider', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('asks Media Ingest for the agent’s own model list', async () => {
    const fetch = vi.fn(async (_url: string) =>
      Response.json({ models: [{ id: 'sonnet', name: 'Sonnet 5.5' }] }),
    );
    vi.stubGlobal('fetch', fetch);
    await expect(agent().listModels()).resolves.toEqual([{ id: 'sonnet', name: 'Sonnet 5.5' }]);
    expect(String(fetch.mock.calls[0]![0])).toBe('https://mi.test/v1/agents/claude-code/models');
  });

  it('runs a prompt on the agent through Media Ingest, instructions apart from the input', async () => {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
      Response.json({ text: 'TLDR' }),
    );
    vi.stubGlobal('fetch', fetch);
    await expect(agent('codex').complete(request)).resolves.toBe('TLDR');
    const [url, init] = fetch.mock.calls[0]!;
    expect(String(url)).toBe('https://mi.test/v1/completions');
    expect(JSON.parse(String(init.body))).toEqual({
      provider: 'codex',
      model: 'sonnet',
      instructions: 'Summarize.',
      input: 'Post body',
    });
  });

  it('ends a completion when the analysis is stopped', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string, init: RequestInit) =>
          new Promise<Response>((_, reject) => {
            if (init.signal!.aborted) reject(init.signal!.reason);
            init.signal!.addEventListener('abort', () => reject(init.signal!.reason));
          }),
      ),
    );
    const abort = new AbortController();
    const done = agent().complete({ ...request, signal: abort.signal });
    abort.abort(new Error('stopped'));
    await expect(done).rejects.toThrow('stopped');
  });

  it('fails an empty answer', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ text: '  ' })),
    );
    await expect(agent().complete(request)).rejects.toThrow(/empty answer/);
  });

  it('is configured only with a Media Ingest URL and token', async () => {
    await expect(agent().isConfigured()).resolves.toBe(true);
    const bare = new AgentProvider(
      { get: async () => null, require: async () => '' },
      new MediaIngestClient(settings),
      'codex',
      'Codex',
    );
    await expect(bare.isConfigured()).resolves.toBe(false);
  });
});
