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
  /** Fallback poll while idle; in-process enqueues wake workers immediately. */
  idleMs?: number;
  sleep?: Sleep;
}

const STOP_WAIT_MS = 5000;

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
  private readonly leaseMs: number;
  private readonly idleMs: number;
  private readonly sleep: Sleep;

  constructor(
    private readonly posts: PostsRepo,
    private readonly analyzer: Analyzer,
    private readonly options: QueueOptions,
  ) {
    this.leaseMs = options.leaseMs ?? 5 * 60_000;
    // Rare idle polling lets Neon scale the compute to zero between bursts of work.
    this.idleMs = options.idleMs ?? 60_000;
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
    }
    return true;
  }

  private async work(): Promise<void> {
    while (this.running) {
      const busy = await this.runOnce().catch((error: unknown) => {
        console.error(`analysis: worker error: ${errorMessage(error)}`);
        return false;
      });
      if (!busy) await this.idle();
    }
  }

  private wake(): void {
    if (this.waiters.length === 0) this.pendingWake = true;
    for (const resolve of this.waiters.splice(0)) resolve();
  }

  /** Waits for an enqueue in this process or the fallback poll interval. */
  private idle(): Promise<void> {
    if (this.pendingWake) {
      this.pendingWake = false;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(done, this.idleMs);
      this.waiters.push(done);
    });
  }
}
