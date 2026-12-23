import { describe, expect, it, vi } from 'vitest';
import type { PostActivity } from '../../src/db/posts-repo.js';
import { type Channel, type ChannelActivity, STOPPED_ERROR } from '../../src/domain/models.js';
import { ChannelActivityBadge } from '../../src/web/views/components/channel-activity.js';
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
    startedAt: null,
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
    startedAt: at,
    text: 'A long video\nmore',
    media: [
      { jobId: 'job-old', jobPending: false, analyzed: true, error: null },
      { jobId: 'job-10', jobPending: true, analyzed: true, error: null },
    ] as PostActivity['media'],
  }),
  row({ id: 11, status: 'queued', attempts: 1, error: 'boom', retryAt: at, text: 'Held back' }),
  row({ id: 14, status: 'queued', error: 'The stream is live.', retryAt: at, text: 'Stream' }),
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
  // Complete counts: channel 2 has one more queued post than the listing shows.
  const activityCounts = vi.fn(async (_since: Date) => [
    { channelId: 2, running: 1, queued: 3, failed: 0 },
    { channelId: 1, running: 0, queued: 0, failed: 2 },
  ]);
  const finishedRows = [
    row({
      id: 20,
      status: 'done',
      startedAt: new Date('2026-12-15T23:58:30Z'),
      finishedAt: at,
      text: 'Finished <talk>',
      media: [
        { jobId: 'job-20', jobPending: false, analyzed: true, error: null },
      ] as PostActivity['media'],
    }),
    row({ id: 21, channelId: 1, status: 'failed', error: 'Bad', finishedAt: at, text: 'Broken' }),
  ];
  const finished = vi.fn(
    async (_limit: number, _before: unknown, _channel?: number) => finishedRows,
  );
  const mediaJobs = {
    get: vi.fn(async (id: string) => ({ id, status: 'running', stage: 'framing' })),
  };
  const app = createApp({
    settings: { get: async () => null },
    posts: { activity, activityCounts, finished },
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
  return { app, queue, activity, activityCounts, finished, mediaJobs, post };
}

describe('jobs dashboard', () => {
  it('groups posts by channel, busiest first, with live stage, retry info and actions', async () => {
    const { app, activity, mediaJobs } = setup();
    const html = await (await app.request('/jobs')).text();
    expect(activity.mock.calls[0]![0].getTime()).toBeLessThan(Date.now() - 23 * 3_600_000);
    expect(mediaJobs.get).toHaveBeenCalledWith('job-10');
    expect(html.indexOf('>Busy</a>')).toBeLessThan(html.indexOf('>Quiet</a>'));
    expect(html).toContain('1 running · 3 queued · 2 failed');
    expect(html).toContain('and 1 more not listed');
    expect(html).toContain('every 5s [document.visibilityState');
    expect(html).toContain('framing');
    // A row's title opens the post; the original is one icon further.
    expect(html).toContain('<a class="job-title" href="/posts/10">A long video</a>');
    expect(html).toContain('href="https://src.test/p" target="_blank"');
    expect(html).toContain('Retry 2/4');
    expect(html).toContain('>Waiting</span>');
    expect(html).toContain('data-tip="Check now"');
    expect(html).toContain('>Stopped</span>');
    expect(html).toContain('data-tip="Bad media"');
    expect(html).toContain('hx-post="/jobs/hurry"');
    expect(html).toContain('href="/media-jobs/job-10"');
  });

  it('redirects to the Media Ingest job page, preferring the admin URL', async () => {
    const settings: Record<string, string | null> = {
      media_ingest_url: 'http://media-ingester-api-1:4000',
      media_ingest_admin_url: 'http://ingest.tail:4000/',
    };
    const app = createApp({
      settings: { get: async (key: string) => settings[key] ?? null },
      publicUrl: null,
    } as unknown as WebDeps);
    const open = (id: string) => app.request(`/media-jobs/${id}`);
    expect((await open('86220b07-14bb')).headers.get('location')).toBe(
      'http://ingest.tail:4000/admin/jobs/86220b07-14bb',
    );
    settings.media_ingest_admin_url = null;
    expect((await open('j1')).headers.get('location')).toBe(
      'http://media-ingester-api-1:4000/admin/jobs/j1',
    );
    expect((await open('a%2Fb')).status).toBe(404);
    settings.media_ingest_url = null;
    expect((await open('j1')).status).toBe(422);
  });

  it('stops, retries and hurries by post, channel or everything', async () => {
    const { queue, post } = setup();
    expect((await post('/jobs/stop', { channelId: '2' })).status).toBe(200);
    expect(queue.stopAnalysis).toHaveBeenLastCalledWith({ channelId: 2 });
    await post('/jobs/stop', { scope: 'all' });
    expect(queue.stopAnalysis).toHaveBeenLastCalledWith({});
    // A request that lost its scope stops nothing.
    expect((await post('/jobs/stop')).status).toBe(400);
    await post('/jobs/retry', { postId: '13' });
    expect(queue.retryFailed).toHaveBeenLastCalledWith({ postId: 13 }, expect.any(Date));
    await post('/jobs/hurry', { postId: '11' });
    expect(queue.enqueue).toHaveBeenLastCalledWith(11);
    expect((await post('/jobs/hurry')).status).toBe(400);
    expect((await post('/jobs/stop', { postId: 'x' })).status).toBe(400);
  });

  it('shows an empty board when nothing is going on, polling slowly', async () => {
    const { app, activity, activityCounts } = setup();
    activity.mockResolvedValueOnce([]);
    activityCounts.mockResolvedValueOnce([]);
    const html = await (await app.request('/jobs/board')).text();
    expect(html).toContain('Nothing is being analyzed');
    expect(html).toContain('every 30s [document.visibilityState');
  });

  it('shows a stage only for a job still under way, and links sources only over http(s)', async () => {
    const { app, mediaJobs, activity } = setup();
    mediaJobs.get.mockResolvedValueOnce({ id: 'job-10', status: 'failed', stage: 'failed' });
    activity.mockResolvedValueOnce([{ ...board[0]!, url: 'javascript:alert(1)' }]);
    const html = await (await app.request('/jobs/board')).text();
    expect(html).not.toContain('>failed<');
    expect(html).not.toContain('javascript:');
  });
});

const badge = (activity: ChannelActivity) =>
  ChannelActivityBadge({ channelId: 7, activity }).toString();

describe('finished jobs', () => {
  it('lists done and failed posts newest first, each opening its post, job and channel', async () => {
    const { app, finished } = setup();
    const html = await (await app.request('/jobs/finished')).text();
    expect(finished).toHaveBeenCalledWith(51, null, undefined);
    expect(html).toContain('<a href="/jobs/finished" aria-current="page">Finished</a>');
    expect(html).toContain('<a class="job-title" href="/posts/20">Finished &lt;talk&gt;</a>');
    expect(html).toContain('href="/media-jobs/job-20"');
    expect(html).toContain('<span class="badge ok">Done</span>');
    expect(html).toContain('data-tip="Run took 1m 30s"');
    expect(html).toContain('<a class="job-channel muted" href="/channels/1">Quiet</a>');
    // Never refreshes, unlike the active board.
    expect(html).not.toContain('hx-trigger="every');
    expect(html).not.toContain('load-more');
  });

  it('pages by when runs ended, within one channel when asked', async () => {
    const { app, finished } = setup();
    finished.mockResolvedValueOnce(
      Array.from({ length: 51 }, (_, i) => row({ id: 100 - i, status: 'done', finishedAt: at })),
    );
    const html = await (await app.request('/jobs/finished?channel=2')).text();
    expect(finished).toHaveBeenLastCalledWith(51, null, 2);
    expect(html).toContain('<option value="2" selected="">Busy</option>');
    expect(html).not.toContain('class="job-channel');
    expect(html).toContain(
      'hx-get="/jobs/finished/rows?cursor=2026-12-16T00%3A00%3A00.000Z_51&amp;channel=2"',
    );
    const rows = await (
      await app.request('/jobs/finished/rows?cursor=2026-12-16T00:00:00.000Z_51&channel=2')
    ).text();
    expect(finished).toHaveBeenLastCalledWith(51, { finishedAt: at, id: 51 }, 2);
    expect(rows).not.toContain('<html');
  });
});

describe('channel activity badge', () => {
  it('shows running, queued and held-back posts in a slot a refresh can replace', () => {
    const html = badge({ running: 1, queued: 3, retrying: 1 });
    expect(html).toContain('1 analyzing · 2 queued · 1 waiting');
    expect(html).toContain('href="/jobs"');
    expect(html).toContain('id="channel-activity-7"');
    expect(html).toContain('class="channel-activity badge running"');
    expect(badge({ running: 0, queued: 2, retrying: 0 })).not.toContain('running');
    expect(badge({ running: 0, queued: 0, retrying: 0 })).toBe(
      '<span id="channel-activity-7" class="channel-activity"></span>',
    );
  });

  it('refreshes every row from one query, out of band, slowing down when idle', async () => {
    let busy = true;
    const activityAll = vi.fn(async () => [
      { channelId: 1, running: busy ? 2 : 0, queued: 0, retrying: 0 },
      { channelId: 2, running: 0, queued: 0, retrying: 0 },
    ]);
    const app = createApp({
      settings: { get: async () => null },
      channels: { activityAll },
      publicUrl: null,
    } as unknown as WebDeps);
    const html = await (await app.request('/channels/activity')).text();
    expect(activityAll).toHaveBeenCalledTimes(1);
    expect(html).toContain('id="channel-activity-1"');
    expect(html).toContain('2 analyzing');
    expect(html).toContain(
      '<span id="channel-activity-2" class="channel-activity" hx-swap-oob="true">',
    );
    expect(html).toContain('every 10s');
    busy = false;
    expect(await (await app.request('/channels/activity')).text()).toContain('every 60s');
  });
});
