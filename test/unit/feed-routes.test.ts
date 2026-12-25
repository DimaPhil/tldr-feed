import { describe, expect, it, vi } from 'vitest';
import type { PostListFilter } from '../../src/db/posts-repo.js';
import type { Channel, PostPreview } from '../../src/domain/models.js';
import { WaitError } from '../../src/lib/request-gate.js';
import { createApp } from '../../src/web/app.js';
import { ASSET_VERSION } from '../../src/web/assets.js';
import type { WebDeps } from '../../src/web/deps.js';
import { CHANNEL_KEYS, FEED_KEYS, feedQuery, withParams } from '../../src/web/feed-filter.js';
import { fakeShowcases } from '../support/showcase-fake.js';

describe('feed filters', () => {
  it('reads valid filters into params and a query filter, dropping the rest', () => {
    const before = Date.now();
    const { params, filter } = feedQuery(
      {
        q: ' agents ',
        status: 'pending',
        type: 'video',
        since: '7d',
        section: '4',
        channel: '9',
        category: 'AI',
        site: 'ignored.test',
      },
      FEED_KEYS,
    );
    expect(params).toEqual({
      q: 'agents',
      status: 'pending',
      type: 'video',
      since: '7d',
      section: '4',
      channel: '9',
      category: 'AI',
    });
    expect(filter).toMatchObject({
      query: 'agents',
      statuses: ['queued', 'running'],
      contentType: 'video',
      sectionId: 4,
      channelId: 9,
      category: 'AI',
    });
    expect(filter.since!.getTime()).toBeGreaterThanOrEqual(before - 7 * 86_400_000);
    expect(filter.since!.getTime()).toBeLessThanOrEqual(Date.now() - 7 * 86_400_000);

    const bad = feedQuery(
      { status: 'deleted', type: 'pdf', since: '1y', section: '-1', channel: 'x', q: ' ' },
      FEED_KEYS,
    );
    expect(bad).toEqual({ params: {}, filter: {} });
    // A channel's page has no channel, section or time filter.
    expect(feedQuery({ channel: '9', since: '7d', site: 'a.test' }, CHANNEL_KEYS).params).toEqual({
      site: 'a.test',
    });
  });

  it('builds links without empty params', () => {
    expect(withParams('/', {})).toBe('/');
    expect(withParams('/feed/posts', { q: 'a b', status: '', cursor: 'c' })).toBe(
      '/feed/posts?q=a+b&cursor=c',
    );
  });
});

const post = (id: number, channelId: number): PostPreview =>
  ({
    id,
    channelId,
    channelProvider: 'telegram',
    publishedAt: new Date(Date.UTC(2026, 11, 20 - id)),
    title: null,
    text: `Post ${id}`,
    url: `https://t.me/x/${id}`,
    links: [],
    status: 'done',
    summary: null,
    categories: [],
    error: null,
    media: [],
    frames: [],
    article: null,
    transcript: null,
  }) as unknown as PostPreview;

