import type { ChannelService } from '../channels/channel-service.js';
import type { ChannelsRepo } from '../db/channels-repo.js';
import type { Channel } from '../domain/models.js';
import { type Clock, systemClock } from '../lib/clock.js';
import { errorFields, logEvent, withLogContext } from '../lib/log.js';
import { WaitError } from '../lib/request-gate.js';
import type { SourceProvider } from '../sources/source-provider.js';
import type { SourceRegistry } from '../sources/source-registry.js';

export interface Enqueuer {
  /** Queues the channel's posts due for analysis (see `PostsRepo.queueFollowed`). */
  queueFollowed(channelId: number): Promise<number>;
}

export interface MonitorStats {
  activeWatches: number;
  inFlightSyncs: number;
  ticks: number;
  lastTickAt: string | null;
}

export interface MonitorOptions {
  intervalMs: number;
  /** Full sync at least this often even when markers say nothing changed (missed pushes, feed lag). */
  fullSyncMs?: number;
  /** Pushes for one channel within this window collapse into one sync (albums arrive as several). */
  pushDebounceMs?: number;
  /**
   * Granularity of idle database writes: "last checked" times are written only when this old
   * (or when the database is in use anyway), and full syncs due within this window run together,
   * so an idle monitor lets Neon scale to zero between ticks.
   */
  dbRefreshMs?: number;
  clock?: Clock;
}

const FULL_SYNC_MS = 6 * 60 * 60_000;
const PUSH_DEBOUNCE_MS = 2_000;
const DB_REFRESH_MS = 30 * 60_000;
const WATCH_RETRY_MS = [5_000, 15_000, 60_000, 300_000];
/** Retry delays of a channel whose automatic sync failed; the last one repeats. */
const SYNC_RETRY_MS = [15, 30, 60, 120, 240, 360].map((minutes) => minutes * 60_000);
/** Retry delays of a failed subscribe (join); the last one repeats. */
const SUBSCRIBE_RETRY_MS = [5 * 60_000, 30 * 60_000, 2 * 60 * 60_000, 6 * 60 * 60_000];
/**
 * A push stream silent for this long is treated as dead and reopened. The Telegram proxy pings
 * idle streams every 15 s (at most every 45 s, `TELEGRAM_UPDATES_PING_INTERVAL`).
 */
const WATCH_IDLE_MS = 2 * 60_000;
/** A burst of pushes delays its sync by at most this many debounce windows. */
const PUSH_DEBOUNCE_MAX = 10;

/**
 * Keeps auto-followed channels current with as few source calls as possible: each tick asks
 * every source for cheap, batched newest-item markers and fully syncs only channels whose
 * marker changed; sources that push (Telegram) trigger a sync of exactly that channel.
 * A tick where nothing changed issues no database query (followed channels come from the repo's
 * in-memory cache), so Neon can suspend the compute while the feed stays as fresh.
 */
export class ChannelMonitor {
  private timer: NodeJS.Timeout | null = null;
  private tick: Promise<void> = Promise.resolve();
  private stopped = false;
  private readonly fullSyncMs: number;
  private readonly pushDebounceMs: number;
  private readonly dbRefreshMs: number;
  private readonly clock: Clock;
  private tickCount = 0;
  private lastTickAt: number | null = null;
  /** Per channel: the running sync, and whether another one was requested meanwhile. */
  private readonly running = new Map<number, Promise<number>>();
  private readonly again = new Set<number>();
  /** Per channel whose automatic syncs fail: failures in a row, and when to try again. */
  private readonly backoffs = new Map<number, { failures: number; retryAt: number }>();
  /** Per source that asked to wait or was down: the channel its last tick stopped at. */
  private readonly stoppedAt = new Map<string, number>();
  private readonly debounce = new Map<
    string,
    { timeout: NodeJS.Timeout; marker: string | null; since: number }
  >();
  /** Per pushing source: the channels watched and the open stream. */
  private readonly watches = new Map<string, { key: string; abort: AbortController }>();
  /** Per channel: subscribed, or failed attempts and when to retry. */
  private readonly subscriptions = new Map<
    number,
    { state: 'subscribed' } | { state: 'backoff'; failures: number; retryAt: number }
  >();

  constructor(
    private readonly channels: ChannelsRepo,
    private readonly sources: SourceRegistry,
    private readonly service: ChannelService,
    private readonly queue: Enqueuer,
    private readonly options: MonitorOptions,
  ) {
    this.fullSyncMs = options.fullSyncMs ?? FULL_SYNC_MS;
    this.pushDebounceMs = options.pushDebounceMs ?? PUSH_DEBOUNCE_MS;
    this.dbRefreshMs = options.dbRefreshMs ?? DB_REFRESH_MS;
    this.clock = options.clock ?? systemClock;
  }

