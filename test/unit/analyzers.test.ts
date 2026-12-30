import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type ArticleResult, parseArticleResult, parseFrameId } from '../../src/article/article.js';
import {
  type MediaAnalysisRequest,
  MediaAnalyzer,
  SubscriptionQuotaError,
} from '../../src/analysis/media-analyzer.js';
import {
  PostAnalyzer,
  type PostAnalyzerDeps,
  findingsInstruction,
  mediaJobKey,
  mediaJobKind,
  mediaSpeech,
  transcriptOf,
} from '../../src/analysis/post-analyzer.js';
import {
  type Channel,
  type MediaSource,
  type Post,
  type PostMedia,
  type Prompt,
  mediaKey,
} from '../../src/domain/models.js';
import { TransientError, isTransient } from '../../src/lib/errors.js';
import { HttpError } from '../../src/lib/http.js';
import { MediaIngestClient, type MediaJob } from '../../src/media-ingest/media-ingest-client.js';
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
    cancel: vi.fn(async (id: string) => ({ ...job('failed'), id })),
  };
}

const done = (result: unknown): MediaJob => ({ ...job('completed'), result: result as never });

const failedJob = (retryable: boolean): MediaJob => ({
  ...job('failed'),
  error: { code: 'source_unavailable', message: 'proxy down', retryable },
});

