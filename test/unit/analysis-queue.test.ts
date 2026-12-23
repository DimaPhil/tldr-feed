import { afterEach, describe, expect, it, vi } from 'vitest';
import { AnalysisQueue } from '../../src/analysis/analysis-queue.js';
import type { PostsRepo } from '../../src/db/posts-repo.js';
import { type Post, RETRY_DELAYS_MS } from '../../src/domain/models.js';
import { NotReadyError } from '../../src/lib/errors.js';
import { HttpError } from '../../src/lib/http.js';
import { WaitError } from '../../src/lib/request-gate.js';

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
        ({
          id,
          status: 'running',
          attempts: attempts.get(id) ?? 1,
          claimToken: tokens.get(id) ?? 1,
        }) as Post,
    ),
    heartbeat: vi.fn(async (_id: number, _token: number) => true),
    fail: vi.fn(async () => {}),
    stop: vi.fn(async (_scope: object) => ({ ids: [] as number[], jobIds: [] as string[] })),
    retryFailed: vi.fn(async (_scope: object, _since: Date) => 0),
    retryLater: vi.fn(async () => {}),
    hold: vi.fn(async () => {}),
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

/** A run that waits until its signal aborts, then rejects like the analyzer does. */
const untilAborted = (signals: AbortSignal[]) => ({
  analyze: (_post: Post, signal?: AbortSignal) =>
    new Promise<void>((_, reject) => {
      signals.push(signal!);
      signal!.addEventListener('abort', () => reject(signal!.reason));
    }),
});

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

  it('holds back a post that is not ready, however often, without failing it', async () => {
    const posts = fakePosts();
    const queue = new AnalysisQueue(
      posts as unknown as PostsRepo,
      {
        analyze: async () => {
          throw new NotReadyError('The stream is live.', 15 * MINUTE);
        },
      },
      { concurrency: 1 },
    );
    for (let run = 1; run <= RETRY_DELAYS_MS.length + 2; run++) {
      posts.queued.push(4);
      await queue.runOnce();
      expect(posts.hold).toHaveBeenLastCalledWith(4, 'The stream is live.', 15 * MINUTE, run);
    }
    expect(posts.retryLater).not.toHaveBeenCalled();
    expect(posts.fail).not.toHaveBeenCalled();
    expect(queue.stats()).toMatchObject({ failed: 0, retried: 0, completed: 0 });
  });

  it('waits out a pause the source asked for that is longer than the planned delay', async () => {
    const posts = fakePosts();
    const until = Date.now() + 2 * 60 * 60_000;
    const queue = new AnalysisQueue(
      posts as unknown as PostsRepo,
      {
        analyze: async () => {
          throw new WaitError('Instagram', until);
        },
      },
      { concurrency: 1 },
    );
    posts.queued.push(4);
    await queue.runOnce();
    const [, , delay] = posts.retryLater.mock.calls[0] as unknown as [number, string, number];
    expect(delay).toBeGreaterThan(until - Date.now() - 1000);
    expect(delay).toBeLessThanOrEqual(2 * 60 * 60_000);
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

  it('stops a running post: aborts its run without failing it, and cancels its jobs', async () => {
    const posts = fakePosts();
    posts.queued.push(6);
    posts.stop.mockResolvedValueOnce({ ids: [6], jobIds: ['job-1', 'job-2'] });
    const cancelJob = vi.fn(async (jobId: string) => {
      if (jobId === 'job-2') throw new Error('Media Ingest down');
    });
    const signals: AbortSignal[] = [];
    const queue = new AnalysisQueue(posts as unknown as PostsRepo, untilAborted(signals), {
      concurrency: 1,
      cancelJob,
    });
    const run = queue.runOnce();
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    expect(await queue.stopAnalysis({ postId: 6 })).toBe(1);
    expect(posts.stop).toHaveBeenCalledWith({ postId: 6 });
    expect(cancelJob.mock.calls).toEqual([['job-1'], ['job-2']]);
    await run;
    expect(signals[0]!.aborted).toBe(true);
    expect(posts.fail).not.toHaveBeenCalled();
    expect(posts.retryLater).not.toHaveBeenCalled();
    expect(queue.stats()).toMatchObject({ active: 0, failed: 0, retried: 0 });
  });

  it('aborts a run whose heartbeat finds the claim lost (stopped by another process)', async () => {
    vi.useFakeTimers();
    const posts = fakePosts();
    posts.queued.push(6);
    posts.heartbeat.mockResolvedValue(false);
    const signals: AbortSignal[] = [];
    const queue = new AnalysisQueue(posts as unknown as PostsRepo, untilAborted(signals), {
      concurrency: 1,
      leaseMs: 3 * MINUTE,
    });
    const run = queue.runOnce();
    await vi.advanceTimersByTimeAsync(0);
    expect(signals[0]!.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(MINUTE);
    await run;
    expect(signals[0]!.aborted).toBe(true);
    expect(posts.fail).not.toHaveBeenCalled();
  });

  it('retries failed posts in a scope and wakes workers', async () => {
    const posts = fakePosts();
    posts.retryFailed.mockResolvedValueOnce(2);
    const queue = createQueue(posts);
    const since = new Date(0);
    expect(await queue.retryFailed({ channelId: 3 }, since)).toBe(2);
    expect(posts.retryFailed).toHaveBeenCalledWith({ channelId: 3 }, since);
  });

  it('does not start a run stopped between its claim and its first read', async () => {
    const posts = fakePosts();
    posts.queued.push(6);
    posts.get.mockImplementationOnce(
      async (id: number) => ({ id, status: 'failed', claimToken: 1 }) as Post,
    );
    const analyzed: number[] = [];
    await createQueue(posts, analyzed).runOnce();
    expect(analyzed).toEqual([]);
  });

  it('keeps a newer run of a stopped and retried post stoppable when the old run ends', async () => {
    const posts = fakePosts();
    posts.queued.push(6, 6);
    const signals: AbortSignal[] = [];
    // The first run ends only some time after its abort, like a request still unwinding.
    let finishOld: (() => void) | undefined;
    const queue = new AnalysisQueue(
      posts as unknown as PostsRepo,
      {
        analyze: (_post, signal) =>
          new Promise<void>((_resolve, reject) => {
            signals.push(signal!);
            if (signals.length === 1) finishOld = () => reject(signal!.reason);
            else signal!.addEventListener('abort', () => reject(signal!.reason));
          }),
      },
      { concurrency: 2 },
    );
    posts.stop.mockResolvedValue({ ids: [6], jobIds: [] });
    const old = queue.runOnce();
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    await queue.stopAnalysis({ postId: 6 });
    const fresh = queue.runOnce();
    await vi.waitFor(() => expect(signals).toHaveLength(2));
    finishOld!();
    await old;
    expect(queue.stats().active).toBe(1);
    await queue.stopAnalysis({ postId: 6 });
    expect(signals[1]!.aborted).toBe(true);
    await fresh;
    expect(queue.stats().active).toBe(0);
  });
});
