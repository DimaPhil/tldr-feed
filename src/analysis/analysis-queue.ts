import type { PostScope, PostsRepo } from '../db/posts-repo.js';
import { type CustomPrompts, MAX_ATTEMPTS, type Post, RETRY_DELAYS_MS } from '../domain/models.js';
import { type Clock, systemClock } from '../lib/clock.js';
import { NotReadyError, errorMessage, isTransient } from '../lib/errors.js';
import { errorFields, logEvent, withLogContext } from '../lib/log.js';
import { WaitError } from '../lib/request-gate.js';
import { type Sleep, sleep as defaultSleep } from '../lib/sleep.js';

export interface Analyzer {
  /**
   * `signal`: aborted when the analysis is stopped or its claim lost. `marked`: showcase entries
   * the stored result gave the publisher to work on.
   */
  analyze(post: Post, signal?: AbortSignal): Promise<{ marked: number } | void>;
}

export interface QueueStats {
  active: number;
  completed: number;
  retried: number;
  failed: number;
  recovered: number;
}

export interface QueueOptions {
  concurrency: number;
  /** A running post whose lease is not renewed for this long is requeued. */
  leaseMs?: number;
  /**
   * Fallback poll while idle. In-process enqueues wake workers immediately, and leases left by
   * a previous run and held-back retries are rechecked when due, so this can be long enough for
   * Neon (suspends after 5 idle minutes) to scale to zero.
   */
  idleMs?: number;
  /** Wait before retrying after a database error. */
  errorRetryMs?: number;
  /** Ends a Media Ingest job of a stopped post; best effort. */
  cancelJob?: (jobId: string) => Promise<unknown>;
  /**
   * Called when a finished analysis marked showcase entries. Only a hint: the rows are stored, so
   * a publisher that misses it finds them at its next look.
   */
  onShowcaseWork?: () => void;
  sleep?: Sleep;
  clock?: Clock;
}

const STOP_WAIT_MS = 5000;
/** Margin past a lease's expiry, so the recheck finds it stale. */
const LEASE_MARGIN_MS = 1000;

/**
 * Database-backed work queue: workers claim queued posts and renew a lease while analyzing, so
 * a run cut short by a crash or restart is retried. Transient failures (upstream busy or down)
 * are retried with backoff, a post that isn't ready (a live stream) waits without using up a
 * retry, and anything else fails the post.
 */
export class AnalysisQueue {
  private running = false;
  private workers: Promise<void>[] = [];
  private waiters: (() => void)[] = [];
  /** Set when work arrives while no worker is waiting, so the next wait returns at once. */
  private pendingWake = false;
  /** One timer for all idle workers, so they poll together instead of each on its own clock. */
  private timer: NodeJS.Timeout | null = null;
  private timerAt = Infinity;
  /** Posts this process is analyzing, with the abort of each run; their leases are renewed. */
  private readonly active = new Map<number, AbortController>();
  private completedCount = 0;
  private retriedCount = 0;
  private failedCount = 0;
  private recoveredCount = 0;
  private readonly leaseMs: number;
  private readonly idleMs: number;
  private readonly errorRetryMs: number;
  private readonly sleep: Sleep;
  private readonly clock: Clock;

  constructor(
    private readonly posts: PostsRepo,
    private readonly analyzer: Analyzer,
    private readonly options: QueueOptions,
  ) {
    this.leaseMs = options.leaseMs ?? 5 * 60_000;
    this.idleMs = options.idleMs ?? 30 * 60_000;
    this.errorRetryMs = Math.min(options.errorRetryMs ?? 30_000, this.idleMs);
    this.sleep = options.sleep ?? defaultSleep;
    this.clock = options.clock ?? systemClock;
  }

  /** In-memory operational counters (zero DB queries; safe for frequent `/healthz` probes). */
  stats(): QueueStats {
    return {
      active: this.active.size,
      completed: this.completedCount,
      retried: this.retriedCount,
      failed: this.failedCount,
      recovered: this.recoveredCount,
    };
  }

