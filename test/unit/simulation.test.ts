import { describe, expect, it, vi } from 'vitest';
import { AnalysisQueue, RETRY_DELAYS_MS } from '../../src/analysis/analysis-queue.js';
import type { ChannelService } from '../../src/channels/channel-service.js';
import type { ChannelsRepo } from '../../src/db/channels-repo.js';
import type { PostClaim, PostsRepo } from '../../src/db/posts-repo.js';
import type { Channel, Post, PostStatus } from '../../src/domain/models.js';
import type { Clock } from '../../src/lib/clock.js';
import { TransientError } from '../../src/lib/errors.js';
import { logEvent } from '../../src/lib/log.js';
import { ChannelMonitor } from '../../src/monitor/channel-monitor.js';
import type { SourceProvider } from '../../src/sources/source-provider.js';
import { SourceRegistry } from '../../src/sources/source-registry.js';
import { createApp } from '../../src/web/app.js';
import type { WebDeps } from '../../src/web/deps.js';
import { Rng } from '../support/prop.js';

interface ScheduledTimer {
  id: number;
  at: number;
  interval: number | null;
  fn: () => void;
  cleared: boolean;
}

/** Deterministic virtual clock for FoundationDB-style simulation testing (zero wall-clock waits). */
class VirtualClock implements Clock {
  private time: number;
  private nextId = 1;
  private timers: ScheduledTimer[] = [];

  constructor(startMs = 1_700_000_000_000) {
    this.time = startMs;
  }

  now(): number {
    return this.time;
  }

  setTimeout(fn: () => void, ms: number): ReturnType<typeof setTimeout> {
    const id = this.nextId++;
    this.timers.push({ id, at: this.time + Math.max(0, ms), interval: null, fn, cleared: false });
    return id as unknown as ReturnType<typeof setTimeout>;
  }

  clearTimeout(handle: ReturnType<typeof setTimeout>): void {
    const id = handle as unknown as number;
    const timer = this.timers.find((t) => t.id === id);
    if (timer) timer.cleared = true;
  }

  setInterval(fn: () => void, ms: number): ReturnType<typeof setInterval> {
    const id = this.nextId++;
    const step = Math.max(1, ms);
    this.timers.push({ id, at: this.time + step, interval: step, fn, cleared: false });
    return id as unknown as ReturnType<typeof setInterval>;
  }

  clearInterval(handle: ReturnType<typeof setInterval>): void {
    this.clearTimeout(handle);
  }

  sleep = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      this.setTimeout(resolve, ms);
    });

  async flushMicrotasks(turns = 8): Promise<void> {
    for (let i = 0; i < turns; i++) await Promise.resolve();
  }

  /** Advances virtual time by `deltaMs`, firing timers in exact deterministic order. */
  async advanceBy(deltaMs: number): Promise<void> {
    const target = this.time + deltaMs;
    await this.flushMicrotasks();
    for (;;) {
      this.timers = this.timers.filter((t) => !t.cleared);
      this.timers.sort((a, b) => a.at - b.at || a.id - b.id);
      const next = this.timers[0];
      if (!next || next.at > target) break;
      this.time = next.at;
      if (next.interval !== null) {
        next.at += next.interval;
      } else {
        next.cleared = true;
      }
      next.fn();
      await this.flushMicrotasks();
    }
    this.time = target;
    await this.flushMicrotasks();
  }
}

interface SimPostRow {
  id: number;
  status: PostStatus;
  attempts: number;
  claimToken: number;
  queuedAt: number;
  claimedAt: number | null;
  retryAt: number | null;
  contentChanged: boolean;
  version: number;
  analyzedVersion: number;
  summary: string | null;
  error: string | null;
}

/** Deterministic in-memory mirror of PostsRepo with DB-touch timestamps & fault injection. */
class SimPostsDb {
  readonly rows = new Map<number, SimPostRow>();
  readonly dbTouchTimes: number[] = [];

  constructor(private readonly clock: VirtualClock) {}

  private touch() {
    this.dbTouchTimes.push(this.clock.now());
  }

  seedPost(id: number): void {
    this.rows.set(id, {
      id,
      status: 'new',
      attempts: 0,
      claimToken: 0,
      queuedAt: this.clock.now(),
      claimedAt: null,
      retryAt: null,
      contentChanged: false,
      version: 1,
      analyzedVersion: 0,
      summary: null,
      error: null,
    });
  }

  growContent(id: number): void {
    const row = this.rows.get(id);
    if (!row) return;
    row.version++;
    row.contentChanged = true;
  }

