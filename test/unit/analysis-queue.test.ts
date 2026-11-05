import { describe, expect, it, vi } from 'vitest';
import { AnalysisQueue } from '../../src/analysis/analysis-queue.js';
import type { PostsRepo } from '../../src/db/posts-repo.js';
import type { Post } from '../../src/domain/models.js';

function fakePosts() {
  const queued: number[] = [];
  return {
    queued,
    enqueue: vi.fn(async (id: number) => void queued.push(id)),
    requeueStale: vi.fn(async () => 0),
    claimNext: vi.fn(async () => {
      const id = queued.shift();
      return id === undefined ? null : ({ id } as Post);
    }),
    heartbeat: vi.fn(async () => {}),
    fail: vi.fn(async () => {}),
  };
}

describe('AnalysisQueue', () => {
  it('wakes idle workers on enqueue instead of waiting for the poll interval', async () => {
    const posts = fakePosts();
    const analyzed: number[] = [];
    const queue = new AnalysisQueue(
      posts as unknown as PostsRepo,
      { analyze: async (post) => void analyzed.push(post.id) },
      { concurrency: 1, idleMs: 60_000 },
    );
    queue.start();
    await vi.waitFor(() => expect(posts.claimNext).toHaveBeenCalled());
    await queue.enqueue(7);
    await vi.waitFor(() => expect(analyzed).toEqual([7]), { timeout: 1000 });
    await queue.stop();
  });

  it('marks a post failed when analysis throws', async () => {
    const posts = fakePosts();
    posts.queued.push(3);
    const queue = new AnalysisQueue(
      posts as unknown as PostsRepo,
      {
        analyze: async () => {
          throw new Error('nope');
        },
      },
      { concurrency: 1 },
    );
    await expect(queue.runOnce()).resolves.toBe(true);
    expect(posts.fail).toHaveBeenCalledWith(3, 'nope');
  });
});
