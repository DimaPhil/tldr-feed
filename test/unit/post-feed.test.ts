import { describe, expect, it, vi } from 'vitest';
import type { ChannelService } from '../../src/channels/channel-service.js';
import { PostFeed } from '../../src/channels/post-feed.js';
import type { ChannelsRepo } from '../../src/db/channels-repo.js';
import type { PostsRepo } from '../../src/db/posts-repo.js';
import type { Channel } from '../../src/domain/models.js';

const channel = { id: 1, historyExhausted: false } as Channel;

function setup(loadHistory: () => Promise<void>) {
  const posts = { page: vi.fn(async () => []) };
  const channels = { get: vi.fn(async () => channel) };
  const service = { loadHistory: vi.fn(loadHistory) };
  const feed = new PostFeed(
    posts as unknown as PostsRepo,
    channels as unknown as ChannelsRepo,
    service as unknown as ChannelService,
  );
  return { feed, service };
}

describe('PostFeed', () => {
  it('waits for Load more before scanning history for a sparse topic', async () => {
    const { feed, service } = setup(async () => {});
    const { next } = await feed.page(channel, null, { topicId: 7 });
    expect(service.loadHistory).not.toHaveBeenCalled();
    expect(next).toBe('');
    await feed.page(channel, next, { topicId: 7 });
    expect(service.loadHistory).toHaveBeenCalledTimes(3);
  });

  it('keeps paging when source pages held nothing to show', async () => {
    const { feed, service } = setup(async () => {});
    const page = await feed.page(channel, '2026-01-01T00:00:00.000Z_5');
    expect(service.loadHistory).toHaveBeenCalledTimes(3);
    expect(page).toEqual({ posts: [], next: '2026-01-01T00:00:00.000Z_5' });
  });

  it('leaves the source alone when asked for stored posts only', async () => {
    const { feed, service } = setup(async () => {});
    const page = await feed.page(channel, null, {}, { storedOnly: true });
    expect(service.loadHistory).not.toHaveBeenCalled();
    // Older posts can still be loaded.
    expect(page).toEqual({ posts: [], next: '' });
  });

  it('returns the source error with a cursor to retry from', async () => {
    const { feed } = setup(async () => {
      throw new Error('cursor expired');
    });
    expect(await feed.page(channel, null)).toEqual({
      posts: [],
      next: '',
      error: 'cursor expired',
    });
  });
});
