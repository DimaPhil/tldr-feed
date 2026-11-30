import { afterEach, describe, expect, it, vi } from 'vitest';
import { UserError } from '../../src/lib/errors.js';
import { findToggle, readOptions } from '../../src/sources/channel-options.js';
import {
  type FxStatus,
  type FxTimelineEntry,
  videoUrl,
  xHandle,
  xPageMarker,
  xPosts,
} from '../../src/sources/x/x-mapper.js';
import { XProvider } from '../../src/sources/x/x-provider.js';

const OWNER = { id: '1', screen_name: 'owner' };
const OTHER = { id: '2', screen_name: 'other' };

function status(id: string, fields: Partial<FxStatus> = {}): FxStatus {
  return {
    type: 'status',
    id,
    url: `https://x.com/owner/status/${id}`,
    text: `post ${id}`,
    created_timestamp: 1_793_896_347,
    author: OWNER,
    ...fields,
  };
}

const VIDEO_FORMATS = [
  { container: 'm3u8', url: 'https://video.twimg.com/v/pl/a.m3u8' },
  { container: 'mp4', bitrate: 256000, url: 'https://video.twimg.com/v/vid/avc1/480x270/a.mp4' },
  { container: 'mp4', bitrate: 2176000, url: 'https://video.twimg.com/v/vid/avc1/1280x720/b.mp4' },
  {
    container: 'mp4',
    bitrate: 10368000,
    url: 'https://video.twimg.com/v/vid/avc1/1920x1080/c.mp4',
  },
];

describe('x handle', () => {
  it.each([
    ['@simonw', 'simonw'],
    ['simonw', 'simonw'],
    ['https://x.com/simonw', 'simonw'],
    ['twitter.com/simonw/status/123', 'simonw'],
    ['https://mobile.twitter.com/Simon_W?lang=en', 'Simon_W'],
  ])('parses %s', (input, expected) => {
    expect(xHandle(input)).toBe(expected);
  });

  it.each(['https://x.com/home', 'https://x.com/i/lists/1', 'a b', 'https://example.com/simonw'])(
    'rejects %s',
    (input) => {
      expect(() => xHandle(input)).toThrow(UserError);
    },
  );
});

