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
  postChannel: ['id', 'title', 'provider'],
  links: ['html', 'markdown', 'transcript'],
  list: ['posts', 'nextCursor'],
  channel: ['id', 'title', 'provider', 'handle', 'url', 'section'],
  transcript: ['id', 'title', 'url', 'segments', 'markdown'],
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
const channel = {
  id: 1,
  title: 'C',
  provider: 'x',
  handle: 'c',
  url: 'u',
  sectionId: null,
} as Channel;
const deps = {
  settings: { get: async () => 't' },
  posts: {
    list: async () => [post],
    get: async () => post,
    transcript: async () => ({ segments: [] }),
  },
  channels: { list: async () => [channel], get: async () => channel },
  sections: { list: async () => [] },
} as unknown as WebDeps;
const get = async (path: string) =>
  (await apiRoutes(deps).request(path, { headers: { Authorization: 'Bearer t' } })).json();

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

  it('README "Agent access" names every query parameter', () => {
    const routes = readFileSync(
      new URL('../../src/web/routes/api-routes.ts', import.meta.url),
      'utf8',
    );
    const params = [...new Set([...routes.matchAll(/\bquery\.(\w+)/g)].map((m) => m[1]))];
    expect(params.filter((param) => !agentAccess.includes(`\`${param}\``))).toEqual([]);
  });

  it('responses only ever gain fields', async () => {
    const item = postItem(post, channel, 'https://o.test');
    expect(Object.keys(item)).toEqual(expect.arrayContaining(PUBLISHED.item));
    expect(Object.keys(postDetail(post, channel, 'https://o.test'))).toEqual(
      expect.arrayContaining([...PUBLISHED.item, ...PUBLISHED.detail]),
    );
    expect(Object.keys(item.channel)).toEqual(expect.arrayContaining(PUBLISHED.postChannel));
    expect(Object.keys(item.links)).toEqual(expect.arrayContaining(PUBLISHED.links));
    expect(Object.keys(await get('/posts'))).toEqual(expect.arrayContaining(PUBLISHED.list));
    expect(Object.keys((await get('/channels')).channels[0])).toEqual(
      expect.arrayContaining(PUBLISHED.channel),
    );
    expect(Object.keys(await get('/posts/1/transcript'))).toEqual(
      expect.arrayContaining(PUBLISHED.transcript),
    );
  });
});
