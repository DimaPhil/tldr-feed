import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Post } from '../../src/domain/models.js';
import { discordChannelId, discordPosts } from '../../src/sources/discord/discord-mapper.js';
import { DiscordProvider } from '../../src/sources/discord/discord-provider.js';
import {
  type VideoState,
  youtubeChannelQuery,
  youtubeHold,
  youtubePosts,
} from '../../src/sources/youtube/youtube-mapper.js';
import { YouTubeProvider } from '../../src/sources/youtube/youtube-provider.js';

describe('youtube', () => {
  it.each([
    ['@fireship', { forHandle: '@fireship' }],
    ['fireship', { forHandle: '@fireship' }],
    ['https://www.youtube.com/@fireship/videos', { forHandle: '@fireship' }],
    ['https://youtube.com/channel/UCsBjURrPoezykLs9EqgamOA', { id: 'UCsBjURrPoezykLs9EqgamOA' }],
    ['UCsBjURrPoezykLs9EqgamOA', { id: 'UCsBjURrPoezykLs9EqgamOA' }],
  ])('parses %s', (input, expected) => {
    expect(youtubeChannelQuery(input)).toEqual(expected);
  });

  it.each(['https://www.youtube.com/c/Legacy', 'https://youtube.com/watch?v=abc', 'a b'])(
    'rejects %s',
    (input) => {
      expect(() => youtubeChannelQuery(input)).toThrow(/handle/);
    },
  );

  it('maps uploads to video-only posts and skips private videos', () => {
    const posts = youtubePosts([
      {
        snippet: {
          title: 'T',
          description: 'See https://x.dev',
          publishedAt: '2026-01-01T00:00:00Z',
        },
        contentDetails: { videoId: 'abc', videoPublishedAt: '2026-01-02T00:00:00Z' },
      },
      {
        snippet: { title: 'Private video', description: '', publishedAt: '2026-01-01T00:00:00Z' },
        contentDetails: { videoId: 'hidden' },
        status: { privacyStatus: 'private' },
      },
    ]);
    expect(posts).toEqual([
      {
        externalId: 'abc',
        publishedAt: new Date('2026-01-02T00:00:00Z'),
        text: 'T\n\nSee https://x.dev',
        url: 'https://www.youtube.com/watch?v=abc',
        links: ['https://x.dev'],
        media: [
          {
            contentType: 'video',
            url: 'https://www.youtube.com/watch?v=abc',
            thumbnailUrl: 'https://i.ytimg.com/vi/abc/mqdefault.jpg',
            source: { kind: 'youtube', uri: 'https://www.youtube.com/watch?v=abc' },
          },
        ],
      },
    ]);
  });
});

describe('youtube streams', () => {
  afterEach(() => vi.unstubAllGlobals());

  const MINUTE = 60_000;
  const HOUR = 60 * MINUTE;
  const now = Date.parse('2026-12-23T18:00:00Z');
  const at = (offset: number) => new Date(now + offset).toISOString();
  const video = (
    liveBroadcastContent: string,
    liveStreamingDetails?: VideoState['liveStreamingDetails'],
    uploadStatus = 'uploaded',
  ): VideoState => ({
    snippet: { publishedAt: at(-48 * HOUR), liveBroadcastContent },
    status: { uploadStatus },
    ...(liveStreamingDetails ? { liveStreamingDetails } : {}),
  });

  it.each([
    ['starts in 1 h', video('upcoming', { scheduledStartTime: at(HOUR) }), HOUR],
    ['starts next week', video('upcoming', { scheduledStartTime: at(168 * HOUR) }), 6 * HOUR],
    ['is 5 min late', video('upcoming', { scheduledStartTime: at(-5 * MINUTE) }), 10 * MINUTE],
    ['never started, unscheduled', video('upcoming', {}), 6 * HOUR],
    ['is live for 2 h', video('live', { actualStartTime: at(-2 * HOUR) }), 15 * MINUTE],
    ['is live for a month', video('live', { actualStartTime: at(-720 * HOUR) }), 6 * HOUR],
    ['just ended', video('none', { actualEndTime: at(-MINUTE) }, 'processed'), 59 * MINUTE],
    ['is still processed', video('none', { actualEndTime: at(-5 * HOUR) }), 30 * MINUTE],
  ])('holds back a stream that %s', (_name, state, delayMs) => {
    expect(youtubeHold(state, now)).toEqual({ reason: expect.any(String), delayMs });
  });

  it.each([
    ['a plain upload', video('none')],
    ['a processed recording', video('none', { actualEndTime: at(-HOUR) }, 'processed')],
    ['a recording stuck in processing', video('none', { actualEndTime: at(-26 * HOUR) })],
    ['a video the API does not know', undefined],
  ])('lets %s through', (_name, state) => {
    expect(youtubeHold(state, now)).toBeNull();
  });

  it('looks the video up by the id in its link', async () => {
    const urls: URL[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      urls.push(new URL(url));
      return Response.json({ items: [video('live', { actualStartTime: at(0) })] });
    });
    const provider = new YouTubeProvider({ get: async () => null, require: async () => 'key' });
    const uri = 'https://www.youtube.com/watch?v=DLolg5U5gQg';
    expect(await provider.mediaHold({ kind: 'youtube', uri })).toMatchObject({
      reason: 'The stream is live.',
    });
    expect(urls[0]!.pathname).toBe('/youtube/v3/videos');
    expect(urls[0]!.searchParams.get('id')).toBe('DLolg5U5gQg');
  });
});

describe('discord', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('looks up re-signed links under the identity of the stored ones', async () => {
    const url = 'https://cdn/a.png?ex=new';
    vi.stubGlobal('fetch', async () =>
      Response.json({ id: '9', attachments: [{ url, content_type: 'image/png' }] }),
    );
    const provider = new DiscordProvider({ get: async () => null, require: async () => 'token' });
    const channel = { externalId: '2', handle: '2', url: 'https://discord.com/channels/1/2' };
    expect(await provider.refreshMedia(channel, { externalId: '9' } as Post)).toEqual(
      new Map([['http:https://cdn/a.png', { kind: 'http', uri: url }]]),
    );
  });

  it.each([
    ['https://discord.com/channels/111/222', '222'],
    ['222', '222'],
    ['not a channel', null],
  ])('parses %s', (input, expected) => {
    expect(discordChannelId(input)).toBe(expected);
  });

  it('maps attachments by MIME type and keeps embeds as links', () => {
    const [post] = discordPosts(
      [
        {
          id: '9',
          content: 'hello',
          timestamp: '2026-03-01T00:00:00Z',
          attachments: [
            { url: 'https://cdn/a.png', content_type: 'image/png' },
            { url: 'https://cdn/a.zip', content_type: 'application/zip' },
          ],
          embeds: [{ url: 'https://news.example' }],
        },
      ],
      'https://discord.com/channels/1/2',
    );
    expect(post).toMatchObject({
      url: 'https://discord.com/channels/1/2/9',
      links: ['https://news.example'],
      media: [{ contentType: 'image', source: { kind: 'http', uri: 'https://cdn/a.png' } }],
    });
  });

  it('keeps messages that only carry embeds, as their title and description', () => {
    const [post] = discordPosts(
      [
        {
          id: '10',
          content: '',
          timestamp: '2026-03-01T00:00:00Z',
          embeds: [{ title: 'Release 2.0', description: 'Faster syncs', url: 'https://r.example' }],
        },
      ],
      'https://discord.com/channels/1/2',
    );
    expect(post?.text).toBe('Release 2.0\nFaster syncs');
  });
});