  start(): void {
    this.running = true;
    this.workers = Array.from({ length: this.options.concurrency }, () => this.work());
    // Posts of followed channels that a crash left unqueued (between storing and queueing).
    void this.posts.queueFollowed().then(
      (queued) => {
        if (queued > 0) {
          logEvent('info', 'analysis.sweep', { queued });
          this.wake();
        }
      },
      (error: unknown) => logEvent('warn', 'analysis.sweep_failed', errorFields(error)),
    );
  }

  /** Stops claiming work; in-flight runs are abandoned after a short wait and re-leased later. */
  async stop(): Promise<void> {
    this.running = false;
    this.wake();
    await Promise.race([Promise.all(this.workers), this.sleep(STOP_WAIT_MS)]);
  }

  /** Every enqueue must go through here (not `PostsRepo`): idle workers rely on the wake. */
  async enqueue(postId: number, prompts: CustomPrompts | null = null): Promise<boolean> {
    const queued = await this.posts.enqueue(postId, prompts);
    logEvent('info', 'analysis.enqueued', { postId });
    this.wake();
    return queued;
  }

  /**
   * Stops the analysis of one post, a channel's or all (see `PostsRepo.stop`): runs in this
   * process are aborted (others notice at their next heartbeat) and their Media Ingest jobs
   * canceled. Returns how many posts were stopped.
   */
  async stopAnalysis(scope: PostScope): Promise<number> {
    const { ids, jobIds } = await this.posts.stop(scope);
    for (const id of ids) this.active.get(id)?.abort();
    const { cancelJob } = this.options;
    const canceled = cancelJob
      ? await Promise.allSettled(jobIds.map((jobId) => cancelJob(jobId)))
      : [];
    const failed = canceled.filter((outcome) => outcome.status === 'rejected');
    logEvent(failed.length ? 'warn' : 'info', 'analysis.stopped', {
      posts: ids.length,
      jobs: jobIds.length,
      cancelFailures: failed.length,
      ...(failed[0] ? errorFields((failed[0] as PromiseRejectedResult).reason) : {}),
    });
    return ids.length;
  }

  /** Queues failed posts that finished since `since` again (see `PostsRepo.retryFailed`). */
  async retryFailed(scope: PostScope, since: Date): Promise<number> {
    const queued = await this.posts.retryFailed(scope, since);
    if (queued > 0) {
      logEvent('info', 'analysis.retried', { queued });
      this.wake();
    }
    return queued;
  }

  /** Queues a followed channel's waiting and changed posts (see `PostsRepo.queueFollowed`). */
  async queueFollowed(channelId: number): Promise<number> {
    const queued = await this.posts.queueFollowed(channelId);
    if (queued > 0) this.wake();
    return queued;
  }

  /** Processes one queued post; returns false when the queue is empty. */
  async runOnce(): Promise<boolean> {
    const recovered = await this.posts.requeueStale(
      this.leaseMs,
      [...this.active.keys()],
      MAX_ATTEMPTS,
    );
    if (recovered > 0) {
      this.recoveredCount += recovered;
      logEvent('info', 'analysis.recovered', { count: recovered });
    }
    const claim = await this.posts.claimNext();
    if (claim === null) return false;
    const { id, claimToken } = claim;
    // Before any other await: another worker's lease check must already see it as ours.
    const abort = new AbortController();
    this.active.set(id, abort);
    await withLogContext({ jobId: `${id}:${claimToken}`, postId: id }, () =>
      this.runClaim(id, claimToken, abort, claim.waitMs),
    );
    return true;
  }

  private async runClaim(
    id: number,
    claimToken: number,
    abort: AbortController,
    waitMs?: number,
  ): Promise<void> {
    const started = this.clock.now();
    logEvent('info', 'analysis.started', { waitMs });
    const heartbeat = this.clock.setInterval(
      () =>
        void this.posts.heartbeat(id, claimToken).then(
          // Stopped (possibly by another process) or taken over: this run's writes are fenced off.
          (owned) => owned || abort.abort(),
          (error: unknown) => logEvent('warn', 'analysis.heartbeat_failed', errorFields(error)),
        ),
      this.leaseMs / 3,
    );
    try {
      const post = await this.posts.get(id);
      // Also stopped between the claim and this read: the run must not start.
      if (post && post.claimToken === claimToken && post.status === 'running')
        await this.analyze(post, claimToken, started, abort.signal);
      else logEvent('warn', 'analysis.claim_lost', { durationMs: this.clock.now() - started });
    } catch (error) {
      logEvent('error', 'analysis.claim_error', {
        durationMs: this.clock.now() - started,
        ...errorFields(error),
      });
      throw error;
    } finally {
      this.clock.clearInterval(heartbeat);
      // A stopped and retried post may already belong to a newer run in this process.
      if (this.active.get(id) === abort) this.active.delete(id);
    }
  }

