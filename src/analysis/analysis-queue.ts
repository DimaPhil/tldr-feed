import type { PostsRepo } from '../db/posts-repo.js';
import type { Post } from '../domain/models.js';
import { type Clock, systemClock } from '../lib/clock.js';
import { errorMessage, isTransient } from '../lib/errors.js';
import { errorFields, logEvent, withLogContext } from '../lib/log.js';
import { type Sleep, sleep as defaultSleep } from '../lib/sleep.js';

export interface Analyzer {
  analyze(post: Post): Promise<void>;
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
  sleep?: Sleep;
  clock?: Clock;
}

const STOP_WAIT_MS = 5000;
/** Margin past a lease's expiry, so the recheck finds it stale. */
const LEASE_MARGIN_MS = 1000;
/** Delays before automatic retries of a transient failure; one more run than delays at most. */
export const RETRY_DELAYS_MS = [60_000, 5 * 60_000, 30 * 60_000];
const MAX_ATTEMPTS = RETRY_DELAYS_MS.length + 1;

/**
 * Database-backed work queue: workers claim queued posts and renew a lease while analyzing, so
 * a run cut short by a crash or restart is retried. Transient failures (upstream busy or down)
 * are retried with backoff; anything else fails the post.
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
  /** Posts this process is analyzing; their leases are renewed, not waited on. */
  private readonly active = new Set<number>();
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
  async enqueue(postId: number): Promise<void> {
    await this.posts.enqueue(postId);
    logEvent('info', 'analysis.enqueued', { postId });
    this.wake();
  }

  /** Queues a followed channel's waiting and changed posts (see `PostsRepo.queueFollowed`). */
  async queueFollowed(channelId: number): Promise<number> {
    const queued = await this.posts.queueFollowed(channelId);
    if (queued > 0) this.wake();
    return queued;
  }

  /** Processes one queued post; returns false when the queue is empty. */
  async runOnce(): Promise<boolean> {
    const recovered = await this.posts.requeueStale(this.leaseMs, [...this.active], MAX_ATTEMPTS);
    if (recovered > 0) {
      this.recoveredCount += recovered;
      logEvent('info', 'analysis.recovered', { count: recovered });
    }
    const claim = await this.posts.claimNext();
    if (claim === null) return false;
    const { id, claimToken } = claim;
    // Before any other await: another worker's lease check must already see it as ours.
    this.active.add(id);
    await withLogContext({ jobId: `${id}:${claimToken}`, postId: id }, () =>
      this.runClaim(id, claimToken, claim.waitMs),
    );
    return true;
  }

  private async runClaim(id: number, claimToken: number, waitMs?: number): Promise<void> {
    const started = this.clock.now();
    logEvent('info', 'analysis.started', { waitMs });
    const heartbeat = this.clock.setInterval(
      () =>
        void this.posts
          .heartbeat(id, claimToken)
          .catch((error: unknown) =>
            logEvent('warn', 'analysis.heartbeat_failed', errorFields(error)),
          ),
      this.leaseMs / 3,
    );
    try {
      const post = await this.posts.get(id);
      if (post && post.claimToken === claimToken) await this.analyze(post, claimToken, started);
      else logEvent('warn', 'analysis.claim_lost', { durationMs: this.clock.now() - started });
    } catch (error) {
      logEvent('error', 'analysis.claim_error', {
        durationMs: this.clock.now() - started,
        ...errorFields(error),
      });
      throw error;
    } finally {
      this.clock.clearInterval(heartbeat);
      this.active.delete(id);
    }
  }

  private async analyze(post: Post, claimToken: number, started: number): Promise<void> {
    try {
      await this.analyzer.analyze(post);
      this.completedCount++;
      logEvent('info', 'analysis.completed', {
        attempts: post.attempts,
        durationMs: this.clock.now() - started,
      });
    } catch (error) {
      const message = errorMessage(error);
      const delay = isTransient(error) ? RETRY_DELAYS_MS[post.attempts - 1] : undefined;
      if (delay === undefined) {
        await this.posts.fail(post.id, message, claimToken);
        this.failedCount++;
        logEvent('warn', 'analysis.failed', {
          attempts: post.attempts,
          durationMs: this.clock.now() - started,
          ...errorFields(error),
        });
        return;
      }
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
    const ms = await this.posts.msUntilNextWork(this.leaseMs, [...this.active]);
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
