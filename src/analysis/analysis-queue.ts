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
  private readonly leaseMs: number;
  private readonly idleMs: number;
  private readonly sleep: Sleep;

  constructor(
    private readonly posts: PostsRepo,
    private readonly analyzer: Analyzer,
    private readonly options: QueueOptions,
  ) {
    this.leaseMs = options.leaseMs ?? 5 * 60_000;
    this.idleMs = options.idleMs ?? 1000;
    this.sleep = options.sleep ?? defaultSleep;
  }

  start(): void {
    this.running = true;
    this.workers = Array.from({ length: this.options.concurrency }, () => this.work());
  }

  /** Stops claiming work; in-flight runs are abandoned after a short wait and re-leased later. */
  async stop(): Promise<void> {
    this.running = false;
    await Promise.race([Promise.all(this.workers), this.sleep(STOP_WAIT_MS)]);
  }

  enqueue(postId: number): Promise<void> {
    return this.posts.enqueue(postId);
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
      if (!busy) await this.sleep(this.idleMs);
    }
  }
}
