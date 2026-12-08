import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Channel, Post } from '../../src/domain/models.js';
import type { WebDeps } from '../../src/web/deps.js';
import { apiRoutes, postDetail, postItem } from '../../src/web/routes/api-routes.js';

/** README "Agent access" is the API's reference for other machines; it lists every endpoint. */
const readme = readFileSync(new URL('../../README.md', import.meta.url), 'utf8');
const agentAccess = readme.split(/^## /m).find((part) => part.startsWith('Agent access')) ?? '';
const documented = [...agentAccess.matchAll(/^\| `GET \/api\/v1(\S+)`/gm)].map((m) => m[1]);

const served = apiRoutes({} as WebDeps)
  .routes.filter((route) => route.method === 'GET')
  .map((route) => route.path.replace(/:(\w+)/g, '{$1}'));

/**
 * Fields CLIs on other machines may read. They update only when their checkout is pulled, so a
 * response may gain fields but never lose these: add to the lists, never remove.
 */
const PUBLISHED = {
  item: [
    'id',
    'channel',
    'url',
    'publishedAt',
    'analyzedAt',
    'status',
    'categories',
    'title',
    'brief',
    'hasArticle',
    'hasTranscript',
    'links',
  ],
  detail: ['summary', 'transcript', 'article', 'markdown'],
};

const post = {
  id: 1,
  channelId: 1,
  externalId: 'e',
  publishedAt: new Date(0),
  text: 'Hi',
  url: 'https://x.test/1',
  links: [],
  status: 'done',
  summary: 'Sum',
  categories: [],
  analyzedAt: new Date(0),
  article: null,
  frames: [],
  transcript: null,
  media: [],
} as unknown as Post;
const channel = { id: 1, title: 'C', provider: 'x' } as Channel;

describe('agent surface', () => {
  it('README "Agent access" documents exactly the endpoints the API serves', () => {
    expect(documented.toSorted()).toEqual(served.toSorted());
  });

  it('README "Agent access" names every response field', () => {
    const detail = postDetail(post, channel, 'https://o.test');
    const missing = [...Object.keys(detail), ...Object.keys(detail.links)].filter(
      (key) => !new RegExp(`\\b${key}\\b`).test(agentAccess),
    );
    expect(missing).toEqual([]);
  });

  it('responses only ever gain fields', () => {
    const item = postItem(post, channel, 'https://o.test');
    expect(Object.keys(item)).toEqual(expect.arrayContaining(PUBLISHED.item));
    expect(Object.keys(postDetail(post, channel, 'https://o.test'))).toEqual(
      expect.arrayContaining([...PUBLISHED.item, ...PUBLISHED.detail]),
    );
  });
});
