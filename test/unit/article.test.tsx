import { createHash } from 'node:crypto';
import { mkdtemp, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  type Article,
  type FrameId,
  formatTimestamp,
  isFrameId,
  parseArticleResult,
  parseFrameId,
  withFrames,
} from '../../src/article/article.js';
import { postMarkdown, postTitle } from '../../src/article/article-markdown.js';
import { articleText } from '../../src/article/article-text.js';
import {
  formatDuration,
  languageName,
  transcriptChapters,
  transcriptMarkdown,
  transcriptParagraphs,
} from '../../src/article/transcript.js';
import { FrameStore } from '../../src/article/frame-store.js';
import type { Channel, Post } from '../../src/domain/models.js';
import { youtubePosts } from '../../src/sources/youtube/youtube-mapper.js';
import type { WebDeps } from '../../src/web/deps.js';
import { fakeShowcases } from '../support/showcase-fake.js';
import { postsRoutes } from '../../src/web/routes/posts-routes.js';
import { PostCard } from '../../src/web/views/components/post-card.js';

const FRAME_BYTES = new Uint8Array([1, 2, 3]);
const FRAME = parseFrameId(createHash('sha256').update(FRAME_BYTES).digest('hex'));
const frame = { frameId: FRAME, atMs: 61_000, width: 640, height: 360 };
const article: Article = {
  title: 'Shipping <fast>',
  dek: 'How `tsc --noEmit` <b>saved</b> a release.',
  takeaways: [
    { label: 'Types first', text: 'Run `tsc` before tests', atMs: 5000 },
    { label: 'Small diffs', text: 'Review is faster', atMs: 3_723_000 },
  ],
  sections: [
    { heading: 'Why', atMs: 0, paragraphs: ['Because.', 'Use `pnpm check` often.'] },
    {
      heading: 'How',
      atMs: 61_000,
      paragraphs: ['Like this.'],
      figure: { frameId: FRAME, atMs: 61_500, caption: 'The <pipeline>', alt: 'A "diagram"' },
    },
  ],
  audience: 'Worth watching if you ship TypeScript.',
  categories: ['AI'],
  language: 'en',
};
const result = {
  kind: 'article',
  article,
  frames: [{ id: FRAME, atMs: 61_000, width: 640, height: 360, contentType: 'image/webp' }],
  text: 'ignored',
  segments: [{ startMs: 0, endMs: 1, text: 'transcript' }],
  detectedLanguage: 'en',
  provider: 'codex',
  model: 'm',
  provenance: { transcription: { provider: 'local', engine: 'sherpa-onnx', model: 'parakeet' } },
};

describe('article result validation', () => {
  it('keeps the article, frame facts, transcript and provenance, dropping unknown fields', () => {
    const parsed = parseArticleResult({ ...result, article: { ...article, extra: 1 } });
    expect(parsed).toEqual({
      kind: 'article',
      article,
      frames: [{ id: FRAME, atMs: 61_000, width: 640, height: 360 }],
      segments: result.segments,
      detectedLanguage: 'en',
      provider: 'codex',
      model: 'm',
      provenance: result.provenance,
    });
  });

  it.each(['manual', 'automatic'])('keeps %s caption metadata independently', (trackKind) => {
    const transcription = {
      provider: 'youtube',
      trackKind,
      language: 'ru',
      engine: 1,
      model: false,
    };
    const parsed = parseArticleResult({ ...result, provenance: { transcription } });
    expect(parsed.provenance.transcription).toEqual({
      provider: 'youtube',
      trackKind,
      language: 'ru',
    });
    expect(parsed.segments).toEqual(result.segments);
  });

  it('accepts a result whose transcript or provenance is missing or malformed', () => {
    const { segments: _s, provenance: _p, detectedLanguage: _l, ...bare } = result;
    for (const odd of [bare, { ...result, segments: [{ text: 'no times' }], provenance: 7 }])
      expect(parseArticleResult(odd)).toMatchObject({
        article,
        segments: [],
        provenance: {},
      });
  });

  it.each([
    ['another kind', { ...result, kind: 'understanding' }, /kind/],
    ['no sections', { ...result, article: { ...article, sections: [] } }, /article\.sections/],
    ['no title', { ...result, article: { ...article, title: ' ' } }, /article\.title/],
    [
      'a negative position',
      { ...result, article: { ...article, takeaways: [{ label: 'a', text: 'b', atMs: -1 }] } },
      /article\.takeaways\.0\.atMs/,
    ],
    [
      'a frame id that is not a hash',
      { ...result, frames: [{ ...result.frames[0], id: '../../etc/passwd' }] },
      /frames\.0\.id/,
    ],
    ['nothing', null, /malformed article/],
  ])('rejects %s', (_name, value, message) => {
    expect(() => parseArticleResult(value)).toThrow(message);
  });

  it('accepts only SHA-256 hex frame ids', () => {
    expect(isFrameId(FRAME)).toBe(true);
    for (const id of [
      '',
      'abc',
      FRAME.toUpperCase(),
      `${FRAME}0`,
      `${FRAME.slice(2)}..`,
      `${FRAME}\n`,
    ])
      expect(isFrameId(id)).toBe(false);
  });
});

