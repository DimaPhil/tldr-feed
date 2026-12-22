import type { ChannelService } from '../channels/channel-service.js';
import type { ChannelsRepo } from '../db/channels-repo.js';
import type { Channel } from '../domain/models.js';
import { type Clock, systemClock } from '../lib/clock.js';
import { errorFields, logEvent, withLogContext } from '../lib/log.js';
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
    // A failed sync stores no marker, so that channel is retried every tick and doesn't count.
    const anyDue = followed.some((c) => c.lastError === null && age(c) >= this.fullSyncMs);
    const fullSyncAge = anyDue ? this.fullSyncMs - this.dbRefreshMs : this.fullSyncMs;
    const due = (channel: Channel) => age(channel) >= fullSyncAge;
    const byProvider = Map.groupBy(followed, (channel) => channel.provider);
    const unchanged: Channel[] = [];
    let synced = false;
    for (const provider of this.sources.list()) {
      if (this.stopped) return;
      const channels = byProvider.get(provider.id) ?? [];
      this.ensureWatch(provider, channels);
      if (channels.length === 0) continue;
      const result = await this.poll(provider, channels, due);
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

  /** Syncs one channel now (manual refresh); new posts are queued when the channel analyzes them. */
  check(channel: Channel, marker: string | null = null): Promise<number> {
    const running = this.running.get(channel.id);
    if (running) {
      // Posts may land after the running sync fetched; sync once more when it ends.
      this.again.add(channel.id);
      return running;
    }
    const sync = this.syncAndQueue(channel, marker).finally(() => {
      this.running.delete(channel.id);
      if (this.again.delete(channel.id)) void this.recheck(channel.id);
    });
    this.running.set(channel.id, sync);
    return sync;
  }

  private async poll(
    provider: SourceProvider,
    channels: Channel[],
    due: (channel: Channel) => boolean,
  ): Promise<{ unchanged: Channel[]; synced: boolean }> {
    const markers = await this.markers(provider, channels);
    const unchanged: Channel[] = [];
    let synced = false;
    const now = this.clock.now();
    for (const channel of channels) {
      if (this.stopped) break;
      const marker = markers.get(channel.externalId) ?? null;
      if (marker === null) {
        // The source can't vouch for this channel (not joined yet, no batched check): join if
        // possible and sync on the slower refresh cadence instead of every tick.
        await this.subscribe(provider, channel);
        const age = channel.syncedAt ? now - channel.syncedAt.getTime() : Infinity;
        if (age < this.dbRefreshMs && channel.lastError === null && !due(channel)) {
          unchanged.push(channel);
          continue;
        }
      } else if (marker === channel.latestMarker && !due(channel)) {
        unchanged.push(channel);
        continue;
      }
      await this.check(channel, marker).then(
        () => (synced = true),
        (error: unknown) =>
          logEvent('warn', 'monitor.sync_failed', {
            provider: provider.id,
            channelId: channel.id,
            ...errorFields(error),
          }),
      );
    }
    return { unchanged, synced };
  }

  private async markers(provider: SourceProvider, channels: Channel[]) {
    if (!provider.latestMarkers) return new Map<string, string | null>();
    try {
      return await provider.latestMarkers(channels);
    } catch (error) {
      logEvent('warn', 'monitor.markers_failed', { provider: provider.id, ...errorFields(error) });
      return new Map<string, string | null>();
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
      const failures = (current?.state === 'backoff' ? current.failures : 0) + 1;
      const delay = SUBSCRIBE_RETRY_MS[Math.min(failures, SUBSCRIBE_RETRY_MS.length) - 1]!;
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
    try {
      const channel = await this.channels.get(id);
      if (!channel || this.stopped) return;
      await this.check(channel, marker);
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
        logEvent('warn', 'monitor.stream_failed', { provider: provider.id, ...errorFields(error) });
      }
      if (signal.aborted) return;
      // A stream that stayed up a while was healthy: retry quickly.
      failures = this.clock.now() - opened > 60_000 ? 0 : failures + 1;
      const delay = WATCH_RETRY_MS[Math.min(failures, WATCH_RETRY_MS.length - 1)]!;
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
