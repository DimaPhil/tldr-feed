import type { PostsRepo } from '../db/posts-repo.js';
import type { Post } from '../domain/models.js';
import { errorMessage } from '../lib/errors.js';
import { type Sleep, sleep as defaultSleep } from '../lib/sleep.js';

export interface Analyzer {
  analyze(post: Post): Promise<void>;
}

export interface QueueOptions {
  concurrency: number;
  /** A running post whose lease is not renewed for this long is requeued. */
  leaseMs?: number;
  /**
   * Fallback poll while idle, for work queued by other instances. In-process enqueues wake
   * workers immediately and leases left by a previous run are rechecked when they expire, so
   * this can be long enough for Neon (suspends after 5 idle minutes) to scale to zero.
   */
  idleMs?: number;
  /** Wait before retrying after a database error. */
  errorRetryMs?: number;
  sleep?: Sleep;
}

const STOP_WAIT_MS = 5000;
/** Margin past a lease's expiry, so the recheck finds it stale. */
const LEASE_MARGIN_MS = 1000;

/**
 * Database-backed work queue: workers claim queued posts and renew a lease while analyzing,
 * so several instances can share a database and crashed runs are retried.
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
  private readonly leaseMs: number;
  private readonly idleMs: number;
  private readonly errorRetryMs: number;
  private readonly sleep: Sleep;

  constructor(
    private readonly posts: PostsRepo,
    private readonly analyzer: Analyzer,
    private readonly options: QueueOptions,
  ) {
    this.leaseMs = options.leaseMs ?? 5 * 60_000;
    this.idleMs = options.idleMs ?? 30 * 60_000;
    this.errorRetryMs = Math.min(options.errorRetryMs ?? 30_000, this.idleMs);
    this.sleep = options.sleep ?? defaultSleep;
  }

  start(): void {
    this.running = true;
    this.workers = Array.from({ length: this.options.concurrency }, () => this.work());
  }

  /** Stops claiming work; in-flight runs are abandoned after a short wait and re-leased later. */
  async stop(): Promise<void> {
    this.running = false;
    this.wake();
    await Promise.race([Promise.all(this.workers), this.sleep(STOP_WAIT_MS)]);
  }

  /** Every enqueue must go through here (not `PostsRepo.enqueue`): idle workers rely on the wake. */
  async enqueue(postId: number): Promise<void> {
    await this.posts.enqueue(postId);
    this.wake();
  }

  /** Processes one queued post; returns false when the queue is empty. */
  async runOnce(): Promise<boolean> {
    const recovered = await this.posts.requeueStale(this.leaseMs);
    if (recovered > 0) console.info(`analysis: requeued ${recovered} stale post(s)`);
    const post = await this.posts.claimNext();
    if (!post) return false;
    this.active.add(post.id);
    const heartbeat = setInterval(
      () => void this.posts.heartbeat(post.id).catch(() => {}),
      this.leaseMs / 3,
    );
    try {
      await this.analyzer.analyze(post);
    } catch (error) {
      console.warn(`analysis: post ${post.id} failed: ${errorMessage(error)}`);
      await this.posts.fail(post.id, errorMessage(error));
    } finally {
      clearInterval(heartbeat);
      this.active.delete(post.id);
    }
    return true;
  }

  private async work(): Promise<void> {
    while (this.running) {
      let wait: number;
      try {
        if (await this.runOnce()) continue;
        wait = await this.untilLeaseExpiry();
      } catch (error) {
        console.error(`analysis: worker error: ${errorMessage(error)}`);
        wait = this.errorRetryMs;
      }
      if (this.running) await this.idle(wait);
    }
  }

  /** Runs left by another (e.g. the previous, crashed) process are retried once their lease expires. */
  private async untilLeaseExpiry(): Promise<number> {
    const ms = await this.posts.msUntilLeaseExpiry(this.leaseMs, [...this.active]);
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
      const at = Date.now() + ms;
      if (this.timer && this.timerAt <= at) return;
      this.clearTimer();
      this.timerAt = at;
      this.timer = setTimeout(() => {
        this.timer = null;
        this.wake();
      }, ms);
    });
  }

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.timerAt = Infinity;
  }
}
