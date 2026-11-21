import { afterEach, describe, expect, it, vi } from 'vitest';
import { AnalysisQueue } from '../../src/analysis/analysis-queue.js';
import type { PostsRepo } from '../../src/db/posts-repo.js';
import type { Post } from '../../src/domain/models.js';

const MINUTE = 60_000;

function fakePosts() {
  const queued: number[] = [];
  return {
    queued,
    enqueue: vi.fn(async (id: number) => void queued.push(id)),
    requeueStale: vi.fn(async () => 0),
    msUntilLeaseExpiry: vi.fn(
      async (_leaseMs: number, _except: number[]): Promise<number | null> => null,
    ),
    claimNext: vi.fn(async () => {
      const id = queued.shift();
      return id === undefined ? null : ({ id } as Post);
    }),
    heartbeat: vi.fn(async () => {}),
    fail: vi.fn(async () => {}),
  };
}

function createQueue(
  posts: ReturnType<typeof fakePosts>,
  analyzed: number[] = [],
  idleMs?: number,
) {
  return new AnalysisQueue(
    posts as unknown as PostsRepo,
    { analyze: async (post) => void analyzed.push(post.id) },
    { concurrency: 2, ...(idleMs ? { idleMs } : {}), errorRetryMs: 30_000 },
  );
}

describe('AnalysisQueue', () => {
  afterEach(() => vi.useRealTimers());

  it('wakes idle workers on enqueue instead of waiting for the poll interval', async () => {
    vi.useFakeTimers();
    const posts = fakePosts();
    const analyzed: number[] = [];
    const queue = createQueue(posts, analyzed);
    queue.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(posts.claimNext).toHaveBeenCalledTimes(2);
    await queue.enqueue(7);
    await vi.advanceTimersByTimeAsync(0);
    expect(analyzed).toEqual([7]);
    await queue.stop();
  });

  it('touches the database only every idle interval while idle, all workers together', async () => {
    vi.useFakeTimers();
    const posts = fakePosts();
    const queue = createQueue(posts);
    queue.start();
    // Startup: stale leases are recovered and the queue is checked at once.
    await vi.advanceTimersByTimeAsync(0);
    expect(posts.requeueStale).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(30 * MINUTE - 1);
    expect(posts.requeueStale).toHaveBeenCalledTimes(2);
    expect(posts.claimNext).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(posts.requeueStale).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(30 * MINUTE);
    expect(posts.requeueStale).toHaveBeenCalledTimes(6);
    await queue.stop();
  });

  it('honours a configured idle interval and is reset by work', async () => {
    vi.useFakeTimers();
    const posts = fakePosts();
    const queue = createQueue(posts, [], 10 * MINUTE);
    queue.start();
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    await queue.enqueue(1);
    await vi.advanceTimersByTimeAsync(0);
    const afterWork = posts.claimNext.mock.calls.length;
    await vi.advanceTimersByTimeAsync(10 * MINUTE - 1);
    expect(posts.claimNext).toHaveBeenCalledTimes(afterWork);
    await vi.advanceTimersByTimeAsync(1);
    expect(posts.claimNext).toHaveBeenCalledTimes(afterWork + 2);
    await queue.stop();
  });

  it('rechecks when a lease left by another process expires', async () => {
    vi.useFakeTimers();
    const posts = fakePosts();
    posts.msUntilLeaseExpiry.mockResolvedValueOnce(2 * MINUTE).mockResolvedValueOnce(2 * MINUTE);
    posts.requeueStale.mockResolvedValueOnce(0).mockResolvedValueOnce(0).mockResolvedValueOnce(1);
    const queue = createQueue(posts);
    queue.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(posts.requeueStale).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2 * MINUTE + 1000);
    expect(posts.requeueStale).toHaveBeenCalledTimes(4);
    // Nothing running any more: back to the long fallback.
    await vi.advanceTimersByTimeAsync(29 * MINUTE);
    expect(posts.requeueStale).toHaveBeenCalledTimes(4);
    await queue.stop();
  });

  it('does not wait on leases of its own running posts', async () => {
    const posts = fakePosts();
    posts.queued.push(5);
    let seen: number[] | undefined;
    posts.msUntilLeaseExpiry.mockImplementation(async (_lease: number, except: number[]) => {
      seen = except;
      return null;
    });
    const finish: (() => void)[] = [];
    const queue = new AnalysisQueue(
      posts as unknown as PostsRepo,
      { analyze: () => new Promise<void>((resolve) => finish.push(resolve)) },
      { concurrency: 2 },
    );
    queue.start();
    await vi.waitFor(() => expect(seen).toEqual([5]));
    finish[0]?.();
    await queue.stop();
  });

  it('retries soon after a database error instead of idling', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const posts = fakePosts();
    posts.claimNext.mockRejectedValueOnce(new Error('connection reset'));
    const queue = new AnalysisQueue(
      posts as unknown as PostsRepo,
      { analyze: async () => {} },
      { concurrency: 1 },
    );
    queue.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(posts.claimNext).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(posts.claimNext).toHaveBeenCalledTimes(2);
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
