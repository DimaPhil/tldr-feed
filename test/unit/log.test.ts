import { afterEach, expect, it, vi } from 'vitest';
import { AnalysisQueue } from '../../src/analysis/analysis-queue.js';
import { RETRY_DELAYS_MS } from '../../src/domain/models.js';
import type { PostsRepo } from '../../src/db/posts-repo.js';
import { fetchJson } from '../../src/lib/http.js';
import { logEvent } from '../../src/lib/log.js';
import { createApp } from '../../src/web/app.js';
import type { WebDeps } from '../../src/web/deps.js';

vi.hoisted(() => vi.stubEnv('LOG_LEVEL', 'debug'));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function capture() {
  const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  return () => {
    const lines = write.mock.calls.map(([line]) => String(line));
    expect(lines.join('')).not.toContain('SECRET');
    return lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  };
}

it('correlates HTTP requests by ID and logs route templates without credentials or error messages', async () => {
  const logs = capture();
  const app = createApp({
    settings: { get: async () => 'SECRET' },
    posts: {
      get: async () => {
        throw new Error('SECRET');
      },
    },
  } as unknown as WebDeps);
  const [failed, probe] = await Promise.all([
    app.request('/api/v1/posts/42?q=SECRET', {
      headers: { authorization: 'Bearer SECRET', 'x-request-id': 'trace-1' },
    }),
    app.request('/healthz'),
  ]);
  expect(failed.status).toBe(500);
  expect(logs()).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ requestId: 'trace-1', event: 'http.error', errorType: 'Error' }),
      expect.objectContaining({
        requestId: 'trace-1',
        event: 'http.request',
        route: '/api/v1/posts/:id',
        status: 500,
        durationMs: expect.any(Number),
      }),
      expect.objectContaining({
        requestId: probe.headers.get('x-request-id'),
        level: 'debug',
        route: '/healthz',
        status: 200,
      }),
    ]),
  );
});

it('links wait, external failure and retry to one claim without logging upstream data', async () => {
  const logs = capture();
  vi.stubGlobal('fetch', async () => new Response('SECRET', { status: 503 }));
  const claim = { id: 7, claimToken: 3, waitMs: 123 };
  const posts = {
    requeueStale: async () => 0,
    claimNext: async () => claim,
    get: async () => ({ ...claim, status: 'running', attempts: 1 }),
    retryLater: async () => {},
  } as unknown as PostsRepo;
  const queue = new AnalysisQueue(
    posts,
    {
      analyze: () => fetchJson<void>('https://example.org/SECRET', { service: 'example' }),
    },
    { concurrency: 1 },
  );
  await queue.runOnce();
  logEvent('info', 'outside', { prompt: 'SECRET', token: 'SECRET' });
  expect(logs()).toMatchObject([
    { event: 'analysis.started', jobId: '7:3', waitMs: 123 },
    {
      event: 'external.request',
      jobId: '7:3',
      service: 'example',
      status: 503,
      durationMs: expect.any(Number),
    },
    {
      event: 'analysis.retry_scheduled',
      jobId: '7:3',
      attempts: 1,
      delayMs: RETRY_DELAYS_MS[0],
      errorType: 'HttpError',
    },
    { event: 'outside' },
  ]);
  expect(logs().at(-1)).not.toHaveProperty('jobId');
});
