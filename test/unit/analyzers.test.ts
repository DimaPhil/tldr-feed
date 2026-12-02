import { describe, expect, it, vi } from 'vitest';
import { MediaAnalyzer } from '../../src/analysis/media-analyzer.js';
import { PostAnalyzer, type PostAnalyzerDeps } from '../../src/analysis/post-analyzer.js';
import type { Channel, FetchedMedia, Post, PostMedia, Prompt } from '../../src/domain/models.js';
import { TransientError, isTransient } from '../../src/lib/errors.js';
import { HttpError } from '../../src/lib/http.js';
import type { MediaIngestClient, MediaJob } from '../../src/media-ingest/media-ingest-client.js';
import { SourceRegistry } from '../../src/sources/source-registry.js';
import type { SourceProvider } from '../../src/sources/source-provider.js';

const job = (status: MediaJob['status'], text?: string): MediaJob => ({
  id: 'job-1',
  status,
  result: text ? { text } : null,
  error: status === 'failed' ? { code: 'x', message: 'boom' } : null,
});

function fakeClient(...responses: MediaJob[]) {
  const [first, ...rest] = responses;
  return {
    submit: vi.fn(async () => first!),
    get: vi.fn(async () => rest.shift()!),
    retry: vi.fn(async () => job('queued')),
  };
}

const failedJob = (retryable: boolean): MediaJob => ({
  ...job('failed'),
  error: { code: 'source_unavailable', message: 'proxy down', retryable },
});

const request = {
  source: { kind: 'telegram', uri: 'tg://chat/1/2' },
  provider: 'codex',
  prompt: 'p',
  idempotencyKey: 'k',
};

describe('MediaAnalyzer', () => {
  const options = { pollMs: 1, timeoutMs: 1000 };

  it('polls until completion', async () => {
    const client = fakeClient(job('queued'), job('running'), job('completed', 'done'));
    const analyzer = new MediaAnalyzer(
      client as unknown as MediaIngestClient,
      options,
      async () => {},
    );
    await expect(analyzer.analyze(request)).resolves.toBe('done');
    expect(client.get).toHaveBeenCalledTimes(2);
  });

  it('retries a failed job replayed by the idempotency key', async () => {
    const client = fakeClient(job('failed'), job('completed', 'ok'));
    const analyzer = new MediaAnalyzer(
      client as unknown as MediaIngestClient,
      options,
      async () => {},
    );
    await expect(analyzer.analyze(request)).resolves.toBe('ok');
    expect(client.retry).toHaveBeenCalledWith('job-1');
  });

  it('rides out a few transient status-check failures', async () => {
    const client = fakeClient(job('running'), job('completed', 'done'));
    client.get
      .mockRejectedValueOnce(new HttpError(502, '502 Bad Gateway'))
      .mockRejectedValueOnce(new TypeError('fetch failed'));
    const analyzer = new MediaAnalyzer(
      client as unknown as MediaIngestClient,
      options,
      async () => {},
    );
    await expect(analyzer.analyze(request)).resolves.toBe('done');
  });

  it('gives up at once on a status check that will not pass', async () => {
    const client = fakeClient(job('running'), job('completed', 'done'));
    client.get.mockRejectedValueOnce(new HttpError(401, '401 Unauthorized'));
    const analyzer = new MediaAnalyzer(
      client as unknown as MediaIngestClient,
      options,
      async () => {},
    );
    await expect(analyzer.analyze(request)).rejects.toThrow('401');
  });

  it('rejects a job that completed without text', async () => {
    const client = fakeClient(job('completed', '  '));
    client.submit.mockResolvedValueOnce({ ...job('completed'), result: { text: ' ' } });
    const analyzer = new MediaAnalyzer(
      client as unknown as MediaIngestClient,
      options,
      async () => {},
    );
    await expect(analyzer.analyze(request)).rejects.toThrow(/no text/);
  });

  it('marks a failed job retryable only when Media Ingest says so', async () => {
    for (const retryable of [true, false]) {
      const analyzer = new MediaAnalyzer(
        fakeClient(job('running'), failedJob(retryable)) as unknown as MediaIngestClient,
        options,
        async () => {},
      );
      const error = await analyzer.analyze(request).catch((failure: unknown) => failure);
      expect(isTransient(error)).toBe(retryable);
    }
  });

  it('follows the server’s retry verdict over the HTTP status', () => {
    expect(isTransient(new HttpError(503, 'source_not_configured', false))).toBe(false);
    expect(isTransient(new HttpError(409, 'busy', true))).toBe(true);
    expect(isTransient(new HttpError(503, 'unknown'))).toBe(true);
  });

  it('surfaces job failures', async () => {
    const client = fakeClient(job('running'), job('failed'));
    const analyzer = new MediaAnalyzer(
      client as unknown as MediaIngestClient,
      options,
      async () => {},
    );
    await expect(analyzer.analyze(request)).rejects.toThrow(/boom/);
  });
});

