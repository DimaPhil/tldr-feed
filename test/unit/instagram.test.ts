import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Post } from '../../src/domain/models.js';
import { UserError } from '../../src/lib/errors.js';
import { WaitError } from '../../src/lib/request-gate.js';
import {
  type IgPost,
  instagramDetails,
  instagramFiles,
  instagramMarker,
  instagramPost,
  instagramUser,
  instagramUsername,
} from '../../src/sources/instagram/instagram-mapper.js';
import { InstagramProvider } from '../../src/sources/instagram/instagram-provider.js';

const TAKEN = 1_798_000_000;
const photo = (name: string) => ({
  media_type: 1,
  image_versions2: { candidates: [{ url: `https://cdn.test/${name}.jpg?oh=1` }] },
});
const video = (name: string) => ({
  media_type: 2,
  image_versions2: { candidates: [{ url: `https://cdn.test/${name}-cover.jpg` }] },
  video_versions: [{ url: `https://cdn.test/${name}.mp4?oh=1` }],
});
const post = (pk: string, fields: Partial<IgPost> = {}): IgPost => ({
  code: `C${pk}`,
  taken_at: TAKEN,
  ...photo(pk),
  ...fields,
});
const node = (pk: string, text = `post ${pk}`) => ({ pk, code: `C${pk}`, caption: { text } });
const carousel = post('9', {
  media_type: 8,
  carousel_media: [photo('a'), video('b'), { media_type: 99 }, photo('d')],
});

const script = (value: unknown) =>
  `<script type="application/json" data-sjs>${JSON.stringify(value)}</script>`;
const json = (data: unknown) => Response.json({ data });
const profile = (user: object) =>
  new Response(script({ xig_user_by_username: user }), {
    headers: { 'content-type': 'text/html' },
  });

describe('instagram username', () => {
  it.each([
    ['@nasa', 'nasa'],
    ['Nasa.Space_1', 'nasa.space_1'],
    ['https://www.instagram.com/nasa/', 'nasa'],
    ['instagram.com/nasa/reels/?hl=en', 'nasa'],
    ['http://m.instagram.com/nasa', 'nasa'],
  ])('parses %s', (input, expected) => {
    expect(instagramUsername(input)).toBe(expected);
  });

  it.each([
    'https://www.instagram.com/p/DhQo1NFjCwr/',
    'https://www.instagram.com/reel/DhQo1NFjCwr/',
    'https://www.instagram.com/stories/nasa/1/',
    'https://www.instagram.com/',
    'www.instagram.com',
    'example.com/nasa',
    'https://example.com/nasa',
    'a b',
    '..',
    'instagram.com/../',
    '',
  ])('rejects %s', (input) => {
    expect(() => instagramUsername(input)).toThrow(UserError);
  });
});

describe('instagram posts', () => {
  it('maps every photo and video of a carousel, keeping their numbers', () => {
    const mapped = instagramPost(
      node('9', ' see https://example.com/a. '),
      instagramDetails(carousel),
    );
    const url = 'https://www.instagram.com/p/C9/';
    const item = (contentType: string, index: number) => ({
      contentType,
      url: `${url}?img_index=${index}`,
      thumbnailUrl: `${url}media/?size=m`,
      source: { kind: 'instagram', uri: `${url}?img_index=${index}` },
    });
    expect(mapped).toEqual({
      externalId: '9',
      publishedAt: new Date(TAKEN * 1000),
      text: 'see https://example.com/a.',
      url,
      links: ['https://example.com/a'],
      media: [item('image', 1), item('video', 2), item('image', 4)],
    });
  });

  it('names the file of each item by its stored identity', () => {
    const url = 'instagram:https://www.instagram.com/p';
    expect([...instagramFiles(carousel)]).toEqual([
      [`${url}/C9/?img_index=1`, { kind: 'http', uri: 'https://cdn.test/a.jpg?oh=1' }],
      [`${url}/C9/?img_index=2`, { kind: 'http', uri: 'https://cdn.test/b.mp4?oh=1' }],
      [`${url}/C9/?img_index=4`, { kind: 'http', uri: 'https://cdn.test/d.jpg?oh=1' }],
    ]);
    expect([...instagramFiles(post('5', video('v')))]).toEqual([
      [`${url}/C5/`, { kind: 'http', uri: 'https://cdn.test/v.mp4?oh=1' }],
    ]);
  });

  it('maps a post without a caption', () => {
    expect(
      instagramPost({ pk: '1', code: 'C1', caption: null }, instagramDetails(post('1'))),
    ).toMatchObject({ text: '', links: [] });
  });

  it('changes its marker when a post appears below pinned ones', () => {
    const before = instagramMarker([node('1'), node('8'), node('7')]);
    expect(instagramMarker([node('1', 'edited'), node('8'), node('7')])).toBe(before);
    expect(instagramMarker([node('1'), node('9'), node('8')])).not.toBe(before);
  });

  it('merges the account data a page embeds and ignores the rest', () => {
    const html = [
      script({ a: [{ xig_user_by_username: { pk: '5', username: 'nasa', full_name: 'NASA' } }] }),
      '<script nonce="n" type="application/json">{"xig_user_by_username": broken</script>',
      script({ b: { xig_user_by_username: { id: '178', pk: '5', full_name: null } } }),
    ].join('\n');
    expect(instagramUser(html)).toEqual({
      pk: '5',
      username: 'nasa',
      full_name: 'NASA',
      id: '178',
    });
    expect(instagramUser('<html></html>')).toBeNull();
  });
});