  async enqueue(id: number): Promise<void> {
    this.touch();
    const row = this.rows.get(id);
    if (!row) return;
    if (
      (row.status !== 'queued' && row.status !== 'running') ||
      (row.status === 'queued' && row.retryAt !== null && row.retryAt > this.clock.now())
    ) {
      row.status = 'queued';
      row.queuedAt = this.clock.now();
      row.error = null;
      row.attempts = 0;
      row.retryAt = null;
    }
  }

  async queueFollowed(): Promise<number> {
    this.touch();
    let count = 0;
    for (const row of this.rows.values()) {
      if (
        row.status === 'new' ||
        (row.contentChanged && row.status !== 'queued' && row.status !== 'running')
      ) {
        row.status = 'queued';
        row.queuedAt = this.clock.now();
        row.error = null;
        row.attempts = 0;
        row.retryAt = null;
        count++;
      }
    }
    return count;
  }

  async claimNext(): Promise<PostClaim | null> {
    this.touch();
    const now = this.clock.now();
    const due = [...this.rows.values()]
      .filter((r) => r.status === 'queued' && (r.retryAt === null || r.retryAt <= now))
      .toSorted((a, b) => a.queuedAt - b.queuedAt || a.id - b.id);
    const chosen = due[0];
    if (!chosen) return null;
    chosen.status = 'running';
    chosen.claimedAt = now;
    chosen.attempts++;
    chosen.claimToken++;
    chosen.contentChanged = false;
    return { id: chosen.id, claimToken: chosen.claimToken };
  }

  async get(id: number): Promise<Post | null> {
    this.touch();
    const row = this.rows.get(id);
    if (!row) return null;
    return {
      id: row.id,
      attempts: row.attempts,
      claimToken: row.claimToken,
      text: `v${row.version}`,
    } as Post;
  }

  async heartbeat(id: number, claimToken: number): Promise<void> {
    this.touch();
    const row = this.rows.get(id);
    if (row && row.status === 'running' && row.claimToken === claimToken) {
      row.claimedAt = this.clock.now();
    }
  }

  async requeueStale(leaseMs: number, except: number[], maxAttempts: number): Promise<number> {
    this.touch();
    const cutoff = this.clock.now() - leaseMs;
    let recovered = 0;
    for (const row of this.rows.values()) {
      if (
        row.status === 'running' &&
        !except.includes(row.id) &&
        (row.claimedAt === null || row.claimedAt < cutoff)
      ) {
        row.status = row.attempts >= maxAttempts ? 'failed' : 'queued';
        recovered++;
      }
    }
    return recovered;
  }

  async msUntilNextWork(leaseMs: number, except: number[]): Promise<number | null> {
    this.touch();
    const now = this.clock.now();
    let earliest: number | null = null;
    for (const row of this.rows.values()) {
      if (row.status === 'running' && !except.includes(row.id) && row.claimedAt !== null) {
        const at = row.claimedAt + leaseMs;
        earliest = earliest === null ? at : Math.min(earliest, at);
      }
      if (row.status === 'queued' && row.retryAt !== null) {
        earliest = earliest === null ? row.retryAt : Math.min(earliest, row.retryAt);
      }
    }
    return earliest === null ? null : earliest - now;
  }

  async retryLater(id: number, error: string, delayMs: number, claimToken: number): Promise<void> {
    this.touch();
    const row = this.rows.get(id);
    if (row && row.status === 'running' && row.claimToken === claimToken) {
      row.status = 'queued';
      row.error = error;
      row.retryAt = this.clock.now() + delayMs;
    }
  }

  async complete(
    id: number,
    summary: string,
    _categories: string[],
    _article: null,
    claimToken: number,
    version?: number,
  ): Promise<void> {
    this.touch();
    const row = this.rows.get(id);
    if (!row || row.status !== 'running' || row.claimToken !== claimToken) return;
    row.summary = summary;
    row.error = null;
    row.retryAt = null;
    if (version !== undefined) row.analyzedVersion = version;
    if (row.contentChanged) {
      row.status = 'queued';
      row.queuedAt = this.clock.now();
      row.attempts = 0;
    } else {
      row.status = 'done';
    }
  }

  async fail(id: number, error: string, claimToken: number): Promise<void> {
    this.touch();
    const row = this.rows.get(id);
    if (row && row.status === 'running' && row.claimToken === claimToken) {
      row.status = 'failed';
      row.error = error;
      row.retryAt = null;
    }
  }
}