const prompt = (contentType: Prompt['contentType'], provider: string): Prompt => ({
  id: 1,
  channelId: null,
  contentType,
  prompt: `${contentType} prompt`,
  provider,
  model: contentType === 'text' ? 'm' : null,
});

describe('PostAnalyzer', () => {
  const channel = { id: 1, provider: 'fake', externalId: 'c', handle: 'c', url: 'u' } as Channel;
  const basePost: Post = {
    id: 5,
    channelId: 1,
    externalId: 'e',
    publishedAt: new Date(),
    text: '',
    url: 'u',
    links: [],
    status: 'running',
    summary: null,
    categories: [],
    error: null,
    analysisRun: 2,
    attempts: 1,
    forceFresh: false,
    analyzedAt: null,
    media: [
      {
        id: 9,
        position: 0,
        contentType: 'video',
        url: 'v',
        source: { kind: 'telegram', uri: 'tg://chat/1/2' },
        jobId: null,
        analysis: null,
        error: null,
      },
    ],
  };

  function setup(
    prompts: Prompt[],
    channelOverrides: Partial<Channel> = {},
    refreshMedia?: () => Promise<FetchedMedia[]>,
  ) {
    const source = {
      id: channelOverrides.provider ?? channel.provider,
      contentTypes: ['text', 'video'],
      ...(refreshMedia ? { refreshMedia } : {}),
    } as unknown as SourceProvider;
    const posts = { saveMediaResult: vi.fn(async () => {}), complete: vi.fn(async () => {}) };
    const media = { analyze: vi.fn(async () => 'Video findings\nCategories: AI') };
    const text = { analyze: vi.fn(async () => 'Post summary\nCategories: Finance') };
    const deps = {
      channels: { get: async () => ({ ...channel, ...channelOverrides }) },
      sections: { get: async (id: number) => ({ id, name: 'AI news' }) },
      prompts: { list: async (id: number | null) => (id === null ? prompts : []) },
      categories: {
        list: async () => [
          { id: 1, name: 'AI', description: '' },
          { id: 2, name: 'Finance', description: '' },
        ],
      },
      sources: new SourceRegistry([source]),
      posts,
      media,
      text,
    } as unknown as PostAnalyzerDeps;
    return { analyzer: new PostAnalyzer(deps), posts, media, text };
  }

  it('uses media analysis as the summary when the post has no text', async () => {
    const { analyzer, posts, media, text } = setup([
      prompt('video', 'codex'),
      prompt('text', 'openai'),
    ]);
    await analyzer.analyze(basePost);
    expect(media.analyze).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: 'codex',
        idempotencyKey: expect.stringMatching(/^tldr-feed:[\w-]{32}:2$/),
      }),
    );
    expect(text.analyze).not.toHaveBeenCalled();
    expect(posts.saveMediaResult).toHaveBeenCalledWith(9, { analysis: 'Video findings' });
    expect(posts.complete).toHaveBeenCalledWith(5, 'Video findings', ['AI']);
  });

  it('feeds media findings into the text prompt when the post has text', async () => {
    const { analyzer, posts, text } = setup([prompt('video', 'codex'), prompt('text', 'openai')]);
    await analyzer.analyze({ ...basePost, text: 'Hello' });
    expect(text.analyze).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'openai' }),
      expect.stringContaining('Categories:'),
      expect.stringMatching(/Post:\nHello[\s\S]*Video findings/),
    );
    expect(posts.complete).toHaveBeenCalledWith(5, 'Post summary', ['Finance']);
  });

  it.each([
    ['youtube', 'No time given'],
    ['youtube', 'Malformed [01:90]'],
    ['fake', 'Supported moment [01:20]'],
  ])('does not request timestamps for %s / %s', async (provider, findings) => {
    const { analyzer, media, text } = setup([prompt('video', 'codex'), prompt('text', 'openai')], {
      provider,
    });
    const externalId = 'a-b_Cd01234';
    const url = `https://www.youtube.com/watch?v=${externalId}`;
    media.analyze.mockResolvedValueOnce(findings);
    await analyzer.analyze({
      ...basePost,
      externalId,
      url,
      text: 'Title [00:45]',
      media: [{ ...basePost.media[0]!, url, source: { kind: 'youtube', uri: url } }],
    });
    expect(text.analyze).toHaveBeenCalledWith(
      expect.anything(),
      expect.not.stringContaining('timestamp'),
      expect.stringContaining(findings),
    );
  });

  it('gives every prompt the channel section as context', async () => {
    const { analyzer, media, text } = setup([prompt('video', 'codex'), prompt('text', 'openai')], {
      sectionId: 3,
    });
    await analyzer.analyze({ ...basePost, text: 'Hello' });
    expect(media.analyze).toHaveBeenCalledWith(
      expect.objectContaining({ prompt: 'video prompt\n\nChannel section: AI news' }),
    );
    expect(text.analyze).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.stringMatching(/^Channel section: AI news\n\nPost:\nHello/),
    );
  });

  it('fails instead of storing an empty summary', async () => {
    const { analyzer, text, posts } = setup([prompt('text', 'openai')]);
    text.analyze.mockResolvedValueOnce('Categories: none');
    await expect(analyzer.analyze({ ...basePost, text: 'Hi', media: [] })).rejects.toThrow(
      /no summary/,
    );
    expect(posts.complete).not.toHaveBeenCalled();
  });

  it('analyzes a media item stored twice under re-signed links once, with its fresh link', async () => {
    const signed = (sig: string): PostMedia => ({
      ...basePost.media[0]!,
      id: sig === 'a' ? 9 : 10,
      position: sig === 'a' ? 0 : 1,
      source: { kind: 'http', uri: `https://cdn.test/f.mp4?ex=${sig}` },
    });
    const fresh = { kind: 'http', uri: 'https://cdn.test/f.mp4?ex=new' };
    const { analyzer, media } = setup([prompt('video', 'codex')], {}, async () => [
      { contentType: 'video', url: 'v', source: fresh },
    ]);
    await analyzer.analyze({ ...basePost, media: [signed('a'), signed('b')] });
    expect(media.analyze).toHaveBeenCalledTimes(1);
    expect(media.analyze).toHaveBeenCalledWith(expect.objectContaining({ source: fresh }));
  });

  it('keys a media job by the link it submits, so a re-signed link never reuses a key', async () => {
    let signature = 'a';
    const { analyzer, media } = setup([prompt('video', 'codex')], {}, async () => [
      {
        contentType: 'video',
        url: 'v',
        source: { kind: 'http', uri: `https://cdn.test/f.mp4?ex=${signature}` },
      },
    ]);
    const stored: PostMedia = {
      ...basePost.media[0]!,
      source: { kind: 'http', uri: 'https://cdn.test/f.mp4?ex=old' },
    };
    const post = { ...basePost, media: [stored] };
    await analyzer.analyze(post);
    signature = 'b';
    await analyzer.analyze(post);
    const calls = media.analyze.mock.calls as unknown as [{ idempotencyKey: string }][];
    const keys = calls.map(([submitted]) => submitted.idempotencyKey);
    expect(keys[0]).not.toBe(keys[1]);
  });

  it('forces a fresh Media Ingest run only when redoing a finished analysis', async () => {
    const { analyzer, media } = setup([prompt('video', 'codex')]);
    await analyzer.analyze(basePost);
    await analyzer.analyze({ ...basePost, forceFresh: true });
    const calls = media.analyze.mock.calls as unknown as [{ force?: boolean }][];
    expect(calls.map(([submitted]) => submitted.force)).toEqual([undefined, true]);
  });

  it('fails a media item whose answer holds only the category line', async () => {
    const { analyzer, media, posts } = setup([prompt('video', 'codex')]);
    media.analyze.mockResolvedValueOnce('Categories: AI');
    await expect(analyzer.analyze(basePost)).rejects.toThrow(/only categories/);
    expect(posts.complete).not.toHaveBeenCalled();
  });

  it('treats a response body cut off mid-read as transient', () => {
    const cut = new TypeError('terminated', { cause: { code: 'UND_ERR_SOCKET' } });
    expect(isTransient(cut)).toBe(true);
    expect(isTransient(new TypeError('x is not a function'))).toBe(false);
  });

  it('marks media failures retryable only when every one of them is transient', async () => {
    const { analyzer, media } = setup([prompt('video', 'codex')]);
    media.analyze.mockRejectedValueOnce(new HttpError(503, '503'));
    const transient = await analyzer.analyze(basePost).catch((error: unknown) => error);
    expect(transient).toBeInstanceOf(TransientError);
    media.analyze.mockRejectedValueOnce(new Error('unsupported URL'));
    const permanent = await analyzer.analyze(basePost).catch((error: unknown) => error);
    expect(isTransient(permanent)).toBe(false);
  });

  it('fails when nothing can be analyzed', async () => {
    const { analyzer } = setup([]);
    await expect(analyzer.analyze(basePost)).rejects.toThrow(/No prompt configured/);
  });
});