describe('article rendering', () => {
  it('formats positions as m:ss, with hours when needed', () => {
    expect([0, 5999, 61_000, 3_723_000].map(formatTimestamp)).toEqual([
      '0:00',
      '0:05',
      '1:01',
      '1:02:03',
    ]);
  });

  it('renders plain text with timestamps for search and text-only consumers', () => {
    expect(articleText(article)).toBe(
      [
        'How `tsc --noEmit` <b>saved</b> a release.',
        '- Types first: Run `tsc` before tests [0:05]\n- Small diffs: Review is faster [1:02:03]',
        'Why [0:00]',
        'Because.',
        'Use `pnpm check` often.',
        'How [1:01]',
        'Like this.',
        'Worth watching if you ship TypeScript.',
      ].join('\n\n'),
    );
  });

  it('drops figures without a kept frame and lists kept frames once', () => {
    expect(withFrames(article, new Map()).article.sections[1]).toEqual({
      heading: 'How',
      atMs: 61_000,
      paragraphs: ['Like this.'],
    });
    const twice = { ...article, sections: [article.sections[1]!, article.sections[1]!] };
    const kept = withFrames(twice, new Map([[FRAME, frame]]));
    expect(kept.frames).toEqual([frame]);
    expect(kept.article).toEqual(twice);
  });
});

describe('FrameStore', () => {
  it('writes frames atomically under their hash and reads only well-formed ids', async () => {
    const dir = path.join(await mkdtemp(path.join(tmpdir(), 'tldr-frames-')), 'nested');
    const store = new FrameStore(dir);
    expect(await store.has(FRAME)).toBe(false);
    expect(await store.read(FRAME)).toBeNull();
    await store.write(FRAME, FRAME_BYTES);
    await store.write(FRAME, FRAME_BYTES);
    expect(await readdir(dir)).toEqual([`${FRAME}.webp`]);
    expect(await store.has(FRAME)).toBe(true);
    expect([...(await store.read(FRAME))!]).toEqual([1, 2, 3]);
    expect(await store.read(`../nested/${FRAME}`)).toBeNull();
    await expect(store.write('../evil' as FrameId, new Uint8Array(1))).rejects.toThrow(
      /Invalid frame id/,
    );
    await expect(store.write(FRAME, new Uint8Array([9, 9, 9]))).rejects.toThrow(
      /does not match its SHA-256 id/,
    );
  });

  it('names an added image by its content and keeps one copy', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'tldr-pictures-'));
    const store = new FrameStore(dir, 'jpg');
    expect(await store.add(FRAME_BYTES)).toBe(FRAME);
    expect(await store.add(FRAME_BYTES)).toBe(FRAME);
    expect(await readdir(dir)).toEqual([`${FRAME}.jpg`]);
  });
});

const [source] = youtubePosts([
  {
    snippet: { title: 'Demo', description: '', publishedAt: '2026-01-01' },
    contentDetails: { videoId: 'a-b_Cd01234' },
  },
]);
const post: Post = {
  ...source!,
  id: 7,
  channelId: 3,
  channelProvider: 'youtube',
  title: null,
  status: 'done',
  summary: articleText(article),
  categories: ['AI'],
  error: null,
  analysisRun: 1,
  claimToken: 1,
  attempts: 1,
  retryAt: null,
  forceFresh: false,
  analyzedAt: null,
  article,
  frames: [frame],
  transcript: null,
  media: [{ ...source!.media[0]!, id: 1, position: 0, jobId: 'j', analysis: 'text', error: null }],
};

