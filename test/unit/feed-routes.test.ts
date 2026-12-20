import { describe, expect, it, vi } from 'vitest';
import type { PostListFilter } from '../../src/db/posts-repo.js';
import type { Channel, PostPreview } from '../../src/domain/models.js';
import { createApp } from '../../src/web/app.js';
import type { WebDeps } from '../../src/web/deps.js';
import { CHANNEL_KEYS, FEED_KEYS, feedQuery, withParams } from '../../src/web/feed-filter.js';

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