describe('x posts', () => {
  afterEach(() => vi.restoreAllMocks());

  it('keeps own posts and drops reposts and replies to others', () => {
    const entries: FxTimelineEntry[] = [
      status('10', { reposted_by: OWNER, author: OTHER }),
      status('9', { replying_to: { screen_name: 'other', status: '5' } }),
      status('8', { text: 'see https://example.com/a.' }),
    ];
    expect(xPosts(entries, '1')).toEqual([
      {
        externalId: '8',
        publishedAt: new Date(1_793_896_347_000),
        text: 'see https://example.com/a.',
        url: 'https://x.com/owner/status/8',
        links: ['https://example.com/a'],
        media: [],
      },
    ]);
  });

  it('merges a self-thread into one post keyed by its first status', () => {
    const thread: FxTimelineEntry = {
      type: 'thread',
      conversation_id: '20',
      statuses: [
        status('22', { text: 'third', replying_to: { screen_name: 'owner' } }),
        status('20', { text: 'first' }),
        status('21', { text: 'second', replying_to: { screen_name: 'owner' } }),
        status('23', { text: 'stranger', author: OTHER }),
      ],
    };
    const [post] = xPosts([thread], '1');
    expect(post?.externalId).toBe('20');
    expect(post?.url).toBe('https://x.com/owner/status/20');
    expect(post?.text).toBe('first\n\nsecond\n\nthird');
  });

  it('skips a thread that starts as a reply to someone else', () => {
    const thread: FxTimelineEntry = {
      type: 'thread',
      conversation_id: '30',
      statuses: [status('30', { replying_to: { screen_name: 'other' } }), status('31')],
    };
    expect(xPosts([thread], '1')).toEqual([]);
  });

  it('inlines quotes and maps photos, videos and gifs to direct media links', () => {
    const [post] = xPosts(
      [
        status('40', {
          text: 'look',
          media: {
            all: [
              { type: 'photo', url: 'https://pbs.twimg.com/media/P.jpg?name=orig' },
              {
                type: 'video',
                url: 'https://video.twimg.com/v/vid/avc1/1920x1080/c.mp4',
                thumbnail_url: 'https://pbs.twimg.com/thumb.jpg',
                formats: VIDEO_FORMATS,
              },
              { type: 'card', url: 'https://example.com' },
            ],
          },
          quote: {
            ...status('39', { author: OTHER, text: 'quoted' }),
            url: 'https://x.com/other/status/39',
            media: {
              all: [
                {
                  type: 'gif',
                  url: 'https://video.twimg.com/tweet_video/G.mp4',
                  formats: [
                    {
                      container: 'mp4',
                      bitrate: 0,
                      url: 'https://video.twimg.com/tweet_video/G.mp4',
                    },
                  ],
                },
              ],
            },
          },
        }),
      ],
      '1',
    );
    expect(post?.text).toBe('look\n\nQuoting @other: quoted');
    expect(post?.links).toEqual(['https://x.com/other/status/39']);
    expect(post?.media).toEqual([
      {
        contentType: 'image',
        url: 'https://pbs.twimg.com/media/P.jpg?name=large',
        thumbnailUrl: 'https://pbs.twimg.com/media/P.jpg?name=small',
        source: { kind: 'http', uri: 'https://pbs.twimg.com/media/P.jpg?name=large' },
      },
      {
        contentType: 'video',
        url: 'https://x.com/owner/status/40',
        thumbnailUrl: 'https://pbs.twimg.com/thumb.jpg',
        source: { kind: 'http', uri: 'https://video.twimg.com/v/vid/avc1/1280x720/b.mp4' },
      },
      {
        contentType: 'video',
        url: 'https://x.com/other/status/39',
        thumbnailUrl: null,
        source: { kind: 'http', uri: 'https://video.twimg.com/tweet_video/G.mp4' },
      },
    ]);
  });

  it('keeps reposts when asked, dated just before the newer entry above them', () => {
    const hour = 3600;
    const entries: FxTimelineEntry[] = [
      status('50', { created_timestamp: 10 * hour }),
      status('49', { author: OTHER, reposted_by: OWNER, created_timestamp: 2 * hour }),
      status('48', { author: OWNER, reposted_by: OWNER, created_timestamp: 1 * hour }),
      status('47', { author: OTHER, reposted_by: OWNER, created_timestamp: 9 * hour }),
      status('46', { created_timestamp: 8 * hour }),
    ];
    const posts = xPosts(entries, '1', { reposts: true, newest: null });
    expect(posts.map((post) => [post.externalId, post.publishedAt.getTime()])).toEqual([
      ['50', 10 * hour * 1000],
      ['49', 10 * hour * 1000 - 1],
      ['47', 10 * hour * 1000 - 3],
      ['46', 8 * hour * 1000],
    ]);
    expect(posts[1]?.text).toBe('Repost of @other:\n\npost 49');
    expect(xPosts(entries, '1').map((post) => post.externalId)).toEqual(['50', '46']);
  });

  it('dates a repost below a thread before the thread’s first status', () => {
    const thread: FxTimelineEntry = {
      type: 'thread',
      conversation_id: '80',
      statuses: [
        status('80', { created_timestamp: 100 }),
        status('81', { created_timestamp: 300 }),
      ],
    };
    const repost = status('79', { author: OTHER, reposted_by: OWNER, created_timestamp: 50 });
    const posts = xPosts([thread, repost], '1', { reposts: true, newest: null });
    expect(posts.map((post) => post.publishedAt.getTime())).toEqual([100_000, 99_999]);
  });

  it('does not let an old pinned post drag down the dates of reposts below it', () => {
    const hour = 3600;
    const entries: FxTimelineEntry[] = [
      status('10', { created_timestamp: 1 * hour }), // pinned, years older than the rest
      status('59', { author: OTHER, reposted_by: OWNER, created_timestamp: 5 * hour }),
      status('58', { created_timestamp: 8 * hour }),
    ];
    const newest = new Date(20 * hour * 1000);
    const posts = xPosts(entries, '1', { reposts: true, newest });
    expect(posts.find((post) => post.externalId === '59')?.publishedAt).toEqual(
      new Date(20 * hour * 1000 - 1),
    );
  });

  it('survives a thread entry without statuses', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const broken = { type: 'thread', conversation_id: '1' } as unknown as FxTimelineEntry;
    expect(xPosts([status('71'), broken, status('69')], '1').map((p) => p.externalId)).toEqual([
      '71',
      '69',
    ]);
    vi.restoreAllMocks();
  });

  it('skips a malformed entry instead of failing the page', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const broken = status('70', {
      media: { all: [{ type: 'photo', url: 'not a url' }] },
    });
    expect(xPosts([status('71'), broken, status('69')], '1').map((p) => p.externalId)).toEqual([
      '71',
      '69',
    ]);
    vi.restoreAllMocks();
  });

  it('caps the newest reposts by the fetch time, or the page itself on older pages', () => {
    const entries = [status('60', { author: OTHER, reposted_by: OWNER, created_timestamp: 100 })];
    const newest = new Date(500_000);
    expect(xPosts(entries, '1', { reposts: true, newest })[0]?.publishedAt).toEqual(
      new Date(499_999),
    );
    expect(xPosts(entries, '1', { reposts: true, newest: null })[0]?.publishedAt).toEqual(
      new Date(100_000),
    );
  });

  it('falls back to the lightest mp4, then the media url', () => {
    const big = VIDEO_FORMATS.filter(
      (format) => !format.url.includes('x270') && !format.url.includes('x720'),
    );
    expect(videoUrl({ type: 'video', url: 'https://v/default.mp4', formats: big })).toBe(
      'https://video.twimg.com/v/vid/avc1/1920x1080/c.mp4',
    );
    expect(videoUrl({ type: 'video', url: 'https://v/default.mp4' })).toBe('https://v/default.mp4');
  });
});