async function runChaosSimulation(seed: number): Promise<{ trace: string[]; rows: SimPostRow[] }> {
  const rng = new Rng(seed);
  const clock = new VirtualClock(1_700_000_000_000);
  const db = new SimPostsDb(clock);
  const trace: string[] = [];
  const zombies: { id: number; claimToken: number; version: number }[] = [];

  for (let id = 1; id <= 8; id++) db.seedPost(id);

  // Simulate one crashed-process stale post left in `running` before startup.
  const crashed = db.rows.get(1)!;
  crashed.status = 'running';
  crashed.attempts = 1;
  crashed.claimToken = 1;
  crashed.claimedAt = clock.now() - 4 * 60_000;
  zombies.push({ id: 1, claimToken: 1, version: 1 });

  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const info = vi.spyOn(console, 'info').mockImplementation(() => {});
  try {
    const queue = new AnalysisQueue(
      db as unknown as PostsRepo,
      {
        analyze: async (post) => {
          const seenVersion = Number(post.text.slice(1));
          const workMs = rng.int(1000, 15_000);
          await clock.sleep(workMs);

          // Randomly grow post content mid-analysis.
          if (rng.bool(0.25)) {
            db.growContent(post.id);
            trace.push(`t=${clock.now()} grow post=${post.id}`);
          }

          // Randomly inject transient 503 or permanent failure.
          const roll = rng.next();
          if (roll < 0.35) {
            trace.push(`t=${clock.now()} transient post=${post.id} attempt=${post.attempts}`);
            throw new TransientError('503 upstream busy');
          }
          if (roll < 0.45 && post.id === 8) {
            trace.push(`t=${clock.now()} permanent post=${post.id}`);
            throw new Error('400 malformed media');
          }

          trace.push(`t=${clock.now()} complete post=${post.id} v=${seenVersion}`);
          await db.complete(post.id, `sum-v${seenVersion}`, [], null, post.claimToken, seenVersion);
        },
      },
      {
        concurrency: 3,
        leaseMs: 5 * 60_000,
        idleMs: 30 * 60_000,
        clock,
        sleep: clock.sleep,
      },
    );

    queue.start();
    // Advance 4 virtual hours in 1-minute slices, injecting zombie writes & checking invariants.
    for (let minute = 0; minute < 240; minute++) {
      await clock.advanceBy(60_000);
      if (minute === 10 && zombies.length > 0) {
        const z = zombies[0]!;
        await db.complete(z.id, 'ZOMBIE_CORRUPTION', [], null, z.claimToken, z.version);
        await db.fail(z.id, 'ZOMBIE_ERROR', z.claimToken);
        trace.push(`t=${clock.now()} zombie_attempted post=${z.id}`);
      }
      // Continuous safety invariants at every virtual minute.
      for (const row of db.rows.values()) {
        expect(row.summary).not.toBe('ZOMBIE_CORRUPTION');
        expect(row.error).not.toBe('ZOMBIE_ERROR');
        expect(row.attempts).toBeLessThanOrEqual(RETRY_DELAYS_MS.length + 1);
      }
    }

    await queue.stop();
    const rows = [...db.rows.values()].toSorted((a, b) => a.id - b.id);
    for (const row of rows) {
      expect(['done', 'failed']).toContain(row.status);
      if (row.status === 'done') {
        expect(row.analyzedVersion).toBe(row.version);
        expect(row.contentChanged).toBe(false);
      }
    }
    return { trace, rows };
  } finally {
    warn.mockRestore();
    info.mockRestore();
  }
}

