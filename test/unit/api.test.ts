import { describe, expect, it } from 'vitest';
import { type Article, parseFrameId } from '../../src/article/article.js';
import { postMarkdown } from '../../src/article/article-markdown.js';
import { encodeCursor } from '../../src/channels/post-feed.js';
import type { Channel, Post } from '../../src/domain/models.js';
import { youtubePosts } from '../../src/sources/youtube/youtube-mapper.js';
import { createApp } from '../../src/web/app.js';
import type { WebDeps } from '../../src/web/deps.js';

const FRAME = parseFrameId('ab'.repeat(32));
const LOST_FRAME = parseFrameId('cd'.repeat(32));
const article: Article = {
  title: 'Shipping fast',
  dek: 'How a release was saved.',
  takeaways: [],
  sections: [
    {
      heading: 'How',
      atMs: 61_000,
      paragraphs: ['Like this.'],
      figure: { frameId: FRAME, atMs: 61_500, caption: 'Pipeline', alt: 'Diagram' },
    },
    {
      heading: 'Lost',
      atMs: 90_000,
      paragraphs: [],
      figure: { frameId: LOST_FRAME, atMs: 90_000, caption: '', alt: '' },
    },
  ],
  audience: '',
  categories: ['AI'],
  language: 'en',
};
const [source] = youtubePosts([
  {
    snippet: { title: 'Demo', description: '', publishedAt: '2026-01-01' },
    contentDetails: { videoId: 'a-b_Cd01234' },
  },
]);
const video: Post = {
  ...source!,
  id: 7,
  channelId: 3,
  channelProvider: 'youtube',
  title: null,
  status: 'done',
  summary: 'plain rendering',
  categories: ['AI'],
  error: null,
  analysisRun: 1,
  claimToken: 1,
  attempts: 1,
  retryAt: null,
  forceFresh: false,
  analyzedAt: new Date('2026-01-02T03:04:05Z'),
  article,
  frames: [{ frameId: FRAME, atMs: 61_000, width: 640, height: 360 }],
  transcript: null,
  media: [{ ...source!.media[0]!, id: 1, position: 0, jobId: 'j', analysis: 'a', error: null }],
};
const note: Post = {
  ...video,
  id: 6,
  channelId: 4,
  url: 'https://t.me/c/6',
  text: 'A note\nwith details',
  summary: `Summary  of\nthe note. ${'x'.repeat(400)}`,
  article: null,
  frames: [],
  media: [],
};
const SEGMENTS = [{ startMs: 61_000, endMs: 65_000, text: 'Spoken words.' }];
const spoken: Post = {
  ...video,
  id: 8,
  transcript: {
    durationMs: 65_000,
    language: 'en',
    writer: 'codex',
    writerModel: 'gpt',
    engine: 'local sherpa-onnx',
  },
};
const fresh: Post = { ...note, id: 5, status: 'new', summary: null, analyzedAt: null };
const channels = [
  {
    id: 3,
    title: 'Videos',
    provider: 'youtube',
    handle: '@videos',
    url: 'https://y',
    sectionId: 2,
  },
  { id: 4, title: 'Notes', provider: 'telegram', handle: 'notes', url: 'https://t', sectionId: 9 },
] as Channel[];

const ORIGIN = 'https://feed.test';
const calls: unknown[][] = [];
let token: string | null = 'secret-token';
let listed: Post[] = [video, note];
const app = createApp({
  settings: { get: async () => token },
  posts: {
    list: async (...args: unknown[]) => {
      calls.push(args);
      return listed.slice(0, args[0] as number);
    },
    get: async (id: number) => [video, note, fresh, spoken].find((post) => post.id === id) ?? null,
    transcript: async (post: Post) =>
      post.transcript ? { ...post.transcript, segments: SEGMENTS } : null,
  },
  channels: {
    list: async () => channels,
    get: async (id: number) => channels.find((channel) => channel.id === id) ?? null,
  },
  sections: { list: async () => [{ id: 2, name: 'AI' }] },
  publicUrl: `${ORIGIN}/`,
} as unknown as WebDeps);

const get = (path: string, authorization: string | null = 'Bearer secret-token') =>
  app.request(`/api/v1${path}`, { headers: authorization ? { Authorization: authorization } : {} });
const error = async (response: Response) =>
  ((await response.json()) as { error: { code: string; message: string } }).error.code;

describe('API access', () => {
  it('is off until a token is saved, then requires it', async () => {
    token = null;
    const off = await get('/posts');
    expect(off.status).toBe(503);
    expect(await off.json()).toEqual({
      error: { code: 'api_disabled', message: expect.stringContaining('Admin') },
    });
    token = 'secret-token';
    for (const header of [null, 'Bearer wrong', 'Bearer secret-token-and-more', 'secret-token']) {
      const denied = await get('/posts', header);
      expect(denied.status).toBe(401);
      expect(denied.headers.get('www-authenticate')).toBe('Bearer');
      expect(await error(denied)).toBe('unauthorized');
    }
    expect((await get('/posts')).status).toBe(200);
    expect((await get('/posts', 'bearer secret-token')).status).toBe(200);
  });

  it('is read-only and answers unknown paths and bad parameters in JSON', async () => {
    const write = await app.request('/api/v1/posts', {
      method: 'POST',
      headers: { Authorization: 'Bearer secret-token', 'HX-Request': 'true' },
    });
    expect(write.status).toBe(405);
    expect(await error(write)).toBe('method_not_allowed');
    expect(await error(await get('/nothing'))).toBe('not_found');
    expect((await get('/posts/99')).status).toBe(404);
    expect(await error(await get('/posts/abc'))).toBe('not_found');
    for (const query of [
      'limit=0',
      'limit=101',
      'limit=x',
      'since=yesterday',
      'channel=-1',
      'status=bogus',
      'cursor=garbage',
    ]) {
      const response = await get(`/posts?${query}`);
      expect([query, response.status]).toEqual([query, 400]);
      expect(await error(response)).toBe('invalid_parameter');
    }
  });
});