  /** In-memory operational counters (zero DB queries; safe for frequent `/healthz` probes). */
  stats(): MonitorStats {
    return {
      activeWatches: this.watches.size,
      inFlightSyncs: this.running.size,
      ticks: this.tickCount,
      lastTickAt: this.lastTickAt === null ? null : new Date(this.lastTickAt).toISOString(),
    };
  }

  start(): void {
    this.stopped = false;
    const run = () => {
      this.tick = this.runOnce()
        .catch((error: unknown) => logEvent('error', 'monitor.tick_failed', errorFields(error)))
        .finally(() => {
          if (!this.stopped) this.timer = this.clock.setTimeout(run, this.options.intervalMs);
        });
    };
    this.timer = this.clock.setTimeout(run, 0);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) this.clock.clearTimeout(this.timer);
    this.timer = null;
    for (const { timeout } of this.debounce.values()) this.clock.clearTimeout(timeout);
    this.debounce.clear();
    for (const { abort } of this.watches.values()) abort.abort();
    this.watches.clear();
    await this.tick;
    await Promise.allSettled(this.running.values());
  }

  async runOnce(): Promise<void> {
    const started = this.clock.now();
    const followed = await this.channels.listFollowed();
    const now = this.clock.now();
    this.tickCount++;
    this.lastTickAt = now;
    const age = (channel: Channel) =>
      channel.syncedAt ? now - channel.syncedAt.getTime() : Infinity;
    // Once one full sync is due, also run those due soon: one database burst instead of many.
    // A channel that keeps failing is retried on its own schedule and doesn't count.
    const anyDue = followed.some((c) => c.lastError === null && age(c) >= this.fullSyncMs);
    const fullSyncAge = anyDue ? this.fullSyncMs - this.dbRefreshMs : this.fullSyncMs;
    const due = (channel: Channel) => age(channel) >= fullSyncAge;
    const byProvider = Map.groupBy(followed, (channel) => channel.provider);
    const ids = new Set(followed.map((channel) => channel.id));
    for (const id of this.backoffs.keys()) if (!ids.has(id)) this.backoffs.delete(id);
    const unchanged: Channel[] = [];
    let synced = false;
    for (const provider of this.sources.list()) {
      if (this.stopped) return;
      const channels = byProvider.get(provider.id) ?? [];
      this.ensureWatch(provider, channels);
      const ready = channels.filter((channel) => !this.backingOff(channel.id));
      if (ready.length === 0) continue;
      const result = await this.poll(provider, ready, due);
      unchanged.push(...result.unchanged);
      synced ||= result.synced;
    }
    if (this.checkedWriteNeeded(unchanged, synced, now))
      await this.channels.markCheckedMany(unchanged.map((channel) => channel.id));
    logEvent('debug', 'monitor.tick', {
      followed: followed.length,
      unchanged: unchanged.length,
      durationMs: this.clock.now() - started,
    });
  }

  /**
   * "Last checked" is informational: write it when the database is in use anyway or the stored
   * time is a refresh interval old, not on every idle tick.
   */
  private checkedWriteNeeded(unchanged: Channel[], synced: boolean, now: number): boolean {
    if (unchanged.length === 0) return false;
    return (
      synced ||
      unchanged.some(
        (channel) =>
          !channel.lastCheckedAt || now - channel.lastCheckedAt.getTime() >= this.dbRefreshMs,
      )
    );
  }

  /** The follow mode changed: join if needed and restart pushes with the new channel set. */
  async followChanged(channel: Channel): Promise<void> {
    // A sync under way began in the old mode and would not queue what it stores: sync once more.
    if (channel.autoFollowSince && this.running.has(channel.id)) this.again.add(channel.id);
    this.backoffs.delete(channel.id);
    const provider = this.sources.get(channel.provider);
    // An explicit choice retries a join that failed before.
    if (channel.autoFollow && this.subscriptions.get(channel.id)?.state !== 'subscribed')
      this.subscriptions.delete(channel.id);
    if (channel.autoFollow) await this.subscribe(provider, channel);
    if (this.stopped) return;
    const followed = await this.channels.listFollowed();
    this.ensureWatch(
      provider,
      followed.filter((other) => other.provider === provider.id),
    );
  }

  /**
   * Syncs one channel now, whatever its backoff (manual refresh); new posts are queued when the
   * channel analyzes them.
   */
  check(channel: Channel, marker: string | null = null): Promise<number> {
    return this.sync(channel, marker, () => {});
  }

  /** Settings changed (a key, a token): what failed may work now. */
  retryFailed(): void {
    this.backoffs.clear();
  }

  /** `onFailure` belongs to the sync it starts; a caller that joins a running one adds none. */
  private sync(
    channel: Channel,
    marker: string | null,
    onFailure: (error: unknown) => void,
  ): Promise<number> {
    const running = this.running.get(channel.id);
    if (running) {
      // Posts may land after the running sync fetched; sync once more when it ends.
      this.again.add(channel.id);
      return running;
    }
    const sync = this.syncAndQueue(channel, marker)
      .then(
        (inserted) => {
          this.backoffs.delete(channel.id);
          return inserted;
        },
        (error: unknown) => {
          // Another attempt right away would fail the same way.
          this.again.delete(channel.id);
          onFailure(error);
          throw error;
        },
      )
      .finally(() => {
        this.running.delete(channel.id);
        if (this.again.delete(channel.id)) void this.recheck(channel.id);
      });
    this.running.set(channel.id, sync);
    return sync;
  }

  private backingOff(id: number): boolean {
    return (this.backoffs.get(id)?.retryAt ?? 0) > this.clock.now();
  }

  /** An automatic sync failed: try the channel again later, unless its source is at fault. */
  private syncFailed(channel: Channel, error: unknown, sourceFailed = false): void {
    if (!sourceFailed && !(error instanceof WaitError)) {
      const failures = (this.backoffs.get(channel.id)?.failures ?? 0) + 1;
      const delay = SYNC_RETRY_MS[Math.min(failures, SYNC_RETRY_MS.length) - 1]!;
      this.backoffs.set(channel.id, { failures, retryAt: this.clock.now() + delay });
    }
    logEvent('warn', 'monitor.sync_failed', {
      provider: channel.provider,
      channelId: channel.id,
      failures: this.backoffs.get(channel.id)?.failures,
      ...errorFields(error),
    });
  }

  private async poll(
    provider: SourceProvider,
    channels: Channel[],
    due: (channel: Channel) => boolean,
  ): Promise<{ unchanged: Channel[]; synced: boolean }> {
    const checked = await this.markers(provider, channels);
    const markers = checked ?? new Map<string, string | null>();
    // After the channel the last tick stopped at, so one that always fails can't starve the rest.
    const from = channels.findIndex((channel) => channel.id === this.stoppedAt.get(provider.id));
    this.stoppedAt.delete(provider.id);
    const unchanged: Channel[] = [];
    let synced = false;
    const now = this.clock.now();
    for (const channel of [...channels.slice(from + 1), ...channels.slice(0, from + 1)]) {
      if (this.stopped) break;
      const marker = markers.get(channel.externalId) ?? null;
      if (marker === null) {
        // The source can't vouch for this channel (not joined yet, no batched check, or the check
        // failed): sync on the slower refresh cadence instead of every tick.
        const failed = !markers.has(channel.externalId);
        // Joining helps only a channel the source answered for.
        if (!failed) await this.subscribe(provider, channel);
        const age = channel.syncedAt ? now - channel.syncedAt.getTime() : Infinity;
        if (age < this.dbRefreshMs && channel.lastError === null && !due(channel)) {
          if (!failed) unchanged.push(channel);
          continue;
        }
      } else if (marker === channel.latestMarker && !due(channel)) {
        unchanged.push(channel);
        continue;
      }
      try {
        await this.sync(channel, marker, (error) =>
          this.syncFailed(channel, error, checked === null),
        );
        synced = true;
      } catch (error) {
        // The other channels would only be refused, or fail, as well.
        if (error instanceof WaitError || checked === null) {
          this.stoppedAt.set(provider.id, channel.id);
          break;
        }
      }
    }
    return { unchanged, synced };
  }

  /** Null when the check failed as a whole: the source is at fault, not its channels. */
  private async markers(
    provider: SourceProvider,
    channels: Channel[],
  ): Promise<Map<string, string | null> | null> {
    if (!provider.latestMarkers) return new Map(channels.map((c) => [c.externalId, null]));
    try {
      return await provider.latestMarkers(channels);
    } catch (error) {
      logEvent('warn', 'monitor.markers_failed', { provider: provider.id, ...errorFields(error) });
      return null;
    }
  }

  /** Best effort, once per channel per process when it works; failures retry with backoff. */
  private async subscribe(provider: SourceProvider, channel: Channel): Promise<void> {
    if (!provider.subscribe) return;
    const current = this.subscriptions.get(channel.id);
    if (current?.state === 'subscribed' || (current && this.clock.now() < current.retryAt)) return;
    try {
      await provider.subscribe(channel);
      this.subscriptions.set(channel.id, { state: 'subscribed' });
    } catch (error) {
      const before = current?.state === 'backoff' ? current.failures : 0;
      const waiting = error instanceof WaitError;
      const failures = waiting ? before : before + 1;
      const delay = waiting
        ? Math.max(0, error.until - this.clock.now())
        : SUBSCRIBE_RETRY_MS[Math.min(failures, SUBSCRIBE_RETRY_MS.length) - 1]!;
      this.subscriptions.set(channel.id, {
        state: 'backoff',
        failures,
        retryAt: this.clock.now() + delay,
      });
      logEvent('warn', 'monitor.subscribe_failed', {
        provider: provider.id,
        channelId: channel.id,
        failures,
        delayMs: delay,
        ...errorFields(error),
      });
    }
  }

  /**
   * Syncs, then queues every post the channel analyzes that is still waiting (not only
   * this sync's: a crash or failed sync may have left some) and the ones whose content grew.
   */
  private async syncAndQueue(channel: Channel, marker: string | null): Promise<number> {
    const started = this.clock.now();
    const { inserted } = await this.service.syncLatest(channel, marker);
    const queued = channel.autoFollowSince ? await this.queue.queueFollowed(channel.id) : 0;
    logEvent('info', 'monitor.sync', {
      provider: channel.provider,
      channelId: channel.id,
      inserted: inserted.length,
      queued,
      durationMs: this.clock.now() - started,
    });
    return inserted.length;
  }

  private async recheck(id: number, marker: string | null = null): Promise<void> {
    // The first tick after the backoff finds the marker changed.
    if (this.backingOff(id)) return;
    try {
      const channel = await this.channels.get(id);
      if (!channel || this.stopped) return;
      const synced = this.sync(channel, marker, (error) => this.syncFailed(channel, error));
      await synced.catch(() => {});
    } catch (error) {
      logEvent('warn', 'monitor.recheck_failed', { channelId: id, ...errorFields(error) });
    }
  }

  /** Keeps one push stream per source open for exactly its followed channels. */
  private ensureWatch(provider: SourceProvider, channels: Channel[]): void {
    if (!provider.watch) return;
    const key = channels
      .map((channel) => channel.externalId)
      .toSorted()
      .join(',');
    const current = this.watches.get(provider.id);
    if (current?.key === key) return;
    current?.abort.abort();
    this.watches.delete(provider.id);
    if (channels.length === 0) return;
    const abort = new AbortController();
    this.watches.set(provider.id, { key, abort });
    void withLogContext({}, () => this.watchLoop(provider, channels, abort.signal));
  }

  private async watchLoop(
    provider: SourceProvider,
    channels: Channel[],
    signal: AbortSignal,
  ): Promise<void> {
    const ids = new Map(channels.map((channel) => [channel.externalId, channel.id]));
    let failures = 0;
    while (!signal.aborted) {
      const opened = this.clock.now();
      let resumeAt = 0;
      try {
        await provider.watch!(
          channels,
          (externalId, marker) => {
            const id = ids.get(externalId);
            if (id !== undefined) this.pushed(provider.id, id, marker);
          },
          signal,
          WATCH_IDLE_MS,
        );
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof WaitError) resumeAt = error.until;
        logEvent('warn', 'monitor.stream_failed', { provider: provider.id, ...errorFields(error) });
      }
      if (signal.aborted) return;
      // A stream that stayed up a while was healthy: retry quickly.
      failures = this.clock.now() - opened > 60_000 ? 0 : failures + 1;
      const delay = Math.max(
        WATCH_RETRY_MS[Math.min(failures, WATCH_RETRY_MS.length - 1)]!,
        resumeAt - this.clock.now(),
      );
      logEvent('info', 'monitor.reconnect', {
        provider: provider.id,
        failures,
        delayMs: delay,
        durationMs: this.clock.now() - opened,
      });
      await new Promise<void>((resolve) => {
        const onAbort = () => (this.clock.clearTimeout(timeout), resolve());
        const timeout = this.clock.setTimeout(() => {
          signal.removeEventListener('abort', onAbort);
          resolve();
        }, delay);
        signal.addEventListener('abort', onAbort, { once: true });
      });
    }
  }

  /**
   * The sync runs after the burst settles (or once it has lasted `PUSH_DEBOUNCE_MAX` windows,
   * for chats that never pause) and records the newest pushed marker.
   */
  private pushed(providerId: string, id: number, marker: string | null): void {
    const key = `${providerId}:${id}`;
    const pending = this.debounce.get(key);
    const since = pending?.since ?? this.clock.now();
    if (pending) this.clock.clearTimeout(pending.timeout);
    const wait = Math.max(
      0,
      Math.min(
        this.pushDebounceMs,
        since + this.pushDebounceMs * PUSH_DEBOUNCE_MAX - this.clock.now(),
      ),
    );
    const timeout = this.clock.setTimeout(() => {
      this.debounce.delete(key);
      void this.recheck(id, marker);
    }, wait);
    this.debounce.set(key, { timeout, marker, since });
  }
}
