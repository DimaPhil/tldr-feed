import { describe, expect, it, vi } from 'vitest';
import type { AvatarService } from '../../src/channels/avatar-service.js';
import { ChannelService } from '../../src/channels/channel-service.js';
import type { ChannelsRepo, NewChannel } from '../../src/db/channels-repo.js';
import type { PostsRepo } from '../../src/db/posts-repo.js';
import type { Channel, FetchedPost } from '../../src/domain/models.js';
import { UserError } from '../../src/lib/errors.js';
import { SourceRegistry } from '../../src/sources/source-registry.js';
import { webPost } from '../../src/sources/web/web-mapper.js';
import { WebProvider } from '../../src/sources/web/web-provider.js';

const NOW = new Date('2026-12-17T10:00:00Z');

describe('webPost', () => {
  it('stores a page as one http media item keyed by its link', () => {
    const url = 'https://accent-reduction-school.com/speech-challange-day1';
    expect(webPost(`  ${url}#intro `, NOW)).toEqual({
      externalId: url,
      publishedAt: NOW,
      text: '',
      url,
      links: [url],
      media: [{ contentType: 'video', url, source: { kind: 'http', uri: url } }],
    });
  });

  it('takes a bare host as https and keeps the query', () => {
    const post = webPost('example.com/talk?id=7', NOW);
    expect(post.url).toBe('https://example.com/talk?id=7');
    expect(post.media[0]!.source).toEqual({ kind: 'http', uri: 'https://example.com/talk?id=7' });
  });

  it.each([
    ['https://cdn.example.com/a/episode.MP3?sig=1', 'audio'],
    ['https://cdn.example.com/a/cover.webp', 'image'],
    ['https://cdn.example.com/a/clip.mp4', 'video'],
    ['https://cdn.example.com/a/stream.m3u8', 'video'],
  ] as const)('reads %s as %s', (link, type) => {
    expect(webPost(link, NOW).media[0]!.contentType).toBe(type);
  });

  it.each([
    'https://www.youtube.com/watch?v=a-b_Cd01234&t=30s',
    'https://youtu.be/a-b_Cd01234?si=x',
    'https://m.youtube.com/shorts/a-b_Cd01234',
    'youtube.com/live/a-b_Cd01234',
  ])('keeps the YouTube source of %s', (link) => {
    const watch = 'https://www.youtube.com/watch?v=a-b_Cd01234';
    const post = webPost(link, NOW);
    expect(post).toMatchObject({ externalId: 'a-b_Cd01234', url: watch });
    expect(post.media[0]).toMatchObject({
      contentType: 'video',
      thumbnailUrl: 'https://i.ytimg.com/vi/a-b_Cd01234/mqdefault.jpg',
      source: { kind: 'youtube', uri: watch },
    });
  });

  it('treats other YouTube pages as plain pages', () => {
    const link = 'https://www.youtube.com/@demo/videos';
    expect(webPost(link, NOW).media[0]!.source).toEqual({ kind: 'http', uri: link });
  });

  it.each([
    ['', 'Enter a link'],
    ['ftp://example.com/a.mp4', 'Only http and https links can be saved'],
    ['javascript:alert(1)', 'Only http and https links can be saved'],
    ['https://intranet/video', 'Not a public link'],
    ['https://user:pw@example.com/v', 'Links with credentials are not saved'],
    ['https://exa mple.com', 'Not a valid link'],
  ])('refuses %j', (input, message) => {
    expect(() => webPost(input, NOW)).toThrow(new UserError(message));
  });
});