describe('feed', () => {
  const channels = [
    { id: 1, title: 'Zeta <news>', provider: 'telegram', avatarUrl: null, sectionId: null },
    { id: 2, title: 'Alpha', provider: 'youtube', avatarUrl: null, sectionId: 4 },
  ] as Channel[];
  function setup(rows: PostPreview[]) {
    const list = vi.fn(async (_limit: number, _before: unknown, _filter: PostListFilter) => rows);
    const app = createApp({
      posts: { list },
      channels: { list: async () => channels },
      sections: { list: async () => [{ id: 4, name: 'AI', position: 0 }] },
      categories: { list: async () => [] },
      showcases: fakeShowcases(),
      publicUrl: null,
    } as unknown as WebDeps);
    return { app, list };
  }

  it('lists posts of every channel, naming each one, filtered from the URL', async () => {
    const rows = Array.from({ length: 21 }, (_, i) => post(i + 1, (i % 2) + 1));
    const { app, list } = setup(rows);
    const html = await (await app.request('/?status=failed&section=4&bogus=1')).text();
    expect(list).toHaveBeenCalledWith(21, null, { statuses: ['failed'], sectionId: 4 });
    expect(html).toContain('<a href="/" aria-current="page">Feed</a>');
    expect(html).toContain('<a class="post-channel" href="/channels/1">');
    expect(html).toContain('Zeta &lt;news&gt;</span>');
    expect(html).toContain('<option value="failed" selected="">Failed</option>');
    // Twenty shown, the next page continues after the last of them, filters kept.
    expect(html.match(/<article class="post"/g)).toHaveLength(20);
    expect(html).toContain('hx-get="/feed/posts?status=failed&amp;section=4&amp;cursor=2026-11-30');
    // The feed filters itself: no second search in the top bar.
    expect(html).not.toContain('class="top-search');
  });

  it('pages without touching the URL, and replaces it when the filters change', async () => {
    const { app, list } = setup([post(1, 2)]);
    const more = await app.request('/feed/posts?type=video&cursor=2026-12-01T00:00:00.000Z_5', {
      headers: { 'HX-Request': 'true' },
    });
    expect(list.mock.calls[0]![1]).toEqual({
      publishedAt: new Date('2026-12-01T00:00:00Z'),
      id: 5,
    });
    expect(more.headers.get('HX-Replace-Url')).toBeNull();
    expect(await more.text()).not.toContain('load-more');

    const changed = await app.request('/feed/posts?q=agents&status=', {
      headers: { 'HX-Request': 'true', 'HX-Trigger': 'filters' },
    });
    expect(changed.headers.get('HX-Replace-Url')).toBe('/?q=agents');
  });
});

describe('follow mode', () => {
  it('saves a known mode and refuses anything else', async () => {
    const channel = { id: 1, provider: 'telegram', autoFollow: true, autoFollowSince: null };
    const setFollowMode = vi.fn(async () => channel);
    const app = createApp({
      channels: { get: async () => channel, setFollowMode },
      sources: { get: () => ({}) },
      monitor: { followChanged: async () => {} },
    } as unknown as WebDeps);
    const choose = (mode: string) =>
      app.request('/channels/1/follow', {
        method: 'POST',
        headers: { 'HX-Request': 'true' },
        body: new URLSearchParams({ mode }),
      });
    expect(await (await choose('update')).text()).toContain('data-mode="update"');
    expect(setFollowMode).toHaveBeenCalledWith(1, 'update');
    expect((await choose('always')).status).toBe(422);
    expect(setFollowMode).toHaveBeenCalledTimes(1);
  });
});

describe('saving a setting', () => {
  it('lets the monitor try failed channels again', async () => {
    const retryFailed = vi.fn();
    const app = createApp({
      settings: { set: async () => {}, get: async () => null, describe: async () => null },
      llms: { forgetModels: () => {} },
      monitor: { retryFailed },
    } as unknown as WebDeps);
    await app.request('/admin/settings/youtube_api_key', {
      method: 'POST',
      headers: { 'HX-Request': 'true' },
      body: new URLSearchParams({ value: 'new-key' }),
    });
    expect(retryFailed).toHaveBeenCalledTimes(1);
  });
});

describe('response compression', () => {
  it('compresses pages for clients that accept it, and only for them', async () => {
    const empty = { list: async () => [] };
    const app = createApp({
      channels: empty,
      sections: empty,
      categories: empty,
      posts: empty,
    } as unknown as WebDeps);
    const plain = await app.request('/');
    expect(plain.headers.get('Content-Encoding')).toBeNull();
    const gzip = await app.request('/', { headers: { 'Accept-Encoding': 'gzip' } });
    expect(gzip.headers.get('Content-Encoding')).toBe('gzip');
    expect(gzip.headers.get('Vary')).toContain('Accept-Encoding');
    const body = gzip.body!.pipeThrough(new DecompressionStream('gzip'));
    expect(await new Response(body).text()).toBe(await plain.text());
  });
});

