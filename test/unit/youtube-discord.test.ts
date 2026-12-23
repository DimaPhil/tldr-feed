import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Post } from '../../src/domain/models.js';
import { discordChannelId, discordPosts } from '../../src/sources/discord/discord-mapper.js';
import { DiscordProvider } from '../../src/sources/discord/discord-provider.js';
import { youtubeChannelQuery, youtubePosts } from '../../src/sources/youtube/youtube-mapper.js';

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