function setup(existing: Channel[] = []) {
  const rows = [...existing];
  let nextId = 100;
  const channels = {
    list: vi.fn(async () => rows),
    get: vi.fn(async (id: number) => rows.find((row) => row.id === id) ?? null),
    findByExternalId: vi.fn(
      async (provider: string, externalId: string) =>
        rows.find((row) => row.provider === provider && row.externalId === externalId) ?? null,
    ),
    create: vi.fn(async (input: NewChannel) => {
      const row = { id: nextId++, ...input } as unknown as Channel;
      rows.push(row);
      return row;
    }),
    setIdentity: vi.fn(async (id: number, identity: object) => ({
      ...rows.find((row) => row.id === id)!,
      ...identity,
    })),
  };
  const stored = new Map<string, number>();
  const posts = {
    insertMany: vi.fn(async (channelId: number, batch: FetchedPost[]) => {
      const key = `${channelId} ${batch[0]!.externalId}`;
      if (stored.has(key)) return { inserted: [], changed: [] };
      stored.set(key, stored.size + 1);
      return { inserted: [{ id: stored.size }], changed: [] };
    }),
    idOf: vi.fn(
      async (channelId: number, externalId: string) =>
        stored.get(`${channelId} ${externalId}`) ?? null,
    ),
  };
  const service = new ChannelService(
    new SourceRegistry([new WebProvider(() => NOW)]),
    channels as unknown as ChannelsRepo,
    posts as unknown as PostsRepo,
    {} as AvatarService,
  );
  return { service, channels, posts, rows };
}

const collection = (id: number, externalId: string, title: string) =>
  ({ id, provider: 'web', externalId, title, handle: '', url: '' }) as Channel;

describe('ChannelService links', () => {
  const link = 'https://accent-reduction-school.com/speech-challange-day1';

  it('creates Unsorted on the first link saved without a collection, then reuses it', async () => {
    const { service, channels } = setup();
    const first = await service.saveLink(link, 'unsorted');
    expect(first).toMatchObject({ postId: 1, added: true });
    expect(channels.create).toHaveBeenCalledWith({
      provider: 'web',
      externalId: 'unsorted',
      handle: '',
      title: 'Unsorted',
      url: '',
      sectionId: null,
      historyExhausted: true,
    });
    const again = await service.saveLink(`${link}#t=10`, 'unsorted');
    expect(again).toEqual({ collection: first.collection, postId: 1, added: false });
    expect(channels.create).toHaveBeenCalledTimes(1);
  });

  it('creates a named collection in a section', async () => {
    const { service } = setup();
    const { collection: created } = await service.saveLink(link, {
      newCollection: '  Accent   course ',
      sectionId: 4,
    });
    expect(created).toMatchObject({ provider: 'web', title: 'Accent course', sectionId: 4 });
    expect(created.externalId).toMatch(/^collection-[\da-f-]{36}$/);
  });

  it('checks the link before creating a collection', async () => {
    const { service, channels } = setup();
    await expect(service.saveLink('nope', { newCollection: 'A', sectionId: null })).rejects.toThrow(
      'Not a public link',
    );
    await expect(service.saveLink(link, { newCollection: ' ', sectionId: null })).rejects.toThrow(
      'Name the collection',
    );
    expect(channels.create).not.toHaveBeenCalled();
  });

  it('saves only into collections', async () => {
    const telegram = { id: 7, provider: 'telegram', externalId: 'c', title: 'News' } as Channel;
    const { service } = setup([telegram, collection(8, 'collection-a', 'Course')]);
    await expect(service.saveLink(link, { collectionId: 7 })).rejects.toThrow(
      'Collection not found',
    );
    await expect(service.saveLink(link, { collectionId: 8 })).resolves.toMatchObject({
      collection: { id: 8 },
      added: true,
    });
  });

  it('offers the named collections, not Unsorted or channels', async () => {
    const { service } = setup([
      collection(1, 'unsorted', 'Unsorted'),
      collection(2, 'collection-a', 'Course'),
      { id: 3, provider: 'x', externalId: 'x', title: 'X' } as Channel,
    ]);
    const preview = await service.previewLink(link);
    expect(preview.post.url).toBe(link);
    expect(preview.collections.map((row) => row.id)).toEqual([2]);
  });

  it('renames only collections', async () => {
    const { service } = setup([collection(2, 'collection-a', 'Course')]);
    await expect(service.renameCollection(2, ' Course 2 ')).resolves.toMatchObject({
      title: 'Course 2',
    });
    await expect(service.renameCollection(3, 'x')).rejects.toThrow('Collection not found');
  });
});