describe('API posts', () => {
  it('lists analysed posts by default, shaped for picking what to read', async () => {
    calls.length = 0;
    const response = await get('/posts');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(calls).toEqual([[21, null, { status: 'done' }]]);
    expect(await response.json()).toEqual({
      posts: [
        {
          id: 7,
          channel: { id: 3, title: 'Videos', provider: 'youtube' },
          url: video.url,
          publishedAt: '2026-01-01T00:00:00.000Z',
          analyzedAt: '2026-01-02T03:04:05.000Z',
          status: 'done',
          categories: ['AI'],
          title: 'Shipping fast',
          brief: 'How a release was saved.',
          hasArticle: true,
          hasTranscript: false,
          links: {
            html: `${ORIGIN}/posts/7/article`,
            markdown: `${ORIGIN}/posts/7/article.md`,
            transcript: null,
          },
        },
        {
          id: 6,
          channel: { id: 4, title: 'Notes', provider: 'telegram' },
          url: 'https://t.me/c/6',
          publishedAt: '2026-01-01T00:00:00.000Z',
          analyzedAt: '2026-01-02T03:04:05.000Z',
          status: 'done',
          categories: ['AI'],
          title: 'A note',
          brief: `Summary of the note. ${'x'.repeat(278)}…`,
          hasArticle: false,
          hasTranscript: false,
          links: { html: null, markdown: `${ORIGIN}/posts/6/article.md`, transcript: null },
        },
      ],
      nextCursor: null,
    });
  });

  it('passes filters on and returns a cursor while more exist', async () => {
    calls.length = 0;
    const cursor = encodeCursor(video);
    const query = new URLSearchParams({
      q: ' widgets ',
      channel: '4',
      since: '2026-01-01T00:00:00Z',
      status: 'any',
      limit: '1',
      cursor,
    });
    const page = (await (await get(`/posts?${query}`)).json()) as {
      posts: { id: number }[];
      nextCursor: string;
    };
    expect(calls).toEqual([
      [
        2,
        { publishedAt: video.publishedAt, id: 7 },
        { query: 'widgets', channelId: 4, since: new Date('2026-01-01T00:00:00Z') },
      ],
    ]);
    expect(page.posts.map((post) => post.id)).toEqual([7]);
    expect(page.nextCursor).toBe(cursor);
    await get('/posts?status=failed');
    expect(calls[1]![2]).toEqual({ status: 'failed' });
  });

  it('returns one post with its summary, article frame links and Markdown', async () => {
    const post = (await (await get('/posts/7')).json()) as Record<string, any>;
    expect(post).toMatchObject({ id: 7, title: 'Shipping fast', summary: 'plain rendering' });
    expect(post.article.sections[0].figure.frameUrl).toBe(`${ORIGIN}/frames/${FRAME}.webp`);
    // Its frame is not stored.
    expect(post.article.sections[1].figure.frameUrl).toBeNull();
    expect(post.markdown).toBe(postMarkdown(video, channels[0]!, ORIGIN));

    const unanalysed = (await (await get('/posts/5')).json()) as Record<string, unknown>;
    expect(unanalysed).toMatchObject({
      status: 'new',
      brief: '',
      summary: null,
      article: null,
      markdown: null,
      links: { html: null, markdown: null, transcript: null },
    });
  });

  it('returns the transcript with how it was made, where one is stored', async () => {
    const body = (await (await get('/posts/8/transcript')).json()) as Record<string, any>;
    expect(body).toMatchObject({
      id: 8,
      title: 'Shipping fast',
      durationMs: 65_000,
      language: 'en',
      writer: 'codex',
      segments: SEGMENTS,
    });
    expect(body.markdown).toContain('&t=61s) Spoken words.');
    const detail = (await (await get('/posts/8')).json()) as Record<string, any>;
    expect(detail).toMatchObject({
      hasTranscript: true,
      transcript: { engine: 'local sherpa-onnx' },
      links: { transcript: `${ORIGIN}/posts/8/transcript.md` },
    });
    expect(detail.transcript).not.toHaveProperty('segments');
    const none = await get('/posts/7/transcript');
    expect(none.status).toBe(404);
    expect(await error(none)).toBe('not_found');
    expect(await (await get('/posts/7')).json()).toMatchObject({
      hasTranscript: false,
      transcript: null,
      links: { transcript: null },
    });
  });

  it('lists channels with their section names', async () => {
    expect(await (await get('/channels')).json()).toEqual({
      channels: [
        {
          id: 3,
          title: 'Videos',
          provider: 'youtube',
          handle: '@videos',
          url: 'https://y',
          section: 'AI',
        },
        {
          id: 4,
          title: 'Notes',
          provider: 'telegram',
          handle: 'notes',
          url: 'https://t',
          section: null,
        },
      ],
    });
  });
});
