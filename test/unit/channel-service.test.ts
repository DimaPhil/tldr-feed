import { describe, expect, it, vi } from 'vitest';
import type { AvatarService } from '../../src/channels/avatar-service.js';
import { ChannelService, MAX_SYNC_PAGES } from '../../src/channels/channel-service.js';
import type { ChannelsRepo } from '../../src/db/channels-repo.js';
import type { PostsRepo } from '../../src/db/posts-repo.js';
import type { Channel, FetchedPost } from '../../src/domain/models.js';
import { WaitError } from '../../src/lib/request-gate.js';
import type { PostPage, SourceProvider } from '../../src/sources/source-provider.js';
import type { SourceRegistry } from '../../src/sources/source-registry.js';

const resolved = {
  externalId: 'UC1',
  handle: '@demo',
  title: 'Demo',
  url: 'https://example.test/demo',
  avatarUrl: 'https://img.test/demo.jpg',
};

const post = (externalId: string) =>
  ({ externalId, text: '', media: [] }) as unknown as FetchedPost;
/** Posts with ids from `newest` down to `oldest`, newest first. */
const page = (newest: string, oldest: string) =>
  Array.from({ length: Number(newest) - Number(oldest) + 1 }, (_, i) =>
    post(String(Number(newest) - i)),
  );

const at = (day: number) => new Date(Date.UTC(2026, 0, day));

function setup() {
  let clock = 0;
  const posts = Array.from({ length: 20 }, (_, i) => ({ externalId: String(i) }) as FetchedPost);
  const provider = {
    id: 'youtube',
    resolve: vi.fn(async () => resolved),
    fetchPage: vi.fn(async (): Promise<PostPage> => ({ posts, nextCursor: 'older' })),
  };
  const channels = {
    findByExternalId: vi.fn(async (): Promise<Channel | null> => null),
    create: vi.fn(
      async (input: object) => ({ id: 1, historyReach: null, ...input }) as unknown as Channel,
    ),
    setHistoryCursor: vi.fn(async () => {}),
    setIdentity: vi.fn(async (id: number, identity: object) => ({ id, ...identity }) as Channel),
    markChecked: vi.fn(async () => {}),
    markSynced: vi.fn(async () => {}),
  };
  const known = new Set<string>();
  const stored = {
    insertMany: vi.fn(async (_id: number, _posts: FetchedPost[]) => ({
      inserted: [],
      changed: [],
    })),
    hasAny: vi.fn(async (_id: number, ids: string[]) => ids.some((id) => known.has(id))),
  };
  const avatars = { refresh: vi.fn(async () => {}) };
  const service = new ChannelService(
    { get: () => provider as unknown as SourceProvider } as unknown as SourceRegistry,
    channels as unknown as ChannelsRepo,
    stored as unknown as PostsRepo,
    avatars as unknown as AvatarService,
    () => clock,
  );
  return {
    service,
    provider,
    channels,
    stored,
    known,
    avatars,
    tick: (ms: number) => (clock += ms),
  };
}