describe('channel options', () => {
  const toggles = [{ key: 'reposts', label: 'Reposts', tip: '', default: false }] as const;

  it('reads stored JSON leniently: unknown keys ignored, missing or malformed ones defaulted', () => {
    expect(readOptions(toggles, { reposts: true, removed: 1 })).toEqual({ reposts: true });
    expect(readOptions(toggles, { reposts: 'yes' })).toEqual({ reposts: false });
    expect(readOptions(toggles, null)).toEqual({ reposts: false });
    expect(readOptions(toggles, undefined)).toEqual({ reposts: false });
  });

  it('rejects options the source does not declare', () => {
    expect(findToggle(toggles, 'reposts').key).toBe('reposts');
    expect(() => findToggle(toggles, 'replies')).toThrow(UserError);
  });
});

function stubFetch(responses: Record<string, { status?: number; body: unknown }>) {
  const calls: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      calls.push(url);
      const path = url.replace('https://fx.test/2', '');
      const match = responses[path] ?? { status: 404, body: { code: 404 } };
      return new Response(JSON.stringify(match.body), { status: match.status ?? 200 });
    }),
  );
  return calls;
}

const channel = { externalId: '1', handle: '@owner', url: 'https://x.com/owner' };

const ownPosts = (...ids: string[]) =>
  xPosts(
    ids.map((id) => status(id)),
    '1',
  );

describe('xPageMarker', () => {
  it('is stable for the same page and changes when a post arrives or the order moves', () => {
    expect(xPageMarker(ownPosts('9', '8'))).toBe(xPageMarker(ownPosts('9', '8')));
    expect(xPageMarker(ownPosts('10', '9', '8'))).not.toBe(xPageMarker(ownPosts('9', '8')));
    expect(xPageMarker(ownPosts('8', '9'))).not.toBe(xPageMarker(ownPosts('9', '8')));
    expect(xPageMarker([])).toEqual(expect.any(String));
    // A self-thread growing in place keeps its id and position but changes the marker.
    const grown = ownPosts('9', '8');
    grown[0] = { ...grown[0]!, text: `${grown[0]!.text}\n\nmore` };
    expect(xPageMarker(grown)).not.toBe(xPageMarker(ownPosts('9', '8')));
  });
});