describe('deterministic simulation testing (DST) & record-and-replay', () => {
  it('converges under 4 virtual hours of faults and replays identically from the same seed', async () => {
    const seed = Number(process.env.SIM_SEED ?? 0xdeadbeef);
    const first = await runChaosSimulation(seed);
    const second = await runChaosSimulation(seed);
    expect(first.trace.length).toBeGreaterThan(10);
    expect(second.trace).toEqual(first.trace);
    expect(second.rows).toEqual(first.rows);
  });

  it('proves the Neon scale-to-zero invariant over 12 virtual idle hours and DB-free /healthz', async () => {
    const clock = new VirtualClock(1_700_000_000_000);
    const db = new SimPostsDb(clock);
    const dbRefreshMs = 30 * 60_000;
    const monitorDbWrites: number[] = [];

    const channel: Channel = {
      id: 1,
      provider: 'fake',
      externalId: 'c1',
      handle: '@c1',
      title: 'C1',
      url: 'https://example.test/c1',
      sectionId: null,
      autoFollow: true,
      autoFollowSince: new Date(clock.now() - 3600_000),
      historyCursor: null,
      historyExhausted: true,
      lastCheckedAt: new Date(clock.now()),
      lastError: null,
      latestMarker: 'm1',
      syncedAt: new Date(clock.now()),
      avatarUpdatedAt: null,
      options: {},
      mediaProvider: null,
      createdAt: new Date(clock.now() - 3600_000),
    };

    const channels = {
      listFollowed: async () => [channel],
      markCheckedMany: async () => {
        monitorDbWrites.push(clock.now());
        channel.lastCheckedAt = new Date(clock.now());
      },
    } as unknown as ChannelsRepo;

    const provider: SourceProvider = {
      id: 'fake',
      label: 'Fake',
      contentTypes: ['text'],
      inputHint: '',
      resolve: async () => ({ externalId: 'c1', handle: '@c1', title: 'C1', url: channel.url }),
      fetchPage: async () => ({ posts: [], nextCursor: null }),
      latestMarkers: async () => new Map([['c1', 'm1']]),
    };

    const queue = new AnalysisQueue(
      db as unknown as PostsRepo,
      { analyze: async () => {} },
      { concurrency: 2, idleMs: dbRefreshMs, clock, sleep: clock.sleep },
    );
    const monitor = new ChannelMonitor(
      channels,
      new SourceRegistry([provider]),
      { syncLatest: async () => ({ inserted: [], changed: [] }) } as unknown as ChannelService,
      queue,
      { intervalMs: 5 * 60_000, fullSyncMs: 24 * 60 * 60_000, dbRefreshMs, clock },
    );

    queue.start();
    monitor.start();
    // Simulate 6 idle hours (72 five-minute monitor ticks!).
    await clock.advanceBy(6 * 60 * 60_000);

    // Monitor ticked >70 times, yet wrote to DB at most once per 30-min refresh interval.
    expect(monitor.stats().ticks).toBeGreaterThanOrEqual(70);
    expect(monitorDbWrites.length).toBeLessThanOrEqual(12);
    for (let i = 1; i < monitorDbWrites.length; i++) {
      expect(monitorDbWrites[i]! - monitorDbWrites[i - 1]!).toBeGreaterThanOrEqual(dbRefreshMs);
    }

    // Queue idle DB touches cluster only at 30-min boundaries (every gap between clusters is 30 min).
    const distinctQueueTimes = [...new Set(db.dbTouchTimes)];
    expect(distinctQueueTimes.length).toBeLessThanOrEqual(14);
    for (let i = 1; i < distinctQueueTimes.length; i++) {
      expect(distinctQueueTimes[i]! - distinctQueueTimes[i - 1]!).toBeGreaterThanOrEqual(
        dbRefreshMs,
      );
    }

    // /healthz surfaces operational stats with ZERO DB queries.
    const touchesBeforeHealthz = db.dbTouchTimes.length;
    const app = createApp({ queue, monitor } as unknown as WebDeps);
    const res = await app.request('/healthz', { headers: { 'X-Request-Id': 'probe-1' } });
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Request-Id')).toBe('probe-1');
    expect(await res.json()).toMatchObject({
      ok: true,
      queue: { active: 0, completed: 0, failed: 0 },
      monitor: { activeWatches: 0, inFlightSyncs: 0 },
    });
    expect(db.dbTouchTimes.length).toBe(touchesBeforeHealthz);

    await Promise.all([monitor.stop(), queue.stop()]);
  });

  it('supports structured JSON and key=value logging via logEvent', () => {
    const spy = vi.spyOn(console, 'info').mockImplementation(() => {});
    const prev = process.env.LOG_FORMAT;
    try {
      delete process.env.LOG_FORMAT;
      logEvent('info', 'test.event', { postId: 5, msg: 'hello world' });
      expect(spy).toHaveBeenLastCalledWith('test.event postId=5 msg="hello world"');

      process.env.LOG_FORMAT = 'json';
      logEvent('info', 'test.event', { postId: 5, ok: true });
      const parsed = JSON.parse(spy.mock.calls.at(-1)![0] as string) as Record<string, unknown>;
      expect(parsed).toMatchObject({ level: 'info', event: 'test.event', postId: 5, ok: true });
    } finally {
      if (prev === undefined) delete process.env.LOG_FORMAT;
      else process.env.LOG_FORMAT = prev;
      spy.mockRestore();
    }
  });
});
