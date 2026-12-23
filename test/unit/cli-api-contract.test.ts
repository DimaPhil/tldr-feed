import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { run } from '../../cli/src/cli.js';
import { type Article, parseFrameId } from '../../src/article/article.js';
import type { PostTranscript } from '../../src/article/transcript.js';
import type { Channel, Post, Section } from '../../src/domain/models.js';
import { youtubePosts } from '../../src/sources/youtube/youtube-mapper.js';
import { createApp } from '../../src/web/app.js';
import type { WebDeps } from '../../src/web/deps.js';

const FRAME = parseFrameId('ab'.repeat(32));
const [yt] = youtubePosts([
  {
    snippet: { title: 'Widget Talk', description: '', publishedAt: '2026-04-01T10:00:00Z' },
    contentDetails: { videoId: 'a-b_Cd01234' },
  },
]);

const article: Article = {
  title: 'Widget Deep Dive',
  dek: 'Everything about widgets.',
  takeaways: [{ label: 'Core', text: 'Batch writes.', atMs: 10_000 }],
  sections: [
    {
      heading: 'Intro',
      atMs: 0,
      paragraphs: ['Hello widgets.'],
      figure: { frameId: FRAME, atMs: 5000, caption: 'Diagram', alt: 'Widget diagram' },
    },
  ],
  audience: 'Builders.',
  categories: ['Tech'],
  language: 'en',
};

const transcript: PostTranscript = {
  durationMs: 60_000,
  language: 'en',
  writer: 'codex',
  writerModel: 'gpt',
  engine: 'local parakeet',
  segments: [{ startMs: 0, endMs: 5000, text: 'Hello everyone.' }],
};

const channel: Channel = {
  id: 1,
  provider: 'youtube',
  externalId: 'UC123',
  handle: '@widgets',
  title: 'Widget TV',
  url: 'https://www.youtube.com/@widgets',
  sectionId: 10,
  autoFollow: true,
  autoFollowSince: new Date('2026-01-01T00:00:00Z'),
  historyCursor: null,
  historyExhausted: true,
  historyReach: null,
  lastCheckedAt: null,
  lastError: null,
  latestMarker: null,
  syncedAt: null,
  avatarUrl: null,
  reposts: false,
  mediaProvider: null,
  transcription: null,
  writerFallback: null,
  transcriptionFallback: null,
  createdAt: new Date('2026-01-01T00:00:00Z'),
};

const post1: Post = {
  ...yt!,
  id: 101,
  channelId: 1,
  channelProvider: 'youtube',
  title: null,
  status: 'done',
  summary: 'Everything about widgets.',
  categories: ['Tech'],
  error: null,
  analysisRun: 1,
  claimToken: 1,
  attempts: 1,
  retryAt: null,
  forceFresh: false,
  analyzedAt: new Date('2026-04-01T11:00:00Z'),
  article,
  frames: [{ frameId: FRAME, atMs: 5000, width: 640, height: 360 }],
  transcript: {
    durationMs: transcript.durationMs,
    language: transcript.language,
    writer: transcript.writer,
    writerModel: transcript.writerModel,
    engine: transcript.engine,
  },
  media: [{ ...yt!.media[0]!, id: 1, position: 0, jobId: 'j1', analysis: 'ok', error: null }],
};

const post2: Post = {
  ...post1,
  id: 100,
  publishedAt: new Date('2026-03-31T10:00:00Z'),
  text: 'Second post without transcript',
  summary: 'Second summary',
  article: null,
  frames: [],
  transcript: null,
  media: [],
};

const sections: Section[] = [{ id: 10, name: 'AI' }];

function makeApp(token: string | null = 'secret-token') {
  const allPosts = [post1, post2];
  const deps = {
    publicUrl: 'https://feed.test',
    settings: { get: async (key: string) => (key === 'api_token' ? token : null) },
    posts: {
      list: async (
        limit: number,
        before: { id: number } | null,
        filter: { query?: string } = {},
      ) => {
        let rows = allPosts;
        if (filter.query) rows = rows.filter((p) => p.summary?.includes(filter.query!));
        if (before) rows = rows.filter((p) => p.id < before.id);
        return rows.slice(0, limit);
      },
      get: async (id: number) => allPosts.find((p) => p.id === id) ?? null,
      transcript: async (post: Post) => (post.id === post1.id ? transcript : null),
    },
    channels: {
      list: async () => [channel],
      get: async (id: number) => (id === channel.id ? channel : null),
    },
    sections: { list: async () => sections },
  } as unknown as WebDeps;
  return createApp(deps);
}