describe('x provider', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('resolves a profile by handle', async () => {
    stubFetch({
      '/profile/owner': {
        body: { user: { ...OWNER, name: 'Owner', avatar_url: 'https://pbs.twimg.com/a.png' } },
      },
    });
    await expect(
      new XProvider('https://fx.test/2').resolve('https://x.com/owner'),
    ).resolves.toEqual({
      externalId: '1',
      handle: '@owner',
      title: 'Owner',
      url: 'https://x.com/owner',
      avatarUrl: 'https://pbs.twimg.com/a.png',
    });
  });

  it('reports unknown and protected accounts as user errors', async () => {
    stubFetch({
      '/profile/locked': { body: { user: { id: '3', screen_name: 'locked', protected: true } } },
    });
    const provider = new XProvider('https://fx.test/2');
    await expect(provider.resolve('@missing')).rejects.toThrow('X account @missing not found');
    await expect(provider.resolve('@locked')).rejects.toThrow(/Protected/);
  });

  it('pages the grouped timeline and stops when it is exhausted', async () => {
    const calls = stubFetch({
      '/profile/owner/statuses?count=20&groupthreads=true': {
        body: { results: [status('8')], cursor: { bottom: 'B1' } },
      },
      '/profile/owner/statuses?count=20&groupthreads=true&cursor=B1': {
        body: { results: [], cursor: { bottom: 'B2' } },
      },
    });
    const provider = new XProvider('https://fx.test/2');
    const first = await provider.fetchPage(channel, null, 20);
    expect(first.posts.map((post) => post.externalId)).toEqual(['8']);
    expect(first.nextCursor).toBe('B1');
    expect((await provider.fetchPage(channel, 'B1', 20)).nextCursor).toBeNull();
    expect(calls).toHaveLength(2);
  });

  it('offers no sync boundary when a page keeps only its first (maybe pinned) entry', async () => {
    stubFetch({
      '/profile/owner/statuses?count=20&groupthreads=true': {
        body: {
          results: [status('5'), status('60', { author: OTHER, reposted_by: OWNER })],
          cursor: { bottom: 'B1' },
        },
      },
      '/profile/owner/statuses?count=20&groupthreads=true&cursor=B1': {
        body: { results: [status('59'), status('58')], cursor: { bottom: 'B2' } },
      },
    });
    const provider = new XProvider('https://fx.test/2');
    expect((await provider.fetchPage(channel, null, 20)).boundary).toBeNull();
    expect((await provider.fetchPage(channel, 'B1', 20)).boundary).toBe('58');
  });

  it('marks each channel by its newest page, leaving failed ones unknown', async () => {
    const calls = stubFetch({
      '/profile/owner/statuses?count=10&groupthreads=true': {
        body: { results: [status('9'), status('8')] },
      },
    });
    const provider = new XProvider('https://fx.test/2');
    const missing = { ...channel, externalId: '4', handle: '@missing' };
    const markers = await provider.latestMarkers([channel, missing]);
    expect(markers.get('1')).toBe(xPageMarker(xPosts([status('9'), status('8')], '1')));
    expect(markers.get('4')).toBeNull();
    expect(calls).toHaveLength(2);
  });

  it('includes reposts only for channels that opted in', async () => {
    stubFetch({
      '/profile/owner/statuses?count=20&groupthreads=true': {
        body: {
          results: [status('71', { author: OTHER, reposted_by: OWNER }), status('70')],
          cursor: { bottom: 'B1' },
        },
      },
    });
    const provider = new XProvider('https://fx.test/2', () => 2_000_000_000_000);
    const ids = async (options?: Record<string, unknown>) =>
      (await provider.fetchPage({ ...channel, options }, null, 20)).posts.map((p) => p.externalId);
    expect(await ids()).toEqual(['70']);
    expect(await ids({ reposts: false })).toEqual(['70']);
    expect(await ids({ reposts: true })).toEqual(['71', '70']);
    expect(
      (await provider.fetchPage({ ...channel, options: { reposts: true } }, null, 20)).posts[0]
        ?.publishedAt,
    ).toEqual(new Date(2_000_000_000_000 - 1));
  });
});
