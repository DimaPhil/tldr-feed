import { afterEach, describe, expect, it, vi } from 'vitest';
import { AnalysisQueue, RETRY_DELAYS_MS } from '../../src/analysis/analysis-queue.js';
import type { PostsRepo } from '../../src/db/posts-repo.js';
import type { Post } from '../../src/domain/models.js';
import { HttpError } from '../../src/lib/http.js';

const MINUTE = 60_000;

function fakePosts() {
  const queued: number[] = [];
  const attempts = new Map<number, number>();
  const tokens = new Map<number, number>();
  return {
    queued,
    attempts,
    enqueue: vi.fn(async (id: number) => void queued.push(id)),
    queueFollowed: vi.fn(async () => 0),
    requeueStale: vi.fn(async (_leaseMs: number, _except: number[], _max: number) => 0),
    msUntilNextWork: vi.fn(
      async (_leaseMs: number, _except: number[]): Promise<number | null> => null,
    ),
    claimNext: vi.fn(async () => {
      const id = queued.shift();
      if (id === undefined) return null;
      attempts.set(id, (attempts.get(id) ?? 0) + 1);
      const claimToken = (tokens.get(id) ?? 0) + 1;
      tokens.set(id, claimToken);
      return { id, claimToken };
    }),
    get: vi.fn(
      async (id: number) =>
        ({ id, attempts: attempts.get(id) ?? 1, claimToken: tokens.get(id) ?? 1 }) as Post,
    ),
    heartbeat: vi.fn(async () => {}),
    fail: vi.fn(async () => {}),
    retryLater: vi.fn(async () => {}),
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
    posts.msUntilNextWork.mockResolvedValueOnce(2 * MINUTE).mockResolvedValueOnce(2 * MINUTE);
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
    posts.msUntilNextWork.mockImplementation(async (_lease: number, except: number[]) => {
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
    expect(posts.fail).toHaveBeenCalledWith(3, 'nope', 1);
  });

  it('holds transient failures back for a retry until the attempts run out', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const posts = fakePosts();
    const queue = new AnalysisQueue(
      posts as unknown as PostsRepo,
      {
        analyze: async () => {
          throw new HttpError(503, '503 Service Unavailable');
        },
      },
      { concurrency: 1 },
    );
    for (const [index, delay] of RETRY_DELAYS_MS.entries()) {
      posts.queued.push(4);
      await queue.runOnce();
      expect(posts.retryLater).toHaveBeenLastCalledWith(
        4,
        '503 Service Unavailable',
        delay,
        index + 1,
      );
    }
    posts.queued.push(4);
    await queue.runOnce();
    expect(posts.fail).toHaveBeenCalledWith(
      4,
      '503 Service Unavailable',
      RETRY_DELAYS_MS.length + 1,
    );
    expect(posts.retryLater).toHaveBeenCalledTimes(RETRY_DELAYS_MS.length);
  });

  it('never recovers its own running posts as stale', async () => {
    const posts = fakePosts();
    posts.queued.push(6, 7);
    let release: (() => void) | undefined;
    const queue = new AnalysisQueue(
      posts as unknown as PostsRepo,
      {
        analyze: (post) =>
          post.id === 6 ? new Promise<void>((resolve) => (release = resolve)) : Promise.resolve(),
      },
      { concurrency: 1 },
    );
    const first = queue.runOnce();
    await vi.waitFor(() => expect(release).toBeDefined());
    await queue.runOnce();
    expect(posts.requeueStale).toHaveBeenLastCalledWith(expect.any(Number), [6], 4);
    release!();
    await first;
  });
});