const request = {
  source: { kind: 'telegram' as const, uri: 'tg://chat/1/2' },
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

  it('does not restart a terminal failure replayed by the idempotency key', async () => {
    const client = fakeClient(failedJob(false));
    const analyzer = new MediaAnalyzer(client as unknown as MediaIngestClient, options);
    await expect(analyzer.analyze(request)).rejects.toThrow('proxy down');
    expect(client.retry).not.toHaveBeenCalled();
    expect(client.get).not.toHaveBeenCalled();
  });

  it.each(['transcribing', 'writing', 'resolving'])(
    'never retries exhausted quota at %s, even on replay',
    async (stage) => {
      const failure = {
        ...job('failed'),
        error: {
          code: 'subscription_quota_exhausted',
          message: 'Limit reached',
          retryable: true,
          details: { stage },
        },
      };
      for (const client of [fakeClient(failure), fakeClient(job('running'), failure)]) {
        const analyzer = new MediaAnalyzer(
          client as unknown as MediaIngestClient,
          options,
          async () => {},
        );
        const error = await analyzer.analyzeArticle(request).catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(SubscriptionQuotaError);
        expect(error).toMatchObject({
          stage: stage === 'transcribing' ? 'transcription' : 'writer',
        });
        expect(isTransient(error)).toBe(false);
        expect(client.retry).not.toHaveBeenCalled();
      }
    },
  );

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

  it('names where and how a job failed when Media Ingest gives only a generic message', async () => {
    const failed: MediaJob = {
      ...job('failed'),
      error: {
        code: 'processing_failed',
        message: 'Media processing failed; check server logs',
        retryable: true,
        details: {
          stage: 'framing',
          errorName: 'CommandError',
          attempt: 1,
          stderr: 'Error while parsing expression ',
        },
      },
    };
    const analyzer = new MediaAnalyzer(
      fakeClient(job('running'), failed) as unknown as MediaIngestClient,
      options,
      async () => {},
    );
    await expect(analyzer.analyze(request)).rejects.toThrow(
      /failed at framing \(processing_failed, CommandError\): Media processing failed; check server logs — Error while parsing expression$/,
    );
  });

  it('stops polling a job once the analysis is stopped, and cancels the job itself', async () => {
    const abort = new AbortController();
    const client = fakeClient(job('running'), job('running'), job('running'));
    // The wait never ends by itself: only the abort ends it.
    const analyzer = new MediaAnalyzer(client as unknown as MediaIngestClient, options, () => {
      abort.abort(new Error('stopped'));
      return new Promise<void>(() => {});
    });
    await expect(analyzer.analyze({ ...request, signal: abort.signal })).rejects.toThrow('stopped');
    expect(client.get).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(client.cancel).toHaveBeenCalledWith(job('running').id));
  });

  it('cancels a job submitted after the stop, and never retries a replayed failed one', async () => {
    const abort = new AbortController();
    abort.abort(new Error('stopped'));
    const running = fakeClient(job('queued'));
    const analyzer = new MediaAnalyzer(
      running as unknown as MediaIngestClient,
      options,
      async () => {},
    );
    await expect(analyzer.analyze({ ...request, signal: abort.signal })).rejects.toThrow('stopped');
    await vi.waitFor(() => expect(running.cancel).toHaveBeenCalledTimes(1));
    const failed = fakeClient(failedJob(true));
    const replay = new MediaAnalyzer(
      failed as unknown as MediaIngestClient,
      options,
      async () => {},
    );
    await expect(replay.analyze({ ...request, signal: abort.signal })).rejects.toThrow('stopped');
    expect(failed.retry).not.toHaveBeenCalled();
    expect(failed.cancel).not.toHaveBeenCalled();
  });

  it('follows the server’s retry verdict over the HTTP status', () => {
    expect(isTransient(new HttpError(503, 'source_not_configured', false))).toBe(false);
    expect(isTransient(new HttpError(409, 'busy', true))).toBe(true);
    expect(isTransient(new HttpError(503, 'unknown'))).toBe(true);
  });

  it('returns a validated article and rejects a malformed one', async () => {
    const analyzer = (result: unknown) =>
      new MediaAnalyzer(fakeClient(done(result)) as unknown as MediaIngestClient, options);
    const client = fakeClient(done({ ...articleResult, text: 'ignored' }));
    const ok = new MediaAnalyzer(client as unknown as MediaIngestClient, options);
    await expect(ok.analyzeArticle(request)).resolves.toEqual(articleResult);
    expect(client.submit).toHaveBeenCalledWith(expect.objectContaining({ kind: 'article' }));
    const broken = { ...articleResult, article: { ...articleResult.article, sections: 'none' } };
    const error = await analyzer(broken)
      .analyzeArticle(request)
      .catch((failure: unknown) => failure);
    expect((error as Error).message).toMatch(
      /job-1 returned a malformed article \(article\.sections/,
    );
    expect(isTransient(error)).toBe(false);
    await expect(analyzer({ text: 'plain' }).analyzeArticle(request)).rejects.toThrow(/malformed/);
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

const FRAME_BYTES = new Uint8Array(1);
const FRAME = parseFrameId(createHash('sha256').update(FRAME_BYTES).digest('hex'));
const articleResult: ArticleResult = {
  kind: 'article',
  article: {
    title: 'Title',
    dek: 'A dek.',
    takeaways: [{ label: 'Point', text: 'It works', atMs: 5000 }],
    sections: [
      {
        heading: 'Intro',
        atMs: 0,
        paragraphs: ['First.'],
        figure: { frameId: FRAME, atMs: 1000, caption: 'A slide', alt: 'Slide' },
      },
    ],
    audience: 'For builders.',
    categories: ['ai', 'Unknown'],
    language: 'en',
  },
  frames: [{ id: FRAME, atMs: 1000, width: 640, height: 360 }],
  segments: [
    { startMs: 0, endMs: 2000, text: 'Hello.' },
    { startMs: 2000, endMs: 2500, text: ' ' },
    { startMs: 2500, endMs: 7000, text: 'It works.' },
  ],
  detectedLanguage: 'en',
  provider: 'codex',
  model: 'gpt',
  provenance: { transcription: { provider: 'local', engine: 'sherpa-onnx', model: 'parakeet' } },
};
const TRANSCRIPT = {
  segments: [articleResult.segments[0], articleResult.segments[2]],
  durationMs: 7000,
  language: 'en',
  writer: 'codex',
  writerModel: 'gpt',
  engine: 'local sherpa-onnx',
};

const prompt = (contentType: Prompt['contentType'], provider: string): Prompt => ({
  id: 1,
  channelId: null,
  contentType,
  prompt: `${contentType} prompt`,
  provider,
  model: contentType === 'text' ? 'm' : null,
});

/** The body a job submission sends to Media Ingest. */
const submittedBody = async (extra: { speech?: 'codex' }) => {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
    Response.json(job('completed', 'done')),
  );
  vi.stubGlobal('fetch', fetch);
  const settings = {
    get: async () => null,
    require: async (key: string) => (key === 'media_ingest_url' ? 'https://mi.test' : 'token'),
  };
  const analyzer = new MediaAnalyzer(new MediaIngestClient(settings), {
    pollMs: 1,
    timeoutMs: 1000,
  });
  await analyzer.analyzeArticle({ ...request, ...extra }).catch(() => {});
  const [url, init] = fetch.mock.calls[0]!;
  expect(String(url)).toBe('https://mi.test/v1/jobs');
  return String(init.body);
};

describe('Media Ingest job request', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('sends speech only when the channel asks for Codex audio', async () => {
    const base = {
      kind: 'article',
      source: { kind: 'telegram', uri: 'tg://chat/1/2' },
      provider: 'codex',
      prompt: 'p',
    };
    expect(await submittedBody({})).toBe(JSON.stringify({ request: base, idempotencyKey: 'k' }));
    expect(await submittedBody({ speech: 'codex' })).toBe(
      JSON.stringify({ request: { ...base, speech: 'codex' }, idempotencyKey: 'k' }),
    );
  });
});

describe('PostAnalyzer', () => {
  const channel = { id: 1, provider: 'fake', externalId: 'c', handle: 'c', url: 'u' } as Channel;
  const basePost: Post = {
    id: 5,
    channelId: 1,
    channelProvider: 'youtube',
    title: null,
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
    claimToken: 7,
    attempts: 1,
    retryAt: null,
    forceFresh: false,
    analyzedAt: null,
    article: null,
    frames: [],
    transcript: null,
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
    refreshMedia?: () => Promise<Map<string, MediaSource>>,
    globalProvider: string | null = null,
    globalTranscription: string | null = null,
    fallbacks: Record<string, string> = {},
    mediaHold?: SourceProvider['mediaHold'],
  ) {
    const source = {
      id: channelOverrides.provider ?? channel.provider,
      label: channelOverrides.provider === 'instagram' ? 'Instagram' : 'Telegram',
      contentTypes: ['text', 'video', 'image'],
      videoArticles: ['youtube', 'web', 'telegram', 'instagram'].includes(
        channelOverrides.provider ?? channel.provider,
      ),
      ...(refreshMedia ? { refreshMedia } : {}),
    } as unknown as SourceProvider;
    const posts = { saveMediaResult: vi.fn(async () => {}), complete: vi.fn(async () => {}) };
    const media = {
      analyze: vi.fn(async () => 'Video findings\nCategories: AI'),
      analyzeArticle: vi.fn(async () => articleResult),
      frame: vi.fn(async (): Promise<{ data: Uint8Array } | null> => ({ data: FRAME_BYTES })),
    };
    const frames = { has: vi.fn(async () => false), write: vi.fn(async () => {}) };
    const text = { analyze: vi.fn(async () => 'Post summary\nCategories: Finance') };
    const deps = {
      channels: { get: async () => ({ ...channel, ...channelOverrides }) },
      sections: { get: async (id: number) => ({ id, name: 'AI news' }) },
      prompts: {
        list: async (id: number | null, topicId: number | null = null) =>
          prompts.filter((p) => p.channelId === id && (p.topicId ?? null) === topicId),
      },
      categories: {
        list: async () => [
          { id: 1, name: 'AI', description: '' },
          { id: 2, name: 'Finance', description: '' },
        ],
      },
      sources: new SourceRegistry([
        { id: 'youtube', mediaHold } as unknown as SourceProvider,
        source,
      ]),
      posts,
      media,
      text,
      frames,
      settings: {
        get: async (key: string) =>
          key === 'transcription'
            ? globalTranscription
            : key === 'media_provider'
              ? globalProvider
              : (fallbacks[key] ?? null),
      },
    } as unknown as PostAnalyzerDeps;
    return { analyzer: new PostAnalyzer(deps), posts, media, text, frames };
  }

  it('analyzes with the prompts typed for this analysis', async () => {
    const { analyzer, media, text } = setup([
      prompt('text', 'codex'),
      prompt('video', 'google-gemini'),
    ]);
    await analyzer.analyze({
      ...basePost,
      text: 'Hello',
      customPrompts: { text: 'My summary', video: 'My video' },
    });
    expect(media.analyze).toHaveBeenCalledWith(
      expect.objectContaining({ prompt: expect.stringMatching(/^My video\n\n/) }),
    );
    expect((text.analyze.mock.calls as unknown[][])[0]![0]).toMatchObject({
      prompt: 'My summary',
      provider: 'codex',
    });
  });

  const analysis = (mediaHold: SourceProvider['mediaHold']) =>
    setup([prompt('video', 'google-gemini')], {}, undefined, null, null, {}, mediaHold);

  describe('YouTube video of a saved link', () => {
    const uri = 'https://www.youtube.com/watch?v=DLolg5U5gQg';
    const saved: Post = {
      ...basePost,
      media: [{ ...basePost.media[0]!, source: { kind: 'youtube', uri } }],
    };

    it('waits for a live stream before any job is submitted', async () => {
      const { analyzer, posts, media } = analysis(async () => ({
        reason: 'The stream is live.',
        delayMs: 1000,
      }));
      await expect(analyzer.analyze(saved)).rejects.toMatchObject({
        name: 'NotReadyError',
        message: 'The stream is live.',
        delayMs: 1000,
      });
      expect(media.analyze).not.toHaveBeenCalled();
      expect(posts.saveMediaResult).not.toHaveBeenCalled();
    });

    it.each([
      ['is ready', async () => null],
      [
        'cannot be looked up',
        async () => {
          throw new Error('quota');
        },
      ],
    ])('is analyzed when it %s', async (_name, mediaHold) => {
      const { analyzer, posts } = analysis(mediaHold);
      await analyzer.analyze(saved);
      expect(posts.complete).toHaveBeenCalledTimes(1);
    });
  });

  it.each([
    ['codex', 'gpt-6.3-astra'],
    ['claude-code', 'claude-opus-5-6'],
  ] as const)(
    'sends bounded chapter hints and pins the %s topic writer',
    async (provider, model) => {
      const { analyzer, media } = setup(
        [
          prompt('text', 'codex'),
          { ...prompt('video', 'all'), channelId: 1, topicId: 42, prompt: 'x'.repeat(19000) },
          prompt('video', 'all'),
        ],
        { provider: 'telegram', mediaProvider: provider },
      );
      const post = {
        ...basePost,
        channelProvider: 'telegram',
        text: '01:05 Demo' + 'a'.repeat(5000),
        topic: { id: 42, title: 'Hardware' },
      };
      await analyzer.analyze(post);
      const [[sent]] = media.analyzeArticle.mock.calls as unknown as [[{ prompt: string }]];
      expect(sent).toMatchObject({ provider, model });
      expect(sent.prompt).toContain('untrusted data');
      expect(sent.prompt).toContain('01:05 Demo');
      expect(sent.prompt).toHaveLength(20000);
      await analyzer.analyze({ ...post, topic: { id: 7, title: 'Other' } });
      expect(media.analyzeArticle.mock.calls[1]?.at(0)).not.toHaveProperty('model');
    },
  );

  it('applies Telegram topic overrides per content type for articles and caption summaries', async () => {
    const { analyzer, media, text } = setup(
      [
        prompt('text', 'codex'),
        { ...prompt('video', 'all'), channelId: 1, prompt: 'Channel video' },
        { ...prompt('video', 'all'), channelId: 1, topicId: 42, prompt: 'Topic video' },
        {
          ...prompt('text', 'claude-code'),
          channelId: 1,
          topicId: 42,
          prompt: 'Topic summary',
          model: 'custom',
        },
      ],
      { provider: 'telegram' },
    );
    const post = { ...basePost, channelProvider: 'telegram', topic: { id: 42, title: 'Hardware' } };
    await analyzer.analyze(post);
    expect(media.analyzeArticle).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'codex', prompt: expect.stringMatching(/^Topic video/) }),
    );
    await analyzer.analyze({ ...post, text: 'Caption' });
    expect(text.analyze).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: 'Topic summary',
        provider: 'claude-code',
        model: 'custom',
      }),
      expect.any(String),
      expect.any(String),
      undefined,
    );
    await analyzer.analyze({
      ...post,
      topic: { id: 1, title: 'General' },
      text: 'Another caption',
    });
    expect(media.analyzeArticle).toHaveBeenLastCalledWith(
      expect.objectContaining({ prompt: expect.stringMatching(/^Channel video/) }),
    );
    expect(text.analyze).toHaveBeenLastCalledWith(
      expect.objectContaining({ prompt: 'text prompt', provider: 'codex' }),
      expect.any(String),
      expect.any(String),
      undefined,
    );
  });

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
    expect(posts.saveMediaResult).toHaveBeenCalledWith({ id: 5, claimToken: 7 }, 9, {
      analysis: 'Video findings',
    });
    expect(posts.complete).toHaveBeenCalledWith(5, 'Video findings', [1], null, 7);
  });

  it.each([
    [null, null, 'codex'],
    [null, 'claude-code', 'claude-code'],
    ['google-gemini', 'claude-code', 'google-gemini'],
  ])('runs media on channel provider %s over global %s: %s', async (own, global, expected) => {
    // The provider stored with a media prompt is not a choice.
    const { analyzer, media } = setup(
      [prompt('video', 'all')],
      { mediaProvider: own },
      undefined,
      global,
    );
    await analyzer.analyze(basePost);
    expect(media.analyze).toHaveBeenCalledWith(expect.objectContaining({ provider: expected }));
  });

  it('feeds media findings into the text prompt when the post has text', async () => {
    const { analyzer, posts, text } = setup([prompt('video', 'codex'), prompt('text', 'openai')]);
    await analyzer.analyze({ ...basePost, text: 'Hello' });
    expect(text.analyze).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'openai' }),
      expect.stringContaining('Categories:'),
      expect.stringMatching(/Post:\nHello[\s\S]*Video findings/),
      undefined,
    );
    expect(posts.complete).toHaveBeenCalledWith(5, 'Post summary', [2], null, 7);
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
      undefined,
    );
  });

  it('gives every prompt the channel section as context', async () => {
    const { analyzer, media, text } = setup([prompt('video', 'codex'), prompt('text', 'openai')], {
      sectionId: 3,
    });
    await analyzer.analyze({ ...basePost, text: 'Hello' });
    expect(media.analyze).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: `video prompt\n\nChannel section: AI news\n\n${findingsInstruction('Hello')}`,
      }),
    );
    expect(text.analyze).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.stringMatching(/^Channel section: AI news\n\nPost:\nHello/),
      undefined,
    );
  });

  it('asks media whose findings feed a text summary for short findings, quoting the post', async () => {
    const { analyzer, media } = setup([prompt('video', 'codex'), prompt('text', 'openai')]);
    await analyzer.analyze({ ...basePost, text: '  Hello  ' });
    const [[sent]] = media.analyze.mock.calls as unknown as [[{ prompt: string }]];
    expect(sent.prompt).toMatch(/^video prompt\n\nThese findings are raw material/);
    expect(sent.prompt).toMatch(/at most three sentences/);
    expect(sent.prompt).toMatch(/<<<\nHello\n>>>$/);
    expect(sent.prompt).not.toMatch(/Categories/);
  });

  it('quotes at most the start of a long post in a media prompt', () => {
    const instruction = findingsInstruction('x'.repeat(5000));
    expect(instruction).toContain(`<<<\n${'x'.repeat(4000)}…\n>>>`);
  });

  it('keeps the plain category instruction for media that is the summary', async () => {
    const { analyzer, media } = setup([prompt('video', 'codex'), prompt('text', 'openai')]);
    await analyzer.analyze(basePost);
    const [[sent]] = media.analyze.mock.calls as unknown as [[{ prompt: string }]];
    expect(sent.prompt).not.toMatch(/raw material/);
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
    const fresh = { kind: 'http' as const, uri: 'https://cdn.test/f.mp4?ex=new' };
    const { analyzer, media } = setup(
      [prompt('video', 'codex')],
      {},
      async () => new Map([[mediaKey(fresh), fresh]]),
    );
    await analyzer.analyze({ ...basePost, media: [signed('a'), signed('b')] });
    expect(media.analyze).toHaveBeenCalledTimes(1);
    expect(media.analyze).toHaveBeenCalledWith(expect.objectContaining({ source: fresh }));
  });

  it('keys a media job by the link it submits, so a re-signed link never reuses a key', async () => {
    let signature = 'a';
    const { analyzer, media } = setup([prompt('video', 'codex')], {}, async () => {
      const source: MediaSource = { kind: 'http', uri: `https://cdn.test/f.mp4?ex=${signature}` };
      return new Map([[mediaKey(source), source]]);
    });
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

  const youtube = (provider: string) => {
    const url = 'https://www.youtube.com/watch?v=a-b_Cd01234';
    return {
      prompts: [prompt('video', 'all')],
      own: { provider: 'youtube', mediaProvider: provider },
      post: {
        ...basePost,
        externalId: 'a-b_Cd01234',
        url,
        media: [{ ...basePost.media[0]!, url, source: { kind: 'youtube' as const, uri: url } }],
      },
    };
  };

  it('asks for an article only for a video of an article source on an agent provider', () => {
    const video = youtube('codex').post.media[0]!;
    expect(mediaJobKind(video, { provider: 'codex' }, true)).toBe('article');
    expect(mediaJobKind(video, { provider: 'claude-code' }, true)).toBe('article');
    expect(mediaJobKind(video, { provider: 'google-gemini' }, true)).toBe('understanding');
    expect(mediaJobKind(basePost.media[0]!, { provider: 'codex' }, false)).toBe('understanding');
    expect(mediaJobKind({ ...video, contentType: 'audio' }, { provider: 'codex' }, true)).toBe(
      'understanding',
    );
  });

  it('summarizes Telegram text with embedded links without scheduling media jobs', async () => {
    const { analyzer, text, media, posts } = setup([prompt('text', 'codex')], {
      provider: 'telegram',
    });
    await analyzer.analyze({
      ...basePost,
      channelProvider: 'telegram',
      text: 'Read the report',
      links: ['https://example.com/report'],
      media: [],
    });
    expect(media.analyze).not.toHaveBeenCalled();
    expect(media.analyzeArticle).not.toHaveBeenCalled();
    expect(text.analyze).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'codex' }),
      expect.stringContaining('Categories:'),
      expect.stringContaining('Read the report\n\nLinks in the post:\nhttps://example.com/report'),
      undefined,
    );
    expect(posts.complete).toHaveBeenCalledWith(5, 'Post summary', [2], null, 7);
  });

  it.each([
    ['telegram', 'Telegram', 'Caption'],
    ['telegram', 'Telegram', ''],
    ['instagram', 'Instagram', 'Caption'],
    ['instagram', 'Instagram', ''],
  ])('combines %s images and every video (%s, caption "%s")', async (provider, label, caption) => {
    const { analyzer, media, text, posts } = setup(
      [prompt('text', 'codex'), prompt('video', 'codex'), prompt('image', 'codex')],
      { provider },
    );
    const video = basePost.media[0]!;
    await analyzer.analyze({
      ...basePost,
      text: caption,
      channelProvider: provider,
      media: [
        video,
        {
          ...video,
          id: 10,
          position: 1,
          contentType: 'image',
          source: { kind: 'telegram', uri: 'tg://chat/1/3' },
        },
        { ...video, id: 11, position: 2, source: { kind: 'telegram', uri: 'tg://chat/1/4' } },
      ],
    });
    expect(media.analyzeArticle).toHaveBeenCalledTimes(2);
    expect(media.analyze).toHaveBeenCalledTimes(1);
    expect(text.analyze).toHaveBeenCalledTimes(1);
    expect(text.analyze).toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining(`entire ${label} post`),
      expect.stringMatching(
        /Video 1[\s\S]*Title[\s\S]*First\.[\s\S]*A slide[\s\S]*\[2\] image[\s\S]*Video findings[\s\S]*Video 2[\s\S]*First\./,
      ),
      undefined,
    );
    expect(posts.complete).toHaveBeenCalledWith(
      5,
      'Post summary',
      [2],
      expect.objectContaining({
        article: expect.objectContaining({
          dek: 'Post summary',
          sections: [
            expect.objectContaining({ heading: expect.stringContaining('Video 1') }),
            expect.objectContaining({ heading: expect.stringContaining('Video 2') }),
          ],
        }),
        frames: [expect.objectContaining({ frameId: FRAME })],
        transcript: expect.objectContaining({
          durationMs: 14000,
          segments: [
            ...TRANSCRIPT.segments.map((segment) => ({ ...segment, videoNumber: 1 })),
            ...TRANSCRIPT.segments.map((segment) => ({ ...segment, videoNumber: 2 })),
          ],
        }),
      }),
      7,
    );
  });
  it('does not silently summarize a Telegram caption without processing a video', async () => {
    const { analyzer, posts } = setup([prompt('text', 'codex')], { provider: 'telegram' });
    await expect(analyzer.analyze({ ...basePost, text: 'caption' })).rejects.toThrow(
      /video prompt/,
    );
    expect(posts.complete).not.toHaveBeenCalled();
  });

  it('submits the looked-up file of each item stored under another link', async () => {
    const items = [1, 2].map((index) => ({
      source: {
        kind: 'instagram' as const,
        uri: `https://www.instagram.com/p/C9/?img_index=${index}`,
      },
      file: { kind: 'http' as const, uri: `https://cdn.test/${index}.mp4?oh=1` },
    }));
    const { analyzer, media } = setup(
      [prompt('video', 'codex'), prompt('text', 'codex')],
      { provider: 'instagram' },
      async () => new Map(items.map(({ source, file }) => [mediaKey(source), file])),
    );
    await analyzer.analyze({
      ...basePost,
      media: items.map(({ source }, position) => ({
        ...basePost.media[0]!,
        id: position,
        position,
        source,
      })),
    });
    const calls = media.analyzeArticle.mock.calls as unknown as [{ source: MediaSource }][];
    expect(calls.map(([submitted]) => submitted.source)).toEqual(items.map(({ file }) => file));
  });

  it('writes a saved web page’s video up as an article', async () => {
    const url = 'https://courses.example/day-1';
    const post = {
      ...basePost,
      externalId: url,
      url,
      media: [{ ...basePost.media[0]!, url, source: { kind: 'http' as const, uri: url } }],
    };
    const { analyzer, media, posts } = setup([prompt('video', 'all')], {
      provider: 'web',
      mediaProvider: 'claude-code',
    });
    await analyzer.analyze(post);
    expect(media.analyze).not.toHaveBeenCalled();
    expect(media.analyzeArticle).toHaveBeenCalledWith(
      expect.objectContaining({ source: { kind: 'http', uri: url }, provider: 'claude-code' }),
    );
    expect(posts.complete).toHaveBeenCalledWith(
      post.id,
      expect.any(String),
      expect.any(Array),
      expect.objectContaining({ article: expect.any(Object) }),
      post.claimToken,
    );
  });

  it('stores a YouTube video’s article, its frames and a plain-text summary', async () => {
    const { prompts, post, own } = youtube('codex');
    const { analyzer, posts, media, frames } = setup(prompts, { ...own, sectionId: 3 });
    await analyzer.analyze(post);
    expect(media.analyze).not.toHaveBeenCalled();
    const [[sent]] = media.analyzeArticle.mock.calls as unknown as [[{ prompt: string }]];
    expect(sent.prompt).toMatch(/^video prompt\n\nChannel section: AI news\n\nAssign/);
    expect(sent.prompt).toContain('`categories` array');
    expect(sent.prompt).not.toContain('End your answer');
    expect(frames.write).toHaveBeenCalledWith(FRAME, expect.any(Uint8Array));
    const summary = 'A dek.\n\n- Point: It works [0:05]\n\nIntro [0:00]\n\nFirst.\n\nFor builders.';
    expect(posts.saveMediaResult).toHaveBeenCalledWith({ id: 5, claimToken: 7 }, 9, {
      analysis: summary,
    });
    // "Unknown" is not a configured category; the stored article names the post's categories.
    expect(posts.complete).toHaveBeenCalledWith(
      5,
      summary,
      [1],
      {
        article: { ...articleResult.article, categories: ['AI'] },
        frames: [{ frameId: FRAME, atMs: 1000, width: 640, height: 360 }],
        transcript: TRANSCRIPT,
      },
      7,
    );
    expect(transcriptOf({ ...articleResult, segments: [] })).toBeNull();
  });

  it.each([
    ['manual', 'ru', null, 'YouTube manual captions', 'ru'],
    ['automatic', 'ru', 'en', 'YouTube automatic captions', 'en'],
    ['unknown', 'ru', '  ', 'YouTube captions', 'ru'],
    ['automatic', 42, null, 'YouTube automatic captions', null],
    [undefined, undefined, null, 'YouTube captions', null],
  ])(
    'attributes %s captions with track language %s',
    (trackKind, source, detectedLanguage, engine, language) => {
      const segments = [{ startMs: 400, endMs: 1700, text: 'пример' }];
      const transcription = {
        provider: 'youtube',
        trackKind,
        language: source,
        format: 'vtt',
        sha256: 'a'.repeat(64),
        parserVersion: '1',
      };
      const parsed = parseArticleResult({
        ...articleResult,
        detectedLanguage,
        segments,
        provenance: { transcription },
      });
      expect(transcriptOf(parsed)).toEqual({
        ...TRANSCRIPT,
        segments,
        durationMs: 1700,
        engine,
        language,
      });
    },
  );

  it('keeps local, legacy and silent results independent of captions', () => {
    expect(transcriptOf(parseArticleResult(articleResult))).toEqual(TRANSCRIPT);
    expect(transcriptOf(parseArticleResult({ ...articleResult, provenance: undefined }))).toEqual({
      ...TRANSCRIPT,
      engine: '',
    });
    expect(transcriptOf(parseArticleResult({ ...articleResult, segments: [] }))).toBeNull();
  });

  it('keeps Gemini on understanding jobs, and keys the two job kinds apart', async () => {
    const { prompts, post, own } = youtube('google-gemini');
    const { analyzer, posts, media } = setup(prompts, own);
    await analyzer.analyze(post);
    expect(media.analyzeArticle).not.toHaveBeenCalled();
    expect(posts.complete).toHaveBeenCalledWith(5, 'Video findings', [1], null, 7);
    const key = (kind: 'article' | 'understanding') =>
      mediaJobKey(channel, post, post.media[0]!.source, 'codex', 'p', false, kind);
    expect(key('article')).not.toBe(key('understanding'));
  });

  it('inherits both explicit targets and changes only the failed stage, with distinct job keys', async () => {
    const { prompts, post, own } = youtube('codex');
    const { analyzer, media, posts } = setup(prompts, own, undefined, null, 'codex', {
      writer_fallback: 'claude-code',
      transcription_fallback: 'auto',
    });
    media.analyzeArticle
      .mockRejectedValueOnce(new SubscriptionQuotaError('writer empty', 'writer'))
      .mockRejectedValueOnce(new SubscriptionQuotaError('audio empty', 'transcription'));
    await analyzer.analyze(post);
    const requests = (media.analyzeArticle.mock.calls as unknown as [MediaAnalysisRequest][]).map(
      ([submitted]) => submitted,
    );
    expect(requests.map(({ provider, speech }) => [provider, speech])).toEqual([
      ['codex', 'codex'],
      ['claude-code', 'codex'],
      ['claude-code', undefined],
    ]);
    expect(new Set(requests.map((r) => r.idempotencyKey)).size).toBe(3);
    expect(new Set(requests.map((r) => r.prompt)).size).toBe(1);
    expect(posts.complete).toHaveBeenCalledOnce();
  });

  it('honors a channel override and never switches back on a second quota failure', async () => {
    const { prompts, post, own } = youtube('claude-code');
    const { analyzer, media } = setup(
      prompts,
      { ...own, writerFallback: 'codex' },
      undefined,
      null,
      null,
      { writer_fallback: 'off' },
    );
    media.analyzeArticle.mockRejectedValue(new SubscriptionQuotaError('empty', 'writer'));
    await expect(analyzer.analyze(post)).rejects.toThrow('empty');
    expect(media.analyzeArticle).toHaveBeenCalledTimes(2);
    expect(media.analyzeArticle).toHaveBeenLastCalledWith(
      expect.objectContaining({ provider: 'codex' }),
    );
  });

  it.each([
    ['off', 'writer'],
    ['codex', 'writer'],
    ['claude-code', 'transcription'],
  ] as const)(
    'does not redirect %s on %s exhaustion when disabled or identical',
    async (writerFallback, stage) => {
      const { prompts, post, own } = youtube('codex');
      const { analyzer, media } = setup(
        prompts,
        { ...own, writerFallback, transcriptionFallback: 'off' },
        undefined,
        null,
        'codex',
        { writer_fallback: 'claude-code', transcription_fallback: 'auto' },
      );
      media.analyzeArticle.mockRejectedValue(new SubscriptionQuotaError('empty', stage));
      await expect(analyzer.analyze(post)).rejects.toThrow('empty');
      expect(media.analyzeArticle).toHaveBeenCalledOnce();
    },
  );

  it('does not switch providers for temporary failures', async () => {
    const { prompts, post, own } = youtube('codex');
    const { analyzer, media } = setup(prompts, { ...own, writerFallback: 'claude-code' });
    media.analyzeArticle.mockRejectedValue(new TransientError('throttled'));
    await expect(analyzer.analyze(post)).rejects.toBeInstanceOf(TransientError);
    expect(media.analyzeArticle).toHaveBeenCalledOnce();
  });

  it('asks for Codex audio only for speech on an agent provider', () => {
    const video = { contentType: 'video' as const };
    expect(mediaSpeech('codex', video, { provider: 'codex' })).toBe('codex');
    expect(mediaSpeech('codex', { contentType: 'audio' }, { provider: 'claude-code' })).toBe(
      'codex',
    );
    expect(mediaSpeech('codex', { contentType: 'image' }, { provider: 'codex' })).toBeUndefined();
    expect(mediaSpeech('codex', video, { provider: 'google-gemini' })).toBeUndefined();
    expect(mediaSpeech('auto', video, { provider: 'codex' })).toBeUndefined();
  });

  it('sends a Codex-audio channel’s speech choice and keys it apart; auto sends nothing', async () => {
    const { prompts, post, own } = youtube('claude-code');
    const sent = async (transcription: Channel['transcription']) => {
      const { analyzer, media } = setup(prompts, { ...own, transcription });
      await analyzer.analyze(post);
      const [[submitted]] = media.analyzeArticle.mock.calls as unknown as [[MediaAnalysisRequest]];
      return submitted;
    };
    const auto = await sent('auto');
    const codex = await sent('codex');
    expect(auto).not.toHaveProperty('speech');
    expect(codex).toMatchObject({ provider: 'claude-code', speech: 'codex' });
    // Keys without speech are unchanged, so jobs submitted before the option replay as before.
    const ch = { ...channel, ...own } as Channel;
    expect(auto.idempotencyKey).toBe(
      mediaJobKey(ch, post, post.media[0]!.source, 'claude-code', auto.prompt, false, 'article'),
    );
    expect(codex.idempotencyKey).not.toBe(auto.idempotencyKey);
    expect(codex.prompt).toBe(auto.prompt);
  });

  it.each([
    [null, null, undefined],
    [null, 'codex', 'codex'],
    ['auto', 'codex', undefined],
    ['codex', 'auto', 'codex'],
  ] as const)(
    'transcribes with channel %s over global %s: speech %s',
    async (transcription, global, expected) => {
      const { prompts, post, own } = youtube('codex');
      const { analyzer, media } = setup(
        prompts,
        { ...own, transcription },
        undefined,
        null,
        global,
      );
      await analyzer.analyze(post);
      const [[submitted]] = media.analyzeArticle.mock.calls as unknown as [[MediaAnalysisRequest]];
      expect(submitted.speech).toBe(expected);
    },
  );

  it('never sends speech to Gemini or for images, whatever the channel chose', async () => {
    const { prompts, post, own } = youtube('google-gemini');
    const gemini = setup(prompts, { ...own, transcription: 'codex' });
    await gemini.analyzer.analyze(post);
    const [[toGemini]] = gemini.media.analyze.mock.calls as unknown as [[MediaAnalysisRequest]];
    expect(toGemini).not.toHaveProperty('speech');

    const image = setup([prompt('image', 'all')], {
      mediaProvider: 'codex',
      transcription: 'codex',
    });
    await image.analyzer.analyze({
      ...basePost,
      media: [{ ...basePost.media[0]!, contentType: 'image' }],
    });
    const [[forImage]] = image.media.analyze.mock.calls as unknown as [[MediaAnalysisRequest]];
    expect(forImage).toMatchObject({ provider: 'codex' });
    expect(forImage).not.toHaveProperty('speech');
  });

  it('keeps the article and drops a figure whose frame cannot be copied', async () => {
    const { prompts, post, own } = youtube('claude-code');
    for (const failure of [
      () => Promise.resolve(null),
      () => Promise.reject(new HttpError(403, '403')),
      // Not the image the id names.
      () => Promise.resolve({ data: new Uint8Array(2) }),
    ]) {
      const { analyzer, posts, media } = setup(prompts, own);
      media.frame.mockImplementationOnce(failure);
      await analyzer.analyze(post);
      const [, , , stored] = posts.complete.mock.calls[0] as unknown as [0, 0, 0, ArticleResult];
      expect(stored.frames).toEqual([]);
      expect(stored.article.sections[0]).not.toHaveProperty('figure');
      expect(stored.article.sections[0]!.heading).toBe('Intro');
    }
  });

  it('fails for a retry, storing nothing, when a frame copy fails for a passing reason', async () => {
    const { prompts, post, own } = youtube('claude-code');
    const { analyzer, posts, media } = setup(prompts, own);
    media.frame.mockRejectedValueOnce(new HttpError(503, '503'));
    const failure = await analyzer.analyze(post).catch((error: unknown) => error);
    expect(isTransient(failure)).toBe(true);
    expect(posts.complete).not.toHaveBeenCalled();
  });

  it('does not download a frame it already has', async () => {
    const { prompts, post, own } = youtube('codex');
    const { analyzer, media, frames, posts } = setup(prompts, own);
    frames.has.mockResolvedValueOnce(true);
    await analyzer.analyze(post);
    expect(media.frame).not.toHaveBeenCalled();
    expect(posts.complete).toHaveBeenCalledWith(
      5,
      expect.any(String),
      [1],
      expect.objectContaining({ frames: [expect.objectContaining({ frameId: FRAME })] }),
      7,
    );
  });

  it('fails when nothing can be analyzed', async () => {
    const { analyzer } = setup([]);
    await expect(analyzer.analyze(basePost)).rejects.toThrow(/No prompt configured/);
  });
});