describe('Telegram channel topics', () => {
  it('keeps the topic and search through filter changes, pagination and sync', async () => {
    const channel = { id: 1, title: 'Forum', provider: 'telegram', sectionId: null };
    const topic = { id: 7, title: 'Q&A' };
    const item = { ...post(2, 1), topic };
    const page = vi.fn(async () => ({ posts: [item], next: 'older' }));
    const empty = { list: async () => [] };
    const check = vi.fn(async () => 1);
    const fetching = { storedOnly: false };
    const app = createApp({
      channels: { get: async () => channel },
      sources: { get: () => ({ label: 'Telegram', contentTypes: ['text'] }) },
      feed: { page },
      monitor: { check },
      posts: {
        topics: async () => [{ ...topic, count: 22 }],
        get: async () => item,
        preview: async () => item,
        neighbors: async () => ({ newer: null, older: null }),
      },
      sections: empty,
      categories: empty,
      prompts: empty,
      llms: { list: () => [] },
      settings: { get: async () => null },
      showcases: fakeShowcases(),
    } as unknown as WebDeps);
    const params = 'q=widgets&status=done&topic=7';
    const filter = { query: 'widgets', statuses: ['done'], topicId: 7 };
    const path = `/channels/1?${params}`;
    const stale = await app.request(path, { headers: { 'HX-Boosted': 'true' } });
    expect(stale.headers.get('HX-Redirect')).toBe(path);
    const html = await (
      await app.request(path, {
        headers: { 'HX-Boosted': 'true', 'X-Asset-Version': ASSET_VERSION },
      })
    ).text();
    expect(html).toContain('<option value="">All topics</option>');
    expect(html).toContain('value="7" selected');
    expect(html).toContain('<span>Q&amp;A</span><small><span> · </span>22</small>');
    expect(html).toContain('href="/channels/1?q=widgets&amp;status=done&amp;topic=7"');
    const polled = await app.request('/posts/2/card', {
      headers: { 'HX-Current-URL': 'https://example.com/channels/1?q=widgets' },
    });
    expect(await polled.text()).toContain('href="/channels/1?q=widgets&amp;topic=7"');
    const detail = await (await app.request('/posts/2')).text();
    expect(detail).toContain('href="/channels/1?topic=7">Q&amp;A</a>');
    const changed = await app.request(`/channels/1/posts?${params}`, {
      headers: { 'HX-Trigger': 'filters' },
    });
    expect(changed.headers.get('HX-Replace-Url')).toBe(`/channels/1?${params}`);
    expect(await changed.text()).toContain(
      'q=widgets&amp;status=done&amp;topic=7&amp;cursor=older',
    );
    await app.request(`/channels/1/posts?${params}&cursor=older`);
    expect(page).toHaveBeenLastCalledWith(channel, 'older', filter, fetching);
    const synced = await app.request('/channels/1/sync', {
      method: 'POST',
      headers: { 'HX-Request': 'true' },
      body: new URLSearchParams(params),
    });
    expect(page).toHaveBeenLastCalledWith(channel, null, filter, fetching);
    expect(await synced.text()).toContain('value="7" selected');
    // The source just failed: show what is stored instead of calling it again.
    check.mockRejectedValueOnce(new Error('bad gateway'));
    const failed = await app.request('/channels/1/sync', {
      method: 'POST',
      headers: { 'HX-Request': 'true' },
      body: new URLSearchParams(params),
    });
    expect(failed.headers.get('HX-Trigger')).toContain('Check failed: bad gateway');
    expect(page).toHaveBeenLastCalledWith(channel, null, filter, { storedOnly: true });
    check.mockRejectedValueOnce(new WaitError('Telegram', Date.UTC(2026, 0, 1, 12)));
    const paused = await app.request('/channels/1/sync', {
      method: 'POST',
      headers: { 'HX-Request': 'true' },
      body: new URLSearchParams(params),
    });
    expect(paused.headers.get('HX-Trigger')).toContain(
      'Telegram asked to wait until 2026-01-01 12:00 UTC',
    );
    await app.request('/channels/1/posts?q=widgets&topic=');
    expect(page).toHaveBeenLastCalledWith(channel, null, { query: 'widgets' }, fetching);
  });
});