  private async analyze(
    post: Post,
    claimToken: number,
    started: number,
    signal: AbortSignal,
  ): Promise<void> {
    try {
      const result = await this.analyzer.analyze(post, signal);
      if (result && result.marked > 0) this.options.onShowcaseWork?.();
      // Stopped as it finished: its completion was fenced off.
      signal.throwIfAborted();
      this.completedCount++;
      logEvent('info', 'analysis.completed', {
        attempts: post.attempts,
        durationMs: this.clock.now() - started,
      });
    } catch (error) {
      if (signal.aborted) {
        logEvent('info', 'analysis.aborted', { durationMs: this.clock.now() - started });
        return;
      }
      const message = errorMessage(error);
      if (error instanceof NotReadyError) {
        await this.posts.hold(post.id, message, error.delayMs, claimToken);
        logEvent('info', 'analysis.held', {
          durationMs: this.clock.now() - started,
          delayMs: error.delayMs,
        });
        return;
      }
      const planned = isTransient(error) ? RETRY_DELAYS_MS[post.attempts - 1] : undefined;
      if (planned === undefined) {
        await this.posts.fail(post.id, message, claimToken);
        this.failedCount++;
        logEvent('warn', 'analysis.failed', {
          attempts: post.attempts,
          durationMs: this.clock.now() - started,
          ...errorFields(error),
        });
        return;
      }
      // A run before the source takes requests again would only be refused.
      const delay = Math.max(
        planned,
        error instanceof WaitError ? error.until - this.clock.now() : 0,
      );
      // Held back in the database; idle workers schedule their next look for when it is due.
      await this.posts.retryLater(post.id, message, delay, claimToken);
      this.retriedCount++;
      logEvent('warn', 'analysis.retry_scheduled', {
        durationMs: this.clock.now() - started,
        attempts: post.attempts,
        delayMs: delay,
        ...errorFields(error),
      });
    }
  }

  private async work(): Promise<void> {
    while (this.running) {
      let wait: number;
      try {
        if (await this.runOnce()) continue;
        wait = await this.untilLeaseExpiry();
      } catch (error) {
        logEvent('error', 'analysis.worker_error', {
          ...errorFields(error),
          delayMs: this.errorRetryMs,
        });
        wait = this.errorRetryMs;
      }
      if (this.running) await this.idle(wait);
    }
  }

  /**
   * Runs left by another (e.g. the previous, crashed) process are retried once their lease
   * expires, and held-back retries once they are due.
   */
  private async untilLeaseExpiry(): Promise<number> {
    const ms = await this.posts.msUntilNextWork(this.leaseMs, [...this.active.keys()]);
    if (ms === null) return this.idleMs;
    return Math.min(this.idleMs, Math.max(0, ms) + LEASE_MARGIN_MS);
  }

  private wake(): void {
    this.clearTimer();
    if (this.waiters.length === 0) this.pendingWake = true;
    for (const resolve of this.waiters.splice(0)) resolve();
  }

  /** Waits for an enqueue in this process or `ms`, whichever comes first. */
  private idle(ms: number): Promise<void> {
    if (this.pendingWake) {
      this.pendingWake = false;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.waiters.push(resolve);
      const at = this.clock.now() + ms;
      if (this.timer && this.timerAt <= at) return;
      this.clearTimer();
      this.timerAt = at;
      this.timer = this.clock.setTimeout(() => {
        this.timer = null;
        this.wake();
      }, ms);
    });
  }

  private clearTimer(): void {
    if (this.timer) this.clock.clearTimeout(this.timer);
    this.timer = null;
    this.timerAt = Infinity;
  }
}