const ORIGIN = 'https://feed.test:8448';
const ORIGIN_LOCAL = 'http://localhost';
const at = (label: string, seconds: number) => `[${label}](${post.url}&t=${seconds}s)`;

describe('article Markdown', () => {
  it('renders the article with linked timestamps and absolute frame and page links', () => {
    expect(postMarkdown(post, { title: 'Fixture\n[channel]' }, ORIGIN)).toBe(
      `${[
        '# Shipping <fast>',
        `Fixture [channel] · 2026-01-01 · [Watch the video](${post.url}) · [Article page](${ORIGIN}/posts/7/article)`,
        'Categories: AI',
        "_Machine-written retelling of the source, not a transcript or the author's words._",
        'How `tsc --noEmit` <b>saved</b> a release.',
        '## Takeaways',
        `- **Types first:** Run \`tsc\` before tests ${at('0:05', 5)}\n- **Small diffs:** Review is faster ${at('1:02:03', 3723)}`,
        `## Why ${at('0:00', 0)}`,
        'Because.',
        'Use `pnpm check` often.',
        `## How ${at('1:01', 61)}`,
        'Like this.',
        `![A "diagram"](${ORIGIN}/frames/${FRAME}.webp)`,
        `The <pipeline> ${at('1:01', 61)}`,
        'Worth watching if you ship TypeScript.',
      ].join('\n\n')}\n`,
    );
  });

  it('leaves out figures without a stored frame and escapes brackets in alt text', () => {
    const figure = { ...article.sections[1]!.figure!, alt: 'A [chart]\nhere' };
    const sections = [{ ...article.sections[1]!, figure }];
    const changed = { ...post, article: { ...article, sections, takeaways: [] } };
    const text = postMarkdown(changed, { title: 'C' }, ORIGIN)!;
    expect(text).toContain(`![A \\[chart\\] here](${ORIGIN}/frames/${FRAME}.webp)`);
    expect(text).not.toContain('## Takeaways');
    expect(postMarkdown({ ...changed, frames: [] }, { title: 'C' }, ORIGIN)).not.toContain('![');
  });

  it('gives a post without an article its summary and text, and nothing without analysis', () => {
    const plain = { ...post, article: null, summary: 'Intro [02:03] and [1:00:00].' };
    expect(postMarkdown(plain, { title: 'C' }, ORIGIN)).toBe(
      `${[
        '# Demo',
        `C · 2026-01-01 · [Watch the video](${post.url})`,
        'Categories: AI',
        "_Machine-written retelling of the source, not a transcript or the author's words._",
        '## Summary',
        `Intro ${at('02:03', 123)} and ${at('1:00:00', 3600)}.`,
        '## Original text',
        post.text,
      ].join('\n\n')}\n`,
    );
    // Not a recognisable YouTube video: positions stay text, the link names the original post.
    const telegram = { ...plain, url: 'https://t.me/c/1', text: '  \nFirst line\nmore' };
    const text = postMarkdown(telegram, { title: 'C' }, ORIGIN)!;
    expect(text).toContain('# First line\n');
    expect(text).toContain('[Original post](https://t.me/c/1)');
    expect(text).toContain('Intro [02:03] and [1:00:00].');
    expect(postMarkdown({ ...post, article: null, summary: null }, { title: 'C' }, ORIGIN)).toBe(
      null,
    );
    expect(postTitle({ id: 5, title: null, text: '', article: null })).toBe('Post 5');
    expect(postTitle({ id: 5, title: null, text: 'x'.repeat(200), article: null })).toHaveLength(
      120,
    );
    // A saved link's name wins over the article's title.
    expect(postTitle({ ...post, title: 'Day 1' })).toBe('Day 1');
  });
});

describe('article views', () => {
  const info = {
    durationMs: 3_480_000,
    language: 'en',
    writer: 'claude-code',
    writerModel: 'sonnet',
    engine: 'local sherpa-onnx',
  };
  const segments = [
    { startMs: 0, endMs: 4000, text: 'Hello <there>.' },
    { startMs: 4000, endMs: 9000, text: 'Before the first section.' },
    { startMs: 61_000, endMs: 70_000, text: 'Now  the how.' },
    { startMs: 90_000, endMs: 99_000, text: 'After a pause.' },
  ];
  const spoken: Post = { ...post, id: 11, transcript: info };
  const telegram: Post = {
    ...post,
    id: 15,
    channelProvider: 'telegram',
    topic: { id: 42, title: 'Notes' },
    url: 'https://t.me/example/15',
    media: [],
    frames: [],
    summary: null,
    article: {
      ...article,
      takeaways: [{ label: '', text: 'Key point', atMs: 0 }],
      sections: article.sections.map(({ heading, paragraphs }) => ({
        heading,
        paragraphs,
        atMs: 0,
      })),
    },
  };
  const stored: Record<number, Post> = {
    15: telegram,
    16: { ...telegram, id: 16, media: post.media },
    11: spoken,
    7: post,
    8: { ...post, article: null },
    10: { ...post, article: null, summary: null },
    13: { ...post, id: 13, status: 'failed', error: 'Bad <media>', article: null, summary: null },
    14: {
      ...post,
      id: 14,
      status: 'running',
      media: [{ ...post.media[0]!, jobId: 'k', jobPending: true }],
    },
  };
  const queue = { enqueue: vi.fn(async () => true), stopAnalysis: vi.fn(async () => 1) };
  const app = postsRoutes({
    posts: {
      get: async (id: number) => stored[id] ?? null,
      preview: async (id: number) => stored[id] ?? null,
      transcript: async (p: Post) => (p.transcript ? { ...p.transcript, segments } : null),
      neighbors: async () => ({ newer: 12, older: null }),
    },
    channels: {
      get: async () => ({ id: 3, title: 'Fixture <channel>', sectionId: 4 }) as Channel,
    },
    sections: { list: async () => [{ id: 4, name: 'AI <section>', position: 0 }] },
    frames: { read: async (id: string) => (id === FRAME ? new Uint8Array([9]) : null) },
    avatarImages: { read: async (id: string) => (id === FRAME ? new Uint8Array([8]) : null) },
    pictures: { read: async (id: string) => (id === FRAME ? new Uint8Array([7]) : null) },
    queue,
    sources: { get: (id: string) => ({ id, contentTypes: ['video'] }) },
    promptService: {
      forAnalysis: async () => ({
        types: ['video'],
        prompts: new Map([['video', { prompt: 'Describe <it>' }]]),
      }),
    },
    showcases: fakeShowcases(),
    publicUrl: null,
  } as unknown as WebDeps);

  it('serves the Markdown twin by extension and by Accept, with links under the request origin', async () => {
    const twin = await app.request('http://internal:4002/posts/7/article.md', {
      headers: { 'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': 'feed.test:8448' },
    });
    expect(twin.status).toBe(200);
    expect(twin.headers.get('content-type')).toBe('text/markdown; charset=utf-8');
    expect(await twin.text()).toBe(postMarkdown(post, { title: 'Fixture <channel>' }, ORIGIN));

    const negotiated = await app.request('http://internal:4002/posts/7/article', {
      headers: { Accept: 'text/markdown, text/html;q=0.5', Host: 'bad host"' },
    });
    expect(negotiated.headers.get('content-type')).toBe('text/markdown; charset=utf-8');
    expect(await negotiated.text()).toContain(`](http://internal:4002/frames/${FRAME}.webp)`);

    const refused = await app.request('/posts/7/article', {
      headers: { Accept: 'text/html, text/markdown;q=0' },
    });
    expect(refused.headers.get('content-type')).toContain('text/html');

    const html = await (await app.request('/posts/7/article')).text();
    expect(html).toContain('<link rel="alternate" type="text/markdown" href="/posts/7/article.md"');
    // Any analysed post has a twin; the HTML page exists for articles only.
    expect(await (await app.request('/posts/8/article.md')).text()).toContain('## Summary');
    expect((await app.request('/posts/10/article.md')).status).toBe(404);
    expect((await app.request('/posts/9/article.md')).status).toBe(404);
  });

  it('keeps independent video clocks, including a gap for a silent video', () => {
    const chapters = transcriptChapters(
      [1, 3].map((videoNumber) => ({ videoNumber, startMs: 0, endMs: 1000, text: 'hello' })),
      article,
    );
    expect(chapters).toEqual(
      [1, 3].map((n) => ({
        heading: `Video ${n}`,
        atMs: 0,
        paragraphs: [{ atMs: 0, text: 'hello' }],
      })),
    );
  });

  it('groups the transcript under the article sections and into paragraphs', () => {
    expect(transcriptChapters(segments, article)).toEqual([
      {
        heading: 'Why',
        atMs: 0,
        paragraphs: [{ atMs: 0, text: 'Hello <there>. Before the first section.' }],
      },
      {
        heading: 'How',
        atMs: 61_000,
        paragraphs: [
          { atMs: 61_000, text: 'Now the how.' },
          { atMs: 90_000, text: 'After a pause.' },
        ],
      },
    ]);
    // A recap pointing back keeps the article's order and owns no stretch of the speech.
    const recap = { heading: 'Recap', atMs: 0, paragraphs: [] };
    expect(
      transcriptChapters(segments, { sections: [...article.sections, recap] }).map(
        (chapter) => chapter.heading,
      ),
    ).toEqual(['Why', 'How']);
    expect(
      transcriptChapters(segments, { sections: article.sections.toReversed() }).map(
        (chapter) => chapter.heading,
      ),
    ).toEqual([null, 'How']);
    // Speech before the first section stands without a heading; long talk is split at sentences.
    const [intro] = transcriptChapters(segments, { sections: [article.sections[1]!] });
    expect(intro).toMatchObject({ heading: null, atMs: 0 });
    const long = Array.from({ length: 40 }, (_, i) => ({
      startMs: i * 1000,
      endMs: i * 1000 + 900,
      text: 'A sentence of some thirty chars.',
    }));
    const paragraphs = transcriptParagraphs(long);
    expect(paragraphs.length).toBeGreaterThan(1);
    expect(paragraphs.every((p) => p.text.length < 600)).toBe(true);
    expect(formatDuration(3_480_000)).toBe('58 min');
    expect(formatDuration(3_900_000)).toBe('1 h 05 min');
    expect(languageName('en')).toBe('English');
    expect(languageName('not a tag')).toBe('not a tag');
  });

  it('serves the transcript as a page and as Markdown, only where one is stored', async () => {
    const html = await (await app.request('/posts/11/transcript')).text();
    expect(html).toContain('<h1>Shipping &lt;fast&gt;</h1>');
    expect(html).toContain('aria-current="page">Transcript</a>');
    expect(html).toContain('Hello &lt;there&gt;. Before the first section.');
    expect(html).toContain(`href="${post.url}&amp;t=61s"`);
    expect(html).toContain('58 min video');
    expect(html).toContain(
      'Spoken language: English · Article by Claude Code (sonnet) · Transcript by local sherpa-onnx',
    );
    const md = await app.request('/posts/11/transcript.md');
    expect(md.headers.get('content-type')).toBe('text/markdown; charset=utf-8');
    const text = await md.text();
    expect(text).toBe(
      transcriptMarkdown(
        spoken,
        { title: 'Fixture <channel>' },
        { ...info, segments },
        ORIGIN_LOCAL,
      ),
    );
    expect(text).toContain('# Transcript: Shipping <fast>');
    expect(text).toContain(`## How ${at('1:01', 61)}`);
    expect(text).toContain(`${at('1:30', 90)} After a pause.`);
    expect(text).toContain('(http://localhost/posts/11/article.md)');
    expect((await app.request('/posts/7/transcript')).status).toBe(404);
    expect((await app.request('/posts/7/transcript.md')).status).toBe(404);

    // The article page and the card lead to it, and the Markdown twin links it.
    const page = await (await app.request('/posts/11/article')).text();
    expect(page).toContain('<a href="/posts/11/transcript">Transcript</a>');
    expect(page).toContain(' min read');
    expect(PostCard({ post: spoken }).toString()).toContain('href="/posts/11/transcript"');
    expect(PostCard({ post }).toString()).not.toContain('/transcript');
    expect(postMarkdown(spoken, { title: 'C' }, ORIGIN)).toContain(
      `[Transcript](${ORIGIN}/posts/11/transcript.md)`,
    );
  });

  it('opens Telegram text articles without timestamps and links back to their topic', async () => {
    const card = PostCard({ post: telegram }).toString();
    expect(card).toContain('href="/posts/15/article"');
    expect(card).toContain('Key point');
    const body = await (await app.request('/posts/15/article/body')).text();
    const page = await (await app.request('/posts/15/article')).text();
    expect(page).toContain('href="/channels/3?topic=42">Notes</a>');
    expect(page).toContain('href="#section-2"');
    expect(page).toContain('id="section-2"');
    for (const html of [body, page]) expect(html).toContain('Use <code>pnpm check</code> often.');
    for (const html of [card, body, page]) expect(html).not.toMatch(/\[0:00\]|toc-time/);
    const video = await (await app.request('/posts/16/article')).text();
    expect(video).toContain('Key point [0:00]');
    expect(video).toContain('Why [0:00]');
  });

  it('shows the dek, takeaways, first frame and audience on the card', () => {
    const html = PostCard({ post }).toString();
    expect(html).toContain('<p class="dek">How <code>tsc --noEmit</code> &lt;b&gt;saved&lt;/b&gt;');
    expect(html).toContain('<strong>Types first</strong> Run <code>tsc</code> before tests');
    expect(html).toContain(`href="${post.url}&amp;t=5s"`);
    expect(html).toContain('aria-label="Play video at 1:02:03"');
    expect(html).toContain(
      `<img src="/frames/${FRAME}.webp" alt="A &quot;diagram&quot;" width="640" height="360" loading="lazy"`,
    );
    expect(html).toContain('Worth watching if you ship TypeScript.');
    expect(html).toContain('href="/posts/7/article"');
    expect(html).not.toContain('class="summary"');
    expect(html).not.toContain('Media analysis');
    // A figure whose frame was not stored is not shown.
    expect(PostCard({ post: { ...post, frames: [] } }).toString()).not.toContain(
      '<img src="/frames',
    );
  });

  it('expands the article in place from the card, fetching its sections on first open', async () => {
    const html = PostCard({ post }).toString();
    expect(html).toMatch(
      /<button type="button" class="read-article" aria-expanded="false" aria-controls="article-body-7" data-article-toggle="true" hx-get="\/posts\/7\/article\/body" hx-target="#article-body-7" hx-trigger="click once">/,
    );
    expect(html).toContain('<div id="article-body-7" class="article article-inline" hidden="">');
    const response = await app.request('/posts/7/article/body');
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).not.toMatch(/^<!doctype/);
    expect(body).toMatch(/^<section><h2>Why /);
    expect(body).not.toContain('id="section-');
    expect(body).toContain('<p>Use <code>pnpm check</code> often.</p>');
    expect(body).toMatch(/<figure><img src="\/frames\/[0-9a-f]{64}\.webp"/);
    expect((await app.request('/posts/8/article/body')).status).toBe(404);
  });

  it('renders the article page escaped, with clickable table of contents, sections, figure and video link', async () => {
    const response = await app.request('/posts/7/article');
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain('<h1>Shipping &lt;fast&gt;</h1>');
    expect(html).toContain('<a href="/channels/3">Fixture &lt;channel&gt;</a>');
    expect(html).toContain('<nav class="article-toc" aria-label="Contents">');
    expect(html).toContain(
      '<a href="#section-1"><span class="toc-title">Why</span><span class="toc-time">0:00</span></a>',
    );
    expect(html).toContain(
      '<a href="#section-2"><span class="toc-title">How</span><span class="toc-time">1:01</span></a>',
    );
    expect(html).toContain('<section id="section-1">');
    expect(html).toContain('<section id="section-2">');
    expect(html).toMatch(/<h2>How <a class="timestamp" href="[^"]+&amp;t=61s"/);
    expect(html).toContain('<p>Use <code>pnpm check</code> often.</p>');
    expect(html).toMatch(/<figure><img src="\/frames\/[0-9a-f]{64}\.webp"[^>]+width="640"/);
    expect(html).toContain('<figcaption>The &lt;pipeline&gt; ');
    expect(html).toContain(`href="${post.url}"`);
    expect((await app.request('/posts/8/article')).status).toBe(404);
    expect((await app.request('/posts/9/article')).status).toBe(404);
  });

  it('gives every post a page: where it is from, its views, state, media jobs and neighbors', async () => {
    const response = await app.request('/posts/7');
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toMatch(/^<!doctype html>/);
    expect(html).toContain(
      '<a href="/?section=4" data-tip="Posts of this section">AI &lt;section&gt;</a>',
    );
    expect(html).toContain('<a href="/channels/3">Fixture &lt;channel&gt;</a>');
    expect(html).toContain('<a class="tag" href="/?category=AI">AI</a>');
    expect(html).toContain('<a href="/posts/7" aria-current="page">Post</a>');
    expect(html).toContain('<a href="/posts/7/article">Article</a>');
    // The job stays reachable after the analysis succeeded.
    expect(html).toContain('href="/media-jobs/j"');
    expect(html).toContain('<a href="/posts/12">← Newer</a>');
    expect(html).not.toContain('Older →');
    expect(html).not.toContain('hx-get="/posts/7/view"');

    const failed = await (await app.request('/posts/13')).text();
    expect(failed).toContain('<p class="post-error">Bad &lt;media&gt;</p>');
    expect(failed).not.toContain('aria-label="Views"');

    // Under way: the view refreshes itself and links the running job.
    const running = await (await app.request('/posts/14/view')).text();
    expect(running).toMatch(/^<article id="post-view"/);
    expect(running).toContain('hx-get="/posts/14/view"');
    expect(running).toContain('href="/media-jobs/k"');
    expect((await app.request('/posts/99')).status).toBe(404);
  });

  it('answers an action with the view it came from: the post page or a card', async () => {
    const card = await (await app.request('/posts/7/card')).text();
    expect(card).toMatch(/^<article class="post" id="post-7"/);
    expect(card).toContain('<a class="post-permalink" href="/posts/7"');

    const analyze = (headers: Record<string, string>) =>
      app.request('/posts/7/analyze', {
        method: 'POST',
        headers: { 'HX-Request': 'true', ...headers },
      });
    expect(await (await analyze({ 'HX-Target': 'post-view' })).text()).toMatch(
      /^<article id="post-view"/,
    );
    expect(await (await analyze({ 'HX-Target': 'post-7' })).text()).toMatch(
      /^<article class="post" id="post-7"/,
    );
    expect(queue.enqueue).toHaveBeenCalledTimes(2);
  });

  it('asks for the prompts first and starts with the edited ones', async () => {
    const dialog = await (await app.request('/posts/7/analyze?channel=1')).text();
    expect(dialog).toMatch(/^<dialog class="dialog wide" data-modal/);
    expect(dialog).toContain('hx-post="/posts/7/analyze?channel=1"');
    expect(dialog).toContain('hx-target="#post-7"');
    expect(dialog).toContain('>Describe &lt;it&gt;</textarea>');
    const onPage = await (await app.request('/posts/7/analyze?view=page')).text();
    expect(onPage).toContain('hx-target="#post-view"');

    const start = (prompt: string) =>
      app.request('/posts/7/analyze', {
        method: 'POST',
        headers: { 'HX-Request': 'true' },
        body: new URLSearchParams({ 'prompt.video': prompt, 'shown.video': 'Describe <it>' }),
      });
    await start('Describe <it>');
    expect(queue.enqueue).toHaveBeenLastCalledWith(7, null);
    expect((await start('Mine')).headers.get('HX-Trigger')).toBeNull();
    expect(queue.enqueue).toHaveBeenLastCalledWith(7, { video: 'Mine' });
    queue.enqueue.mockResolvedValueOnce(false);
    expect((await start('Mine')).headers.get('HX-Trigger')).toContain('toastError');
  });

  it('serves stored frames immutably and nothing for other names', async () => {
    const picture = await app.request(`/avatars/${FRAME}.jpg`);
    expect(picture.headers.get('content-type')).toBe('image/jpeg');
    expect([...new Uint8Array(await picture.arrayBuffer())]).toEqual([8]);
    const posted = await app.request(`/pictures/${FRAME}.jpg`);
    expect([...new Uint8Array(await posted.arrayBuffer())]).toEqual([7]);
    expect((await app.request(`/avatars/${FRAME}.webp`)).status).toBe(404);

    const response = await app.request(`/frames/${FRAME}.webp`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('image/webp');
    expect(response.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect([...new Uint8Array(await response.arrayBuffer())]).toEqual([9]);
    for (const name of [
      `${'cd'.repeat(32)}.webp`,
      `${FRAME}.png`,
      FRAME,
      `${FRAME.toUpperCase()}.webp`,
      `..%2F${FRAME}.webp`,
      'x.webp',
    ])
      expect((await app.request(`/frames/${name}`)).status).toBe(404);
  });
});