async function execCli(
  app: ReturnType<typeof createApp>,
  argv: string[],
  opts: { token?: string; home?: string; stdin?: string } = {},
) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const home = opts.home ?? (await mkdtemp(path.join(tmpdir(), 'tldr-cli-contract-')));
  const code = await run(argv, {
    env: {
      HOME: home,
      ...(opts.token !== undefined
        ? { TLDR_API_URL: 'https://feed.test', TLDR_API_TOKEN: opts.token }
        : {}),
    },
    out: (line: string) => stdout.push(line),
    err: (line: string) => stderr.push(line),
    readStdin: async () => opts.stdin ?? '',
    fetch: async (input: string | URL, init?: RequestInit) => app.request(String(input), init),
  });
  return { code, stdout: stdout.join('\n'), stderr: stderr.join('\n') };
}

describe('live CLI ↔ Hono API contract', () => {
  it('runs setup, channels, feed, cursor pagination, search, get, and transcript end-to-end', async () => {
    const app = makeApp('secret-token');
    const home = await mkdtemp(path.join(tmpdir(), 'tldr-cli-e2e-'));

    // setup verifies against live /api/v1/channels and saves config.
    const setup = await execCli(app, ['setup', '--url', 'https://feed.test', '--token-stdin'], {
      home,
      stdin: 'secret-token\n',
    });
    expect(setup.code).toBe(0);
    expect(setup.stdout).toContain('1 channels');

    // Subsequent commands read the saved config from HOME.
    const channels = await execCli(app, ['channels'], { home });
    expect(channels.code).toBe(0);
    expect(channels.stdout).toContain('Widget TV');
    expect(channels.stdout).toContain('AI');

    // Pagination: limit 1 returns post1 + cursor, next call returns post2.
    const page1 = await execCli(app, ['feed', '--limit', '1'], { home });
    expect(page1.code).toBe(0);
    expect(page1.stdout).toContain('101');
    expect(page1.stdout).toContain('Widget Deep Dive');
    const cursorMatch = /--cursor '([^']+)'/.exec(page1.stderr);
    expect(cursorMatch).not.toBeNull();

    const page2 = await execCli(app, ['feed', '--limit', '1', '--cursor', cursorMatch![1]!], {
      home,
    });
    expect(page2.code).toBe(0);
    expect(page2.stdout).toContain('100');
    expect(page2.stderr).toBe('');

    // Search filters via API.
    const search = await execCli(app, ['search', 'Second'], { home });
    expect(search.code).toBe(0);
    expect(search.stdout).toContain('100');
    expect(search.stdout).not.toContain('101');

    // get (Markdown & JSON)
    const getMd = await execCli(app, ['get', '101'], { home });
    expect(getMd.code).toBe(0);
    expect(getMd.stdout).toContain('# Widget Deep Dive');
    expect(getMd.stdout).toContain(`https://feed.test/frames/${FRAME}.webp`);

    const getJson = await execCli(app, ['get', '101', '--json'], { home });
    expect(getJson.code).toBe(0);
    expect(JSON.parse(getJson.stdout)).toMatchObject({
      id: 101,
      hasArticle: true,
      hasTranscript: true,
    });

    // transcript (Markdown & JSON) + missing transcript error
    const trMd = await execCli(app, ['transcript', '101'], { home });
    expect(trMd.code).toBe(0);
    expect(trMd.stdout).toContain('Hello everyone.');

    const trJson = await execCli(app, ['transcript', '101', '--json'], { home });
    expect(trJson.code).toBe(0);
    expect(JSON.parse(trJson.stdout)).toMatchObject({ id: 101, segments: transcript.segments });

    const missingTr = await execCli(app, ['transcript', '100'], { home });
    expect(missingTr.code).toBe(1);
    expect(missingTr.stderr).toContain('no transcript');
  });

  it('surfaces API auth and disabled errors cleanly without leaking tokens', async () => {
    const disabled = await execCli(makeApp(null), ['channels'], { token: 'secret-token' });
    expect(disabled.code).toBe(1);
    expect(disabled.stderr).toContain('API is off');
    expect(disabled.stderr).not.toContain('secret-token');

    const badAuth = await execCli(makeApp('real-token'), ['channels'], { token: 'wrong-token' });
    expect(badAuth.code).toBe(1);
    expect(badAuth.stderr).toContain('token was rejected');
    expect(badAuth.stderr).not.toContain('wrong-token');
    expect(badAuth.stderr).not.toContain('real-token');
  });
});