describe('ChannelService', () => {
  it('adds a previewed channel without calling the source again', async () => {
    const { service, provider, channels, stored, avatars } = setup();
    const preview = await service.preview('youtube', ' @demo ');
    expect(preview.posts).toHaveLength(10);

    await service.add('youtube', '@demo');
    expect(provider.resolve).toHaveBeenCalledTimes(1);
    expect(provider.fetchPage).toHaveBeenCalledTimes(1);
    // The whole first feed page is stored, so opening the channel needs no source call.
    expect((stored.insertMany.mock.calls[0] as unknown[])[1]).toHaveLength(20);
    expect(channels.create).toHaveBeenCalledWith(
      expect.not.objectContaining({ avatarUrl: expect.anything() }),
    );
    expect(avatars.refresh).toHaveBeenCalledWith(expect.anything(), resolved.avatarUrl);
  });

  it('refetches when the preview is stale or was already used', async () => {
    const { service, provider, tick } = setup();
    await service.preview('youtube', '@demo');
    tick(11 * 60_000);
    await service.add('youtube', '@demo');
    expect(provider.fetchPage).toHaveBeenCalledTimes(2);

    await service.add('youtube', '@demo');
    expect(provider.fetchPage).toHaveBeenCalledTimes(3);
  });

  it('reads several feed pages of history per source call', async () => {
    const { service, provider, channels } = setup();
    const channel = {
      id: 1,
      provider: 'youtube',
      historyCursor: 'c1',
      historyReach: null,
    } as Channel;
    await service.loadHistory(channel);
    expect(provider.fetchPage).toHaveBeenCalledWith(channel, 'c1', 60);
    expect(channels.setHistoryCursor).toHaveBeenCalledWith(1, 'older', null);
  });

  it('advances history only once the first page is stored', async () => {
    const { service, channels, stored } = setup();
    stored.insertMany.mockRejectedValueOnce(new Error('connection reset'));
    await expect(service.add('youtube', '@demo')).rejects.toThrow('connection reset');
    expect(channels.setHistoryCursor).not.toHaveBeenCalled();
    await service.add('youtube', '@other');
    expect(channels.setHistoryCursor).toHaveBeenCalledWith(1, 'older', null);
  });

  it('returns the channel a concurrent add created', async () => {
    const { service, channels } = setup();
    const winner = { id: 5 } as Channel;
    channels.create.mockRejectedValueOnce(Object.assign(new Error('duplicate'), { code: '23505' }));
    channels.findByExternalId.mockResolvedValueOnce(null).mockResolvedValueOnce(winner);
    await expect(service.add('youtube', '@demo')).resolves.toBe(winner);
  });

  it('follows a renamed account instead of keeping the stale handle', async () => {
    const { service, channels } = setup();
    channels.findByExternalId.mockResolvedValue({
      id: 3,
      ...resolved,
      handle: '@old',
    } as unknown as Channel);
    const preview = await service.preview('youtube', '@demo');
    expect(channels.setIdentity).toHaveBeenCalledWith(3, {
      handle: '@demo',
      title: 'Demo',
      url: resolved.url,
    });
    expect(preview.existing).toMatchObject({ id: 3, handle: '@demo' });
  });

  it('stores nothing from a sync whose later page fails, so no gap is left', async () => {
    const { service, provider, stored } = setup();
    provider.fetchPage
      .mockResolvedValueOnce({ posts: page('30', '11'), nextCursor: 'c1' })
      .mockRejectedValueOnce(new Error('429 Too Many Requests'));
    const channel = { id: 1, provider: 'youtube', lastError: null } as Channel;
    await expect(service.syncLatest(channel)).rejects.toThrow('429');
    expect(stored.insertMany).not.toHaveBeenCalled();
  });

  it('pages past a known pinned post until the oldest post on a page is known', async () => {
    const { service, provider, stored, known, channels } = setup();
    known.add('pinned').add('10');
    provider.fetchPage
      .mockResolvedValueOnce({ posts: [post('pinned'), ...page('30', '21')], nextCursor: 'c1' })
      .mockResolvedValueOnce({ posts: page('20', '10'), nextCursor: 'c2' });
    const channel = { id: 1, provider: 'youtube', lastError: null } as Channel;
    await service.syncLatest(channel, 'm9');
    expect(provider.fetchPage).toHaveBeenCalledTimes(2);
    expect(stored.insertMany.mock.calls[0]![1]).toHaveLength(22);
    expect(channels.markSynced).toHaveBeenCalledWith(1, 'm9', null);
  });

  it('follows the cursor when a page offers no trustworthy boundary', async () => {
    const { service, provider, known } = setup();
    known.add('pinned').add('7');
    provider.fetchPage
      .mockResolvedValueOnce({ posts: [post('pinned')], boundary: [], nextCursor: 'c1' })
      .mockResolvedValueOnce({ posts: page('8', '7'), nextCursor: 'c2' });
    await service.syncLatest({ id: 1, provider: 'youtube', lastError: null } as Channel);
    expect(provider.fetchPage).toHaveBeenCalledTimes(2);
  });

  it('ends a sync at any known boundary post, so a deleted post starts no walk back', async () => {
    const { service, provider, known } = setup();
    for (const { externalId } of page('30', '12')) known.add(externalId);
    const posts = page('29', '11');
    const boundary = posts.map(({ externalId }) => externalId);
    provider.fetchPage.mockResolvedValue({ posts, boundary, nextCursor: 'c1' });
    await service.syncLatest({ id: 1, provider: 'youtube', lastError: null } as Channel);
    expect(provider.fetchPage).toHaveBeenCalledTimes(1);
  });

  it('records how far the history reaches, whatever a pinned post’s age', async () => {
    const { service, provider, channels } = setup();
    const dated = (id: string, day: number) => ({ ...post(id), publishedAt: at(day) });
    const posts = [dated('pinned', 1), dated('30', 30), dated('29', 29)];
    provider.fetchPage.mockResolvedValue({ posts, boundary: ['30', '29'], nextCursor: 'c1' });
    await service.add('youtube', '@demo');
    expect(channels.setHistoryCursor).toHaveBeenLastCalledWith(1, 'c1', at(29));

    // A page that says nothing about the order keeps what is known.
    const channel = { id: 1, provider: 'youtube', historyCursor: 'c1', historyReach: at(20) };
    provider.fetchPage.mockResolvedValue({ posts: [], boundary: [], nextCursor: 'c2' });
    await service.loadHistory(channel as Channel);
    expect(channels.setHistoryCursor).toHaveBeenLastCalledWith(1, 'c2', at(20));
  });

  it('passes on a pause that a later page of a sync ran into', async () => {
    const { service, provider } = setup();
    const pause = new WaitError('Source', 1);
    provider.fetchPage.mockResolvedValueOnce({ posts: page('9', '5'), nextCursor: 'p2' });
    provider.fetchPage.mockRejectedValueOnce(pause);
    const channel = { id: 1, provider: 'youtube', lastError: null } as Channel;
    await expect(service.syncLatest(channel)).rejects.toBe(pause);
  });

  it('flags a sync that hit the page limit before reaching stored posts', async () => {
    const { service, provider, channels } = setup();
    let n = 10_000;
    provider.fetchPage.mockImplementation(async () => ({
      posts: page(String(n--), String(n--)),
      nextCursor: 'more',
    }));
    await service.syncLatest({ id: 1, provider: 'youtube', lastError: null } as Channel);
    expect(provider.fetchPage).toHaveBeenCalledTimes(MAX_SYNC_PAGES);
    expect(channels.markSynced).toHaveBeenCalledWith(
      1,
      null,
      expect.stringContaining('older ones were skipped'),
    );
  });

  it('records a sync error only when it differs from the stored one', async () => {
    const { service, provider, channels } = setup();
    provider.fetchPage.mockRejectedValue(new Error('gone'));
    const channel = { id: 1, provider: 'youtube', lastError: null } as Channel;
    await expect(service.syncLatest(channel)).rejects.toThrow('gone');
    await expect(service.syncLatest({ ...channel, lastError: 'gone' })).rejects.toThrow('gone');
    expect(channels.markChecked).toHaveBeenCalledTimes(1);
    expect(channels.markChecked).toHaveBeenCalledWith(1, 'gone');
  });
});
