import { describe, expect, it, vi } from 'vitest';
import type { PostActivity } from '../../src/db/posts-repo.js';
import { type Channel, STOPPED_ERROR } from '../../src/domain/models.js';
import { createApp } from '../../src/web/app.js';
import type { WebDeps } from '../../src/web/deps.js';

const channels = [
  { id: 1, title: 'Quiet', provider: 'telegram', avatarUrl: null },
  { id: 2, title: 'Busy', provider: 'youtube', avatarUrl: null },
] as Channel[];

const at = new Date('2026-12-16T00:00:00Z');
const row = (fields: Partial<PostActivity>): PostActivity =>
  ({
    channelId: 2,
    status: 'queued',
    error: null,
    attempts: 0,
    retryAt: null,
    queuedAt: at,
    claimedAt: null,
    finishedAt: null,
    text: '',
    url: 'https://src.test/p',
    article: null,
    media: [],
    ...fields,
  }) as PostActivity;

const board = [
  row({
    id: 10,
    status: 'running',
    attempts: 2,
    claimedAt: at,
    text: 'A long video\nmore',
    media: [{ jobId: 'job-10', analyzed: false, error: null }] as PostActivity['media'],
  }),
  row({ id: 11, status: 'queued', attempts: 1, error: 'boom', retryAt: at, text: 'Held back' }),
  row({ id: 12, channelId: 1, status: 'failed', error: STOPPED_ERROR, finishedAt: at, text: 'S' }),
  row({ id: 13, channelId: 1, status: 'failed', error: 'Bad media', finishedAt: at, text: 'F' }),
];

function setup() {
  const queue = {
    enqueue: vi.fn(async () => {}),
    stopAnalysis: vi.fn(async () => 1),
    retryFailed: vi.fn(async () => 1),
  };
  const activity = vi.fn(async (_since: Date) => board);
  const mediaJobs = {
    get: vi.fn(async (id: string) => ({ id, status: 'running', stage: 'framing' })),
  };
  const app = createApp({
    settings: { get: async () => null },
    posts: { activity },
    channels: { list: async () => channels },
    queue,
    mediaJobs,
    publicUrl: null,
  } as unknown as WebDeps);
  const post = (path: string, body: Record<string, string> = {}) =>
    app.request(path, {
      method: 'POST',
      headers: { 'HX-Request': 'true', 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(body).toString(),
    });
  return { app, queue, activity, mediaJobs, post };
}

describe('jobs dashboard', () => {
  it('groups posts by channel, busiest first, with live stage, retry info and actions', async () => {
    const { app, activity, mediaJobs } = setup();
    const html = await (await app.request('/jobs')).text();
    expect(activity.mock.calls[0]![0].getTime()).toBeLessThan(Date.now() - 23 * 3_600_000);
    expect(mediaJobs.get).toHaveBeenCalledWith('job-10');
    expect(html.indexOf('>Busy</a>')).toBeLessThan(html.indexOf('>Quiet</a>'));
    expect(html).toContain('1 running · 1 queued · 2 failed');
    expect(html).toContain('framing');
    expect(html).toContain('A long video</a>');
    expect(html).toContain('Retry 2/4');
    expect(html).toContain('>Stopped</span>');
    expect(html).toContain('data-tip="Bad media"');
    expect(html).toContain('hx-post="/jobs/hurry"');
    expect(html).toContain('hx-trigger="every 5s"');
  });

  it('stops, retries and hurries by post, channel or everything', async () => {
    const { queue, post } = setup();
    expect((await post('/jobs/stop', { channelId: '2' })).status).toBe(200);
    expect(queue.stopAnalysis).toHaveBeenLastCalledWith({ channelId: 2 });
    await post('/jobs/stop');
    expect(queue.stopAnalysis).toHaveBeenLastCalledWith({});
    await post('/jobs/retry', { postId: '13' });
    expect(queue.retryFailed).toHaveBeenLastCalledWith({ postId: 13 }, expect.any(Date));
    await post('/jobs/hurry', { postId: '11' });
    expect(queue.enqueue).toHaveBeenLastCalledWith(11);
    expect((await post('/jobs/hurry')).status).toBe(400);
    expect((await post('/jobs/stop', { postId: 'x' })).status).toBe(400);
  });

  it('shows an empty board when nothing is going on', async () => {
    const { app, activity } = setup();
    activity.mockResolvedValueOnce([]);
    expect(await (await app.request('/jobs/board')).text()).toContain('Nothing is being analyzed');
  });
});