describe('InstagramProvider', () => {
  const channel = { externalId: '178', handle: '@nasa', url: 'https://www.instagram.com/nasa/' };
  let posts: Map<string, IgPost | 'gated' | null>;
  let listed: string[];
  let next: string | null;
  let requests: { variables: Record<string, unknown>; body: URLSearchParams; headers: Headers }[];
  const fetch = vi.fn<typeof globalThis.fetch>();

  const answer = (_url: unknown, init?: RequestInit) => {
    const body = init!.body as URLSearchParams;
    const variables = JSON.parse(body.get('variables')!) as Record<string, unknown>;
    requests.push({ variables, body, headers: new Headers(init!.headers) });
    if ('media_id' in variables) {
      const found = posts.get(variables.media_id as string);
      if (found === 'gated') return json({ xig_polaris_media: { if_not_gated_logged_out: null } });
      return json({ xig_polaris_media: found ? { if_not_gated_logged_out: found } : null });
    }
    return json({
      node: {
        polaris_ordered_timeline_connection: {
          edges: listed.map((pk) => ({ node: node(pk) })),
          page_info: { has_next_page: next !== null, end_cursor: next ?? 'end' },
        },
      },
    });
  };
  const lookups = () => requests.flatMap(({ variables }) => variables.media_id ?? []);

  beforeEach(() => {
    listed = ['1', '9', '8', '7', '6'];
    posts = new Map(listed.map((pk) => [pk, post(pk)]));
    next = 'older';
    requests = [];
    fetch.mockReset().mockImplementation(async (url, init) => answer(url, init));
    vi.stubGlobal('fetch', fetch);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('lists posts in timeline order and looks each up only once', async () => {
    const provider = new InstagramProvider();
    const page = await provider.fetchPage(channel, null, 60);
    expect(page.posts.map((item) => item.externalId)).toEqual(listed);
    expect(page).toMatchObject({ boundary: ['7', '6'], nextCursor: 'older' });
    expect(requests[0]!.variables).toMatchObject({ id: '178', first: 20, after: null });
    expect(requests[0]!.headers.get('x-fb-lsd')).toBe(requests[0]!.body.get('lsd'));
    expect(lookups().toSorted()).toEqual(['1', '6', '7', '8', '9']);

    requests = [];
    listed = ['1', '10', '9', '8', '7'];
    posts.set('10', post('10'));
    await provider.fetchPage(channel, null, 20);
    expect(lookups()).toEqual(['10']);
  });

  it('never takes a pinned post for the end of the new ones', async () => {
    listed = ['1', '2', '3'];
    posts = new Map(listed.map((pk) => [pk, post(pk)]));
    const provider = new InstagramProvider();
    expect((await provider.fetchPage(channel, null, 20)).boundary).toEqual([]);
    expect((await provider.fetchPage(channel, 'c', 20)).boundary).toEqual(listed);
  });

  it('ends the history on the last page', async () => {
    const provider = new InstagramProvider();
    next = null;
    expect((await provider.fetchPage(channel, 'c', 20)).nextCursor).toBeNull();
    next = '';
    expect((await provider.fetchPage(channel, 'c', 20)).nextCursor).toBeNull();
    next = 'older';
    listed = [];
    expect((await provider.fetchPage(channel, 'c', 20)).nextCursor).toBeNull();
  });

  it('skips posts shown only to logged-in people, even a whole page of them', async () => {
    posts.set('8', 'gated');
    const provider = new InstagramProvider();
    const page = await provider.fetchPage(channel, null, 20);
    expect(page.posts.map((item) => item.externalId)).toEqual(['1', '9', '7', '6']);

    listed = ['20', '21'];
    posts = new Map([
      ['20', 'gated'],
      ['21', 'gated'],
    ]);
    expect(await provider.fetchPage(channel, 'c', 20)).toMatchObject({
      posts: [],
      nextCursor: 'older',
    });
  });

  it('fails a page whose posts are all missing or incomplete instead of losing them', async () => {
    const provider = new InstagramProvider();
    const answers: [IgPost | null, RegExp][] = [
      [null, /none of them/],
      [post('20', { taken_at: undefined }), /post’s time/],
      [post('20', { media_type: 8 }), /carousel’s items/],
      [post('20', { media_type: 8, carousel_media: [] }), /carousel’s items/],
    ];
    listed = ['20'];
    for (const [broken, message] of answers) {
      posts.set('20', broken);
      await expect(provider.fetchPage(channel, null, 20)).rejects.toThrow(message);
    }
    // Nothing incomplete was kept.
    posts.set('20', carousel);
    expect((await provider.fetchPage(channel, null, 20)).posts[0]!.media).toHaveLength(3);
  });

  it('keeps what it looked up when a page fails, and fails the page', async () => {
    const provider = new InstagramProvider();
    fetch.mockImplementation(async (url, init) => {
      const body = init!.body as URLSearchParams;
      if (body.get('variables')!.includes('"media_id":"6"'))
        return new Response('oops', { status: 500 });
      return answer(url, init);
    });
    await expect(provider.fetchPage(channel, null, 20)).rejects.toMatchObject({ status: 500 });
    fetch.mockImplementation(async (url, init) => answer(url, init));
    requests = [];
    await provider.fetchPage(channel, null, 20);
    expect(lookups()).toContain('6');
    expect(lookups().length).toBeLessThan(5);
  });

  it('asks for nothing more once a lookup failed', async () => {
    listed = Array.from({ length: 20 }, (_, i) => String(i));
    posts = new Map(listed.map((pk) => [pk, post(pk)]));
    fetch.mockImplementation(async (url, init) =>
      String(init!.body).includes('%22media_id%22%3A%220%22')
        ? new Response('oops', { status: 500 })
        : answer(url, init),
    );
    await expect(new InstagramProvider().fetchPage(channel, null, 20)).rejects.toMatchObject({
      status: 500,
    });
    const sent = fetch.mock.calls.length;
    expect(sent).toBeLessThan(12);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fetch).toHaveBeenCalledTimes(sent);
  });

  it('checks for new posts without looking any up, leaving out a failed account', async () => {
    const provider = new InstagramProvider();
    fetch.mockImplementation(async (url, init) =>
      String(init!.body).includes('gone')
        ? json({ node: { polaris_ordered_timeline_connection: null } })
        : answer(url, init),
    );
    const markers = await provider.latestMarkers([channel, { ...channel, externalId: 'gone' }]);
    expect([...markers]).toEqual([['178', instagramMarker(listed.map((pk) => node(pk)))]]);
    expect(lookups()).toEqual([]);
  });

  it('pauses every request once Instagram refuses one', async () => {
    for (const refusal of [
      () => new Response('{"message":"Please wait a few minutes"}', { status: 401 }),
      () => new Response('<html>', { headers: { 'content-type': 'text/html; charset=utf-8' } }),
    ]) {
      const provider = new InstagramProvider();
      fetch.mockReset().mockImplementation(async () => refusal());
      await expect(provider.fetchPage(channel, null, 20)).rejects.toThrow(/asked to wait/);
      await expect(provider.resolve('nasa')).rejects.toThrow(/asked to wait/);
      expect(fetch).toHaveBeenCalledTimes(1);
    }
  });

  it('pauses for as long as Instagram asks', async () => {
    const headers = { 'retry-after': '7200' };
    fetch.mockImplementation(async () => new Response('', { status: 429, headers }));
    const error = await new InstagramProvider().fetchPage(channel, null, 20).catch((e) => e);
    expect(error).toBeInstanceOf(WaitError);
    expect(error.until - Date.now()).toBeGreaterThan(7_100_000);
  });

  it('takes a broken server for what it is', async () => {
    const headers = { 'content-type': 'text/html' };
    fetch.mockImplementation(async () => new Response('<html>', { status: 503, headers }));
    await expect(new InstagramProvider().fetchPage(channel, null, 20)).rejects.toMatchObject({
      status: 503,
    });
  });

  it('reports a retired query without pausing', async () => {
    fetch.mockImplementation(async () =>
      Response.json({ errors: [{ message: 'The GraphQL document with ID 1 was not found.' }] }),
    );
    const provider = new InstagramProvider();
    await expect(provider.fetchPage(channel, null, 20)).rejects.toThrow(/was not found/);
    await expect(provider.fetchPage(channel, null, 20)).rejects.toThrow(/was not found/);
  });

  it('looks up fresh links for the stored media', async () => {
    posts.set('9', carousel);
    const provider = new InstagramProvider();
    const stored = { externalId: '9', media: instagramDetails(carousel).media } as unknown as Post;
    expect(await provider.refreshMedia(channel, stored)).toEqual(instagramFiles(carousel));

    posts.set('9', { ...carousel, carousel_media: [photo('a')] });
    await expect(provider.refreshMedia(channel, stored)).rejects.toThrow(/no file for some/);
    posts.set('9', null);
    await expect(provider.refreshMedia(channel, stored)).rejects.toThrow(/no longer public/);
  });

  describe('resolve', () => {
    it('names the account by the id that survives a rename', async () => {
      fetch.mockResolvedValue(profile({ id: '178', username: 'nasa', full_name: 'NASA' }));
      await expect(new InstagramProvider().resolve('@NASA')).resolves.toEqual({
        externalId: '178',
        handle: '@nasa',
        title: 'NASA',
        url: 'https://www.instagram.com/nasa/',
      });
      expect(fetch.mock.calls[0]![0]).toBe('https://www.instagram.com/nasa/');
    });

    it('fetches the picture, but not of an account that took over the name', async () => {
      const provider = new InstagramProvider();
      const picture = { username: 'nasa', profile_pic_url: 'https://cdn.test/me.jpg?oe=1' };
      fetch.mockResolvedValueOnce(profile({ ...picture, id: '178' }));
      fetch.mockResolvedValueOnce(
        new Response(new Uint8Array([7]), { headers: { 'content-type': 'image/jpeg' } }),
      );
      const image = await provider.avatarImage(channel);
      expect(image).toEqual({ contentType: 'image/jpeg', data: new Uint8Array([7]) });
      expect(fetch.mock.calls.map(([url]) => url)).toEqual([
        'https://www.instagram.com/nasa/',
        'https://cdn.test/me.jpg?oe=1',
      ]);
      fetch.mockReset().mockResolvedValueOnce(profile({ ...picture, id: '999' }));
      expect(await provider.avatarImage(channel)).toBeNull();
      expect(fetch).toHaveBeenCalledTimes(1);
    });

    it('explains private and missing accounts', async () => {
      const provider = new InstagramProvider();
      fetch.mockResolvedValueOnce(profile({ id: '178', username: 'nasa', is_private: true }));
      await expect(provider.resolve('nasa')).rejects.toThrow(/Private Instagram accounts/);
      fetch.mockResolvedValueOnce(new Response('<html></html>'));
      await expect(provider.resolve('nasa')).rejects.toThrow(/not found or not public/);
      fetch.mockResolvedValueOnce(new Response('<html></html>', { status: 404 }));
      await expect(provider.resolve('nasa')).rejects.toThrow(/not found or not public/);
    });

    it('takes a redirect to the login page as a refusal', async () => {
      for (const path of ['accounts/login', 'challenge']) {
        const login = profile({});
        Object.defineProperty(login, 'url', { value: `https://www.instagram.com/${path}/` });
        fetch.mockResolvedValue(login);
        await expect(new InstagramProvider().resolve('nasa')).rejects.toThrow(/asked to wait/);
      }
    });
  });
});
