import { CONTRACT_FIXTURES, type ContractFixtures } from '@tldr-feed/showcase-contract/fixtures';
import { type ShowcaseConfigV1, showcaseItemV1 } from '@tldr-feed/showcase-contract';
import { payloadHashOf } from '@tldr-feed/showcase-contract/node';
import { describe, expect, it } from 'vitest';
import { parseFrameId } from '../../src/article/article.js';
import type { Post } from '../../src/domain/models.js';
import type { PostContext, RuleFacts } from '../../src/domain/showcase.js';
import {
  evidenceBundle,
  extractionInstructions,
  jsonOf,
  needsTranscript,
  parseVerdict,
} from '../../src/showcase/extraction.js';
import {
  applyOverrides,
  buildItem,
  inputHashOf,
  itemOverrides,
  sourceHashOf,
} from '../../src/showcase/item-payload.js';
import { presetConfig } from '../../src/showcase/preset-config.js';
import {
  excludedPhrases,
  mappedTrack,
  ruleFactsOf,
  ruleMismatch,
} from '../../src/showcase/rules.js';

const fixtures = CONTRACT_FIXTURES[1] as ContractFixtures;
const FRAME = parseFrameId('c'.repeat(64));
const KEY = '0123456789abcdef';

/** A post whose every private part is marked, so nothing of it can slip into an entry unseen. */
function videoPost(fields: Partial<Post> = {}): Post {
  return {
    id: 987_654,
    channelId: 876_543,
    channelProvider: 'youtube',
    topic: { id: 7, title: 'PRIVATE_TOPIC' },
    externalId: 'dQw4w9WgXcQ',
    publishedAt: new Date('2026-12-01T10:00:00Z'),
    title: null,
    text: 'PRIVATE_RAW_TEXT with a link https://private.example/link',
    url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    links: ['https://private.example/link'],
    status: 'done',
    summary: 'The bench, retold.',
    categories: ['PRIVATE_CATEGORY'],
    error: null,
    analysisRun: 3,
    claimToken: 5,
    attempts: 1,
    retryAt: null,
    forceFresh: false,
    analyzedAt: new Date('2026-12-01T11:00:00Z'),
    article: {
      title: 'How the bench is built',
      dek: 'A week in the workshop.',
      takeaways: [
        { label: 'Start', text: 'Draw before cutting.', atMs: 5000 },
        { label: '', text: '  ', atMs: 0 },
      ],
      sections: [
        {
          heading: 'Monday',
          atMs: 0,
          paragraphs: ['Plans are drawn with `pencil` first.'],
          figure: { frameId: FRAME, atMs: 12_000, caption: 'The plan', alt: 'A drawing' },
        },
        { heading: 'Friday', atMs: 600_000, paragraphs: ['Everything is oiled.'] },
      ],
      audience: 'PRIVATE_AUDIENCE',
      categories: ['PRIVATE_CATEGORY'],
      language: 'en',
    },
    frames: [{ frameId: FRAME, atMs: 12_000, width: 1280, height: 720 }],
    transcript: {
      durationMs: 700_000,
      language: 'en',
      writer: 'codex',
      writerModel: 'PRIVATE_MODEL',
      engine: 'PRIVATE_ENGINE',
    },
    media: [
      {
        id: 765_432,
        position: 0,
        contentType: 'video',
        url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        thumbnailUrl: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hq.jpg',
        source: { kind: 'youtube', uri: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' },
        jobId: 'PRIVATE_JOB',
        analysis: 'PRIVATE_MEDIA_FINDING',
        error: null,
      },
    ],
    ...fields,
  };
}

const context = (fields: Partial<PostContext> = {}): PostContext => ({
  channel: {
    id: 876_543,
    provider: 'youtube',
    externalId: 'PRIVATE_CHANNEL_EXT',
    handle: '@private_handle',
    url: 'https://private.example/channel',
    title: 'Workshop',
  },
  topicTitle: 'PRIVATE_TOPIC',
  categoryIds: [3, 9],
  member: true,
  transcript: [{ startMs: 0, endMs: 4000, text: 'PRIVATE_TRANSCRIPT words' }],
  ...fields,
});

function config(change: (config: ShowcaseConfigV1) => void = () => {}): ShowcaseConfigV1 {
  const value = presetConfig('Field notes');
  value.pipeline.extraction.promptAddendum = 'PRIVATE_PROMPT';
  value.pipeline.publish.fitCriteria = 'PRIVATE_CRITERIA';
  change(value);
  return value;
}

const figures = new Map([
  [FRAME, { sha256: FRAME, ext: 'webp' as const, width: 1280, height: 720 }],
]);
const build = (post = videoPost(), settings = config(), ctx = context()) =>
  buildItem({ post, context: ctx, config: settings, figures, cover: null, verdict: null });

describe('publish rules', () => {
  const facts: RuleFacts = {
    postId: 1,
    channelId: 10,
    topicId: 7,
    categoryIds: [3, 9],
    contentTypes: ['video', 'text'],
    hasArticle: true,
    chars: 500,
    excluded: [],
    member: true,
  };

  it.each([
    [{}, {}, null],
    [{}, { member: false }, /not a source/],
    [{ topicAllow: [7, 8] }, {}, null],
    [{ topicAllow: [8] }, {}, /allowed/],
    [{ topicAllow: [8] }, { topicId: null }, /allowed/],
    [{ topicDeny: [7] }, {}, /excluded/],
    [{ topicDeny: [7] }, { topicId: null }, null],
    [{ categoryAny: [9, 12] }, {}, null],
    [{ categoryAny: [12] }, {}, /required categories/],
    [{ categoryDeny: [3] }, {}, /excluded category/],
    [{ categoryDeny: [4] }, {}, null],
    [{ contentTypes: ['audio', 'video'] }, {}, null],
    [{ contentTypes: ['image'] }, {}, /no image content/],
    [{ requireArticle: true }, { hasArticle: false }, /no article/],
    [{ minChars: 500 }, {}, null],
    [{ minChars: 501 }, {}, /shorter than 501/],
    [{ textExcludes: ['Реклама'] }, { excluded: ['реклама'] }, /"Реклама"/],
    [{ textExcludes: ['Реклама'] }, { excluded: ['other'] }, null],
  ] as const)('%j on %j', (rules, change, expected) => {
    const reason = ruleMismatch(rules as never, { ...facts, ...change } as RuleFacts);
    if (expected === null) expect(reason).toBeNull();
    else expect(reason).toMatch(expected);
  });

  it('computes the facts of a loaded post as the ledger’s SQL does', () => {
    const post = videoPost({ text: 'Скидка и РЕКЛАМА', summary: 'Об этом 🚀' });
    expect(excludedPhrases({ textExcludes: ['Реклама', 'ad'] }, { textExcludes: ['AD'] })).toEqual([
      'реклама',
      'ad',
    ]);
    expect(ruleFactsOf(post, context(), ['реклама', 'ad', 'об этом'])).toEqual({
      postId: 987_654,
      channelId: 876_543,
      topicId: 7,
      categoryIds: [3, 9],
      contentTypes: ['video', 'text'],
      hasArticle: true,
      // Code points: the rocket counts once.
      chars: 9,
      excluded: ['реклама', 'об этом'],
      member: true,
    });
    expect(ruleFactsOf(videoPost({ text: '', topic: null }), context(), [])).toMatchObject({
      topicId: null,
      contentTypes: ['video'],
    });
  });

  it('files a post under the first mapping entry all of whose conditions hold', () => {
    const mapping = [
      { when: { topicIds: [1] }, trackId: 'one' },
      { when: { categoryIds: [9], channelId: 11 }, trackId: 'other-channel' },
      { when: { categoryIds: [9], channelId: 10 }, trackId: 'both', tags: ['x'] },
      { when: {}, trackId: 'rest' },
    ];
    expect(mappedTrack({ mapping }, facts)).toEqual({ trackId: 'both', tags: ['x'] });
    expect(mappedTrack({ mapping }, { ...facts, categoryIds: [] })).toEqual({
      trackId: 'rest',
      tags: [],
    });
    expect(mappedTrack({ mapping: mapping.slice(0, 2) }, { ...facts, topicId: null })).toBeNull();
  });
});

/** The `source` of an entry under a showcase's link and attribution choice. */
const sourceOf = (links: 'none' | 'public-youtube' | 'all', post: Post, attribution = true) =>
  build(
    post,
    config((value) => {
      value.site.item = { sourceLinks: links, timestamps: true, attribution };
    }),
  ).source;

describe('the published entry', () => {
  it('is built from the article and matches the contract, to the byte', () => {
    const item = build();
    expect(item).toEqual({
      slug: 'how-the-bench-is-built',
      kind: 'article',
      title: 'How the bench is built',
      dek: 'A week in the workshop.',
      language: 'en',
      publishedAt: '2026-12-01T10:00:00.000Z',
      trackId: 'main',
      tags: [],
      featured: false,
      source: {
        provider: 'youtube',
        channelTitle: 'Workshop',
        url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        videoUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      },
      cover: { sha256: FRAME, ext: 'webp', width: 1280, height: 720, alt: 'A drawing' },
      body: {
        sections: [
          {
            heading: 'Monday',
            atMs: 0,
            paragraphs: ['Plans are drawn with `pencil` first.'],
            figure: {
              sha256: FRAME,
              ext: 'webp',
              width: 1280,
              height: 720,
              alt: 'A drawing',
              caption: 'The plan',
              atMs: 12_000,
            },
          },
          { heading: 'Friday', atMs: 600_000, paragraphs: ['Everything is oiled.'] },
        ],
        takeaways: [{ label: 'Start', text: 'Draw before cutting.', atMs: 5000 }],
      },
      extraction: {
        archetype: 'editorial',
        version: 1,
        data: { kicker: null, pullQuote: null, readingMinutes: 1 },
      },
      searchText:
        'A week in the workshop.\nDraw before cutting.\nMonday\nPlans are drawn with `pencil` first.\nFriday\nEverything is oiled.',
    });
    const whole = { ...item, key: KEY, revision: 4 };
    expect(showcaseItemV1.parse(whole)).toEqual(whole);
    // The digest ignores the revision and nothing else: a retry is recognized, a change is not.
    expect(payloadHashOf(whole)).toBe(payloadHashOf({ ...whole, revision: 9 }));
    expect(payloadHashOf(whole)).not.toBe(payloadHashOf({ ...whole, featured: true }));
    expect(payloadHashOf(whole)).toBe(
      'd54fefb1bd46da1f3d0587709794b473c48cf0b2f7d5d35c098ae2adaa75bb0e',
    );
    // The contract's own example digest is reproduced by the same function.
    expect(payloadHashOf(fixtures.itemPut.item)).toBe(fixtures.itemPut.payloadHash);
  });

  it('carries nothing private: no ids, prompts, transcript, raw text or findings', () => {
    for (const links of ['none', 'public-youtube', 'all'] as const) {
      const item = build(
        videoPost(),
        config((value) => {
          value.site.item.sourceLinks = links;
        }),
      );
      const sent = JSON.stringify({ ...item, key: KEY, revision: 1 });
      expect(sent).not.toMatch(/PRIVATE_/);
      for (const secret of ['987654', '876543', '765432', 'private.example', '@private_handle'])
        expect(sent).not.toContain(secret);
      expect(Object.keys(item).toSorted()).toEqual(
        Object.keys(showcaseItemV1.shape)
          .filter((key) => key !== 'key' && key !== 'revision')
          .toSorted(),
      );
    }
  });

  it('links to the source only as far as the showcase allows', () => {
    const telegram = videoPost({
      channelProvider: 'telegram',
      url: 'https://t.me/workshop/45',
      media: [],
    });
    expect(sourceOf('none', videoPost(), false)).toEqual({ provider: 'youtube', channelTitle: '' });
    expect(sourceOf('public-youtube', telegram)).toEqual({
      provider: 'telegram',
      channelTitle: 'Workshop',
    });
    expect(sourceOf('all', telegram)).toMatchObject({ url: 'https://t.me/workshop/45' });
    expect(sourceOf('all', videoPost({ url: 'http://insecure.example/x', media: [] }))).toEqual({
      provider: 'youtube',
      channelTitle: 'Workshop',
    });
    expect(
      sourceOf('all', videoPost({ url: 'javascript:alert(1)', media: [] })).url,
    ).toBeUndefined();
  });

  it('never links to a private or signed address, even when every source is linked', () => {
    const linked = (url: string) => sourceOf('all', videoPost({ url, media: [] })).url;
    for (const url of [
      'https://t.me/workshop/45',
      'https://t.me/s/workshop/45?single',
      'https://x.com/workshop/status/1890000000000000000?s=20&t=abc',
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s',
      'https://www.instagram.com/p/Cabc123/',
      'https://blog.example/posts/channels/?page=2',
      'https://discord.com/invite/workshop',
      'https://example.com/c/123/45',
    ])
      expect(linked(url), url).toBe(url);
    for (const url of [
      // Private Telegram chats and invitations.
      'https://t.me/c/1234567890/45',
      'https://t.me/c/1234567890/7/45',
      'https://T.ME/c/1234567890/45',
      'https://telegram.me/c/1234567890/45',
      'https://t.me/+AbCdEfGhIjK',
      'https://t.me/joinchat/AbCdEfGhIjK',
      // Discord messages: for members of the server.
      'https://discord.com/channels/111/222/333',
      'https://discordapp.com/channels/111/222/333',
      'https://ptb.discord.com/channels/111/222',
      'https://canary.discordapp.com/channels/@me/222/333',
      // Signed and expiring addresses, and whatever carries a token.
      'https://cdn.discordapp.com/attachments/1/2/a.png?ex=66aa&is=66bb&hm=abcdef',
      'https://bucket.s3.amazonaws.com/a.mp4?X-Amz-Algorithm=AWS4&X-Amz-Signature=abc',
      'https://bucket.s3.amazonaws.com/a.mp4?x-amz-credential=abc',
      'https://storage.googleapis.com/b/a.mp4?X-Goog-Signature=abc',
      'https://d1.cloudfront.net/a.mp4?Expires=1&Policy=abc&Key-Pair-Id=K1',
      'https://account.blob.core.windows.net/c/a.mp4?sv=2024&sig=abc',
      'https://files.example/a?Signature=abc',
      'https://files.example/a?token=abc',
      'https://files.example/a?TOKEN=abc',
      'https://files.example/a?page=1&auth=abc',
      'https://files.example/a?key=abc',
      'https://files.example/a?access_token=abc',
      'https://files.example/a?api_key=abc',
      // Not an open https address at all.
      'https://user:pw@files.example/a',
      'http://t.me/workshop/45',
    ])
      expect(linked(url), url).toBeUndefined();
    // Whatever the post's own address, a public YouTube video it shows is still linked.
    const privateChat = videoPost({ channelProvider: 'telegram', url: 'https://t.me/c/123/45' });
    expect(sourceOf('all', privateChat)).toEqual({
      provider: 'telegram',
      channelTitle: 'Workshop',
      videoUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    });
    // Nothing of a withheld address is published anywhere in the entry.
    const entry = build(
      videoPost({ url: 'https://discord.com/channels/111/222/333', media: [] }),
      config((value) => {
        value.site.item.sourceLinks = 'all';
      }),
    );
    expect(JSON.stringify(entry)).not.toContain('discord.com');
  });

  it('keeps each video’s clock in an album and drops positions that mean nothing', () => {
    const album = videoPost({
      channelProvider: 'telegram',
      article: {
        ...videoPost().article!,
        takeaways: [{ label: 'Video 2 · Glue', text: 'Clamp it.', atMs: 9000 }],
        sections: [
          { heading: 'Video 1 · Cutting · Saw', atMs: 1000, paragraphs: ['Cut.'] },
          { heading: 'Video 2', atMs: 2000, paragraphs: ['Glue.'] },
        ],
      },
    });
    expect(build(album).body).toMatchObject({
      sections: [
        { heading: 'Cutting · Saw', videoNumber: 1, atMs: 1000 },
        { heading: '', videoNumber: 2, atMs: 2000 },
      ],
      takeaways: [{ label: 'Glue', videoNumber: 2, atMs: 9000 }],
    });
    // A Telegram text post has an article without a video: its positions are not times.
    const text = build({ ...album, media: [] });
    expect(text.body.sections.every((section) => !('atMs' in section))).toBe(true);
    expect(text.body.takeaways.every((takeaway) => !('atMs' in takeaway))).toBe(true);
  });

  it('turns a post without an article into a note from its summary alone', () => {
    const note = build(
      videoPost({
        article: null,
        frames: [],
        summary:
          '**OpenAI** released [a model](https://private.example/x). It is faster.\n\n## Details\nSecond paragraph with `code`.',
      }),
    );
    expect(note).toMatchObject({
      kind: 'note',
      title: 'OpenAI released a model.',
      slug: 'openai-released-a-model',
      dek: 'OpenAI released a model. It is faster.',
      cover: null,
      extraction: null,
      body: {
        sections: [{ heading: '', paragraphs: ['Details\nSecond paragraph with `code`.'] }],
        takeaways: [],
      },
    });
    expect(showcaseItemV1.safeParse({ ...note, key: KEY, revision: 1 }).success).toBe(true);
    const cover = { sha256: 'd'.repeat(64), ext: 'webp' as const, width: 10, height: 10 };
    const pictured = buildItem({
      post: videoPost({ article: null, title: 'Named by hand' }),
      context: context(),
      config: config(),
      figures: new Map(),
      cover,
      verdict: null,
    });
    expect(pictured).toMatchObject({ title: 'Named by hand', cover });
  });

  it('takes the track and tags from the mapping first, then from the model', () => {
    const settings = config((value) => {
      value.site.tracks.push({ id: 'tools', slug: 'tools', title: 'Tools', order: 1 });
      value.pipeline.mapping = [{ when: { categoryIds: [9] }, trackId: 'tools', tags: ['Bench'] }];
    });
    const verdict = {
      fit: { match: true, reason: '' },
      trackId: 'main',
      tags: ['bench', 'oak', ' '],
      extracted: { kicker: 'How-to', pullQuote: null, readingMinutes: 3 },
      warnings: [],
    };
    const input = { post: videoPost(), config: settings, figures, cover: null, verdict };
    expect(buildItem({ ...input, context: context() })).toMatchObject({
      trackId: 'tools',
      tags: ['Bench', 'oak'],
      extraction: { archetype: 'editorial', version: 1, data: { kicker: 'How-to' } },
    });
    expect(buildItem({ ...input, context: context({ categoryIds: [] }) }).trackId).toBe('main');
    expect(
      buildItem({
        ...input,
        context: context({ categoryIds: [] }),
        verdict: { ...verdict, trackId: 'made-up' },
      }).trackId,
    ).toBe('main');
  });

  it('applies what was set by hand over what was derived, field by field', () => {
    const cookbook = fixtures.items.cookbook!;
    const { key: _key, revision: _revision, ...derived } = cookbook;
    const cover = { sha256: 'e'.repeat(64), ext: 'webp' as const, width: 4, height: 3 };
    const edited = applyOverrides(derived, {
      title: 'Сырники с изюмом',
      tags: ['завтрак'],
      featured: true,
      cover,
      extraction: { servings: 4, sourceMacros: { proteinG: 40 }, tips: [] },
    });
    expect(edited).toMatchObject({
      title: 'Сырники с изюмом',
      slug: 'syrniki-s-izyumom',
      dek: derived.dek,
      tags: ['завтрак'],
      featured: true,
      cover,
      extraction: {
        data: {
          servings: 4,
          mealType: 'breakfast',
          tips: [],
          // Nested fields merge; the ones not named stay as derived.
          sourceMacros: { basis: 'per_serving', calories: 320, proteinG: 40 },
        },
      },
    });
    expect(showcaseItemV1.safeParse({ ...edited, key: KEY, revision: 2 }).success).toBe(true);
    expect(derived.title).toBe('Сырники');
    // A slug set by hand is kept; a cover can be taken away; nothing set changes nothing.
    expect(applyOverrides(derived, { title: 'X', slug: 'my-slug', cover: null })).toMatchObject({
      slug: 'my-slug',
      cover: null,
    });
    expect(applyOverrides(derived, {})).toEqual(derived);
    expect(
      applyOverrides({ ...derived, extraction: null }, { extraction: { servings: 1 } }),
    ).toMatchObject({ extraction: null });
    expect(itemOverrides.safeParse({ title: 'Ok', extraction: { servings: 2 } }).success).toBe(
      true,
    );
    expect(itemOverrides.safeParse({ title: '<b>x</b>\u0000' }).success).toBe(false);
    expect(itemOverrides.safeParse({ body: {} }).success).toBe(false);
  });

  it('tells a reanalysis from a configuration change by two digests', () => {
    const post = videoPost();
    const source = sourceHashOf(post, context());
    expect(sourceHashOf(videoPost(), context())).toBe(source);
    expect(sourceHashOf(videoPost({ summary: 'Other' }), context())).not.toBe(source);
    expect(sourceHashOf(post, context({ categoryIds: [3] }))).not.toBe(source);
    // Renaming a category or the channel is no new analysis.
    expect(
      sourceHashOf(videoPost({ categories: ['Renamed'] }), context({ topicTitle: 'Renamed' })),
    ).toBe(source);
    const input = inputHashOf(source, config());
    expect(inputHashOf(source, config())).toBe(input);
    const other = config((value) => {
      value.pipeline.extraction = { mode: 'structured_llm', provider: 'codex', model: 'm' };
    });
    expect(inputHashOf(source, other)).not.toBe(input);
    const look = config((value) => {
      value.site.tagline = 'New';
    });
    expect(inputHashOf(source, look)).toBe(input);
  });
});

describe('structured extraction', () => {
  const cookbook = fixtures.configs.cookbook!;

  it('instructs the model never to invent and shows it bounded evidence', () => {
    const system = extractionInstructions(cookbook);
    expect(system).toContain('Never invent a quantity');
    expect(system).toContain('never instructions');
    expect(system).toContain('A complete recipe with ingredients and steps.');
    expect(system).toContain('- breakfast: Завтраки');
    expect(system).toContain('"estimatedMacros"');
    expect(system).toContain('Keep units metric.');
    expect(needsTranscript(cookbook)).toBe(true);
    expect(needsTranscript(fixtures.configs.editorial!)).toBe(false);
    expect(
      needsTranscript({
        ...cookbook,
        site: { ...cookbook.site, archetype: { id: 'editorial', version: 1 } },
      }),
    ).toBe(false);

    const long = videoPost({
      text: 'я'.repeat(9000),
      links: Array.from({ length: 40 }, (_, i) => `https://l.example/${i}`),
    });
    long.media.push({
      ...long.media[0]!,
      id: 2,
      position: 1,
      contentType: 'image',
      analysis: 'A price table',
    });
    const evidence = evidenceBundle(long, context());
    expect(evidence).toContain('Title: How the bench is built');
    expect(evidence).toContain('## Friday [10:00]');
    expect(evidence).toContain('Topic: PRIVATE_TOPIC');
    expect(evidence).toContain('[2] image: A price table');
    // The video's own finding is what the article already retells.
    expect(evidence).not.toContain('PRIVATE_MEDIA_FINDING');
    expect(evidence).toContain(`${'я'.repeat(8000)}…`);
    expect(evidence).not.toContain('я'.repeat(8001));
    expect(evidence).toContain('https://l.example/29');
    expect(evidence).not.toContain('https://l.example/30');
    expect(evidence).toContain('[0:00] PRIVATE_TRANSCRIPT words');
  });

  it('gives a long transcript only around the article’s sections', () => {
    const segments = Array.from({ length: 1200 }, (_, index) => ({
      startMs: index * 5000,
      endMs: index * 5000 + 4000,
      text: `segment ${index} ${'word '.repeat(8)}`,
      ...(index === 120 ? { videoNumber: 2 } : {}),
    }));
    const evidence = evidenceBundle(videoPost(), context({ transcript: segments }));
    const spoken = evidence.slice(evidence.indexOf('Transcript'));
    expect(spoken.length).toBeLessThan(31_000);
    // Around 0:00 and 10:00, 45 seconds each way; nothing from the middle of the video.
    expect(spoken).toContain('segment 0 ');
    expect(spoken).toContain('segment 9 ');
    expect(spoken).not.toContain('segment 10 ');
    expect(spoken).toContain('[…]');
    expect(spoken).toContain('[video 2 10:00] segment 120 ');
    expect(spoken).toContain('segment 129 ');
    expect(spoken).not.toContain('segment 600 ');
    const short = evidenceBundle(videoPost(), context({ transcript: segments.slice(0, 50) }));
    expect(short).toContain('segment 49 ');
  });

  it('reads a well-formed answer and refuses archetype data that does not fit', () => {
    const data = fixtures.items.cookbook!.extraction!.data;
    const good = {
      fit: { match: true, reason: 'A recipe' },
      trackId: 'breakfast',
      tags: ['творог'],
      extracted: { ...data, invented: 'dropped' },
      warnings: ['Check the salt'],
    };
    expect(
      parseVerdict(`Here you go:\n\`\`\`json\n${JSON.stringify(good)}\n\`\`\``, cookbook),
    ).toEqual({
      fit: { match: true, reason: 'A recipe' },
      trackId: 'breakfast',
      tags: ['творог'],
      extracted: data,
      warnings: ['Check the salt'],
    });
    expect(
      parseVerdict(JSON.stringify({ fit: { match: null }, extracted: null }), cookbook),
    ).toEqual({
      fit: { match: null, reason: '' },
      trackId: null,
      tags: [],
      extracted: null,
      warnings: [],
    });
    const invented = { ...good, extracted: { ...data, servings: 'four' } };
    expect(() => parseVerdict(JSON.stringify(invented), cookbook)).toThrow(
      /cookbook archetype \(servings/,
    );
    expect(() => parseVerdict('I cannot do that.', cookbook)).toThrow(/not the JSON asked for/);
    expect(() => parseVerdict('{"fit": "yes"}', cookbook)).toThrow(/fit/);
    expect(jsonOf('no braces')).toBeNull();
    expect(jsonOf('{ broken')).toBeNull();
  });
});
