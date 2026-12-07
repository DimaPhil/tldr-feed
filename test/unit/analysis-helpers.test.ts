import { describe, expect, it } from 'vitest';
import { categoryInstruction, splitCategories } from '../../src/analysis/categories.js';
import { effectivePrompts } from '../../src/analysis/prompt-resolver.js';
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

describe('effectivePrompts', () => {
  it.each([
    [undefined, 'all', 'codex'],
    ['all', undefined, 'codex'],
    ['all', 'all', 'codex'],
    ['claude-code', 'all', 'claude-code'],
    ['all', 'google-gemini', 'google-gemini'],
  ])('resolves global %s and channel %s to one %s job', (global, channel, expected) => {
    const result = effectivePrompts(
      global ? [{ ...prompt('video', null), provider: global }] : [],
      channel ? [{ ...prompt('video', 7), provider: channel }] : [],
      ['video'],
    );
    expect([...result.values()]).toEqual([
      { ...prompt('video', channel ? 7 : null), provider: expected },
    ]);
  });

  it('lets channel prompts override global ones and drops unsupported types', () => {
    const result = effectivePrompts(
      [prompt('text', null), prompt('video', null), prompt('image', null)],
      [prompt('video', 7)],
      ['video', 'image'],
    );
    expect([...result.keys()].toSorted()).toEqual(['image', 'video']);
    expect(result.get('video')?.prompt).toBe('video-7');
    expect(result.get('image')?.prompt).toBe('image-null');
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
