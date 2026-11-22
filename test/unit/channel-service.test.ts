import { describe, expect, it, vi } from 'vitest';
import type { AvatarService } from '../../src/channels/avatar-service.js';
import { ChannelService } from '../../src/channels/channel-service.js';
import type { ChannelsRepo } from '../../src/db/channels-repo.js';
import type { PostsRepo } from '../../src/db/posts-repo.js';
import type { Channel, FetchedPost } from '../../src/domain/models.js';
import type { SourceProvider } from '../../src/sources/source-provider.js';
import type { SourceRegistry } from '../../src/sources/source-registry.js';

const resolved = {
  externalId: 'UC1',
  handle: '@demo',
  title: 'Demo',
  url: 'https://example.test/demo',
  avatarUrl: 'https://img.test/demo.jpg',
};

function setup() {
  let clock = 0;
  const posts = Array.from({ length: 20 }, (_, i) => ({ externalId: String(i) }) as FetchedPost);
  const provider = {
    id: 'youtube',
    resolve: vi.fn(async () => resolved),
    fetchPage: vi.fn(async () => ({ posts, nextCursor: 'older' })),
  };
  const channels = {
    findByExternalId: vi.fn(async () => null),
    create: vi.fn(async (input: object) => ({ id: 1, ...input }) as unknown as Channel),
    markChecked: vi.fn(async () => {}),
  };
  const stored = { insertMany: vi.fn(async () => []) };
  const avatars = { refresh: vi.fn(async () => {}) };
  const service = new ChannelService(
    { get: () => provider as unknown as SourceProvider } as unknown as SourceRegistry,
    channels as unknown as ChannelsRepo,
    stored as unknown as PostsRepo,
    avatars as unknown as AvatarService,
    () => clock,
  );
  return { service, provider, channels, stored, avatars, tick: (ms: number) => (clock += ms) };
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
