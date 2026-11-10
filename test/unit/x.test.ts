import { afterEach, describe, expect, it, vi } from 'vitest';
import { UserError } from '../../src/lib/errors.js';
import {
  type FxStatus,
  type FxTimelineEntry,
  videoUrl,
  xHandle,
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
});
