import { describe, expect, it } from 'vitest';
import { categoryInstruction, splitCategories } from '../../src/analysis/categories.js';
import { customPrompts } from '../../src/web/http-helpers.js';
import { effectivePrompts, loadPrompts, promptTypes } from '../../src/analysis/prompt-resolver.js';
import { resolveMediaProvider } from '../../src/media-ingest/media-providers.js';
import { decodeCursor, encodeCursor } from '../../src/channels/post-feed.js';
import type { Prompt } from '../../src/domain/models.js';
import { SecretBox } from '../../src/settings/secret-box.js';

const categories = [
  { id: 1, name: 'AI', description: 'Machine learning' },
  { id: 2, name: 'Finance', description: '' },
];

describe('categories', () => {
  it('lists categories in the instruction', () => {
    const text = categoryInstruction(categories);
    expect(text).toContain('- AI: Machine learning');
    expect(text).toContain('- Finance');
    expect(categoryInstruction([])).toBe('');
  });

  it('strips the trailing line and keeps known names only', () => {
    expect(splitCategories('Summary.\n\n**Categories:** ai, Crypto, finance', categories)).toEqual({
      text: 'Summary.',
      categories: ['AI', 'Finance'],
    });
    expect(splitCategories('Just text', categories)).toEqual({ text: 'Just text', categories: [] });
    expect(splitCategories('X\nCategories: none', categories)).toEqual({
      text: 'X',
      categories: [],
    });
  });

  it('matches names with punctuation exactly before stripping markup', () => {
    const named = [{ id: 3, name: 'Node.js', description: '' }, ...categories];
    expect(splitCategories('S\nCategories: Node.js, "AI".', named).categories).toEqual([
      'Node.js',
      'AI',
    ]);
  });
});

const prompt = (contentType: Prompt['contentType'], channelId: number | null): Prompt => ({
  id: 0,
  channelId,
  contentType,
  prompt: `${contentType}-${channelId}`,
  provider: 'p',
  model: null,
});

describe('resolveMediaProvider', () => {
  it.each([
    [null, null, 'codex'],
    [null, 'claude-code', 'claude-code'],
    ['google-gemini', 'claude-code', 'google-gemini'],
    ['retired', 'claude-code', 'claude-code'],
    [null, 'retired', 'codex'],
  ])('resolves channel %s and global %s to %s', (channel, global, expected) => {
    expect(resolveMediaProvider(channel, global)).toBe(expected);
  });
});

describe('effectivePrompts', () => {
  it('runs media prompts on the media provider and leaves the text prompt alone', () => {
    const result = effectivePrompts(
      [prompt('text', null), { ...prompt('video', null), provider: 'google-gemini' }],
      [{ ...prompt('video', 7), provider: 'all' }],
      ['text', 'video'],
      'claude-code',
    );
    expect(result.get('video')).toEqual({ ...prompt('video', 7), provider: 'claude-code' });
    expect(result.get('text')).toEqual(prompt('text', null));
  });

  it('lets channel prompts override global ones and drops unsupported types', () => {
    const result = effectivePrompts(
      [prompt('text', null), prompt('video', null), prompt('image', null)],
      [prompt('video', 7)],
      ['video', 'image'],
      'codex',
    );
    expect([...result.keys()].toSorted()).toEqual(['image', 'video']);
    expect(result.get('video')?.prompt).toBe('video-7');
    expect(result.get('image')?.prompt).toBe('image-null');
  });
});

const item = (contentType: 'video' | 'image' | 'audio') => ({ contentType });

describe('prompts of one analysis', () => {
  const stored = [
    { ...prompt('text', null), provider: 'codex', model: 'm' },
    prompt('video', null),
    prompt('video', 7),
    { ...prompt('video', 7), topicId: 3, prompt: 'topic' },
  ];
  const deps = {
    prompts: {
      list: async (channelId: number | null, topicId: number | null = null) =>
        stored.filter((p) => p.channelId === channelId && (p.topicId ?? null) === topicId),
    },
    settings: { get: async () => null },
  };
  const forum = { id: 7, provider: 'telegram', mediaProvider: 'claude-code' };
  const types = ['text', 'video', 'image'] as const;

  it('replaces only the text of a configured prompt and can add a media prompt', async () => {
    const custom = { text: 'mine', video: 'my video', image: 'my image' };
    const result = await loadPrompts(deps, types, forum, 3, custom);
    expect(result.get('text')).toMatchObject({ prompt: 'mine', provider: 'codex', model: 'm' });
    // The topic's prompt keeps its topic, which pins the article writer's model.
    expect(result.get('video')).toMatchObject({ prompt: 'my video', topicId: 3 });
    expect(result.get('image')).toMatchObject({ prompt: 'my image', provider: 'claude-code' });
  });

  it('resolves topic, channel and global prompts, the global ones without a channel', async () => {
    const video = async (...args: [typeof forum | null, number?]) =>
      (await loadPrompts(deps, types, ...args)).get('video')?.prompt;
    expect(await video(forum, 3)).toBe('topic');
    expect(await video(forum)).toBe('video-7');
    expect(await video(null)).toBe('video-null');
    // No agent to run it: a text prompt cannot be made up for one analysis.
    const none = { ...deps, prompts: { list: async () => [] } };
    expect((await loadPrompts(none, types, null, undefined, { text: 'x' })).size).toBe(0);
  });

  it('asks for the types a post uses', async () => {
    const prompts = await loadPrompts(deps, types, forum);
    const asked = (text: string, media: ReturnType<typeof item>[], provider = 'telegram') =>
      promptTypes({ text, media }, provider, types, prompts);
    expect(asked('hi', [item('video'), item('image')])).toEqual(['text', 'image', 'video']);
    expect(asked('', [item('video')])).toEqual(['video']);
    expect(asked('', [item('video'), item('video')])).toEqual(['text', 'video']);
    expect(asked('', [item('video'), item('video')], 'x')).toEqual(['video']);
    expect(asked(' ', [item('audio')])).toEqual([]);
  });

  it('reads edited prompts from a form; unedited and empty ones are the configured ones', () => {
    expect(
      customPrompts({
        'prompt.video': 'a\nb',
        'shown.video': 'a\r\nb',
        'prompt.image': '',
        'shown.image': 'c',
      }),
    ).toBeNull();
    expect(
      customPrompts({ 'prompt.video': ' new ', 'shown.video': 'old', 'prompt.bogus': 'x' }),
    ).toEqual({ video: 'new' });
  });
});

describe('feed cursor', () => {
  it('round-trips and rejects garbage', () => {
    const post = { publishedAt: new Date('2026-05-01T12:00:00Z'), id: 42 };
    expect(decodeCursor(encodeCursor(post))).toEqual(post);
    expect(decodeCursor('nope')).toBeNull();
    expect(decodeCursor(null)).toBeNull();
  });
});

describe('SecretBox', () => {
  it('encrypts with authentication', () => {
    const box = new SecretBox('k1');
    const sealed = box.encrypt('token');
    expect(sealed).not.toContain('token');
    expect(box.decrypt(sealed)).toBe('token');
    expect(() => new SecretBox('k2').decrypt(sealed)).toThrow();
  });
});
