import type { ChannelService } from '../channels/channel-service.js';
import type { ChannelsRepo } from '../db/channels-repo.js';
import type { Channel } from '../domain/models.js';
import { errorMessage } from '../lib/errors.js';
import type { SourceProvider } from '../sources/source-provider.js';
import type { SourceRegistry } from '../sources/source-registry.js';

export interface Enqueuer {
  enqueue(postId: number): Promise<void>;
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
}

const FULL_SYNC_MS = 6 * 60 * 60_000;
const PUSH_DEBOUNCE_MS = 2_000;
const DB_REFRESH_MS = 30 * 60_000;
const WATCH_RETRY_MS = [5_000, 15_000, 60_000, 300_000];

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
  /** Per channel: the running sync, and whether another one was requested meanwhile. */
  private readonly running = new Map<number, Promise<number>>();
  private readonly again = new Set<number>();
  private readonly debounce = new Map<string, { timeout: NodeJS.Timeout; marker: string | null }>();
  /** Per pushing source: the channels watched and the open stream. */
  private readonly watches = new Map<string, { key: string; abort: AbortController }>();
  private readonly subscribeTried = new Set<number>();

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
  }

  start(): void {
    this.stopped = false;
    const run = () => {
      this.tick = this.runOnce().finally(() => {
        if (!this.stopped) this.timer = setTimeout(run, this.options.intervalMs);
      });
    };
    this.timer = setTimeout(run, 0);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    for (const { timeout } of this.debounce.values()) clearTimeout(timeout);
    this.debounce.clear();
    for (const { abort } of this.watches.values()) abort.abort();
    this.watches.clear();
    await this.tick;
    await Promise.allSettled(this.running.values());
  }

  async runOnce(): Promise<void> {
    const followed = await this.channels.listFollowed();
    const now = Date.now();
    const age = (channel: Channel) =>
      channel.syncedAt ? now - channel.syncedAt.getTime() : Infinity;
    // Once one full sync is due, also run those due soon: one database burst instead of many.
    // Failing channels are retried every tick anyway, so they don't trigger it.
    const anyDue = followed.some((c) => c.lastError === null && age(c) >= this.fullSyncMs);
    const fullSyncAge = anyDue ? this.fullSyncMs - this.dbRefreshMs : this.fullSyncMs;
    const due = (channel: Channel) => age(channel) >= fullSyncAge;
    const byProvider = Map.groupBy(followed, (channel) => channel.provider);
    const unchanged: Channel[] = [];
    let synced = false;
    for (const provider of this.sources.list()) {
      const channels = byProvider.get(provider.id) ?? [];
      if (!this.stopped) this.ensureWatch(provider, channels);
      if (channels.length === 0) continue;
      const result = await this.poll(provider, channels, due);
      unchanged.push(...result.unchanged);
      synced ||= result.synced;
    }
    if (this.checkedWriteNeeded(unchanged, synced, now))
      await this.channels.markCheckedMany(unchanged.map((channel) => channel.id));
  }

  /**
   * "Last checked" is informational: write it when the database is in use anyway, an error must
   * be cleared, or the stored time is a refresh interval old, not on every idle tick.
   */
  private checkedWriteNeeded(unchanged: Channel[], synced: boolean, now: number): boolean {
    if (unchanged.length === 0) return false;
    return (
      synced ||
      unchanged.some(
        (channel) =>
          channel.lastError !== null ||
          !channel.lastCheckedAt ||
          now - channel.lastCheckedAt.getTime() >= this.dbRefreshMs,
      )
    );
  }

  /** Auto-follow was toggled: join if needed and restart pushes with the new channel set. */
  async followChanged(channel: Channel): Promise<void> {
    const provider = this.sources.get(channel.provider);
    if (channel.autoFollow) await this.subscribe(provider, channel);
    if (this.stopped) return;
    const followed = await this.channels.listFollowed();
    this.ensureWatch(
      provider,
      followed.filter((other) => other.provider === provider.id),
    );
  }

  /** Syncs one channel now (manual refresh); new posts are queued when auto-followed. */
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
    for (const channel of channels) {
      const marker = markers.get(channel.externalId) ?? null;
      if (marker !== null && marker === channel.latestMarker && !due(channel)) {
        unchanged.push(channel);
        continue;
      }
      // No marker: the source can't vouch for this channel (e.g. not joined yet).
      if (marker === null) await this.subscribe(provider, channel);
      await this.check(channel, marker).then(
        () => (synced = true),
        (error: unknown) =>
          console.warn(`monitor: ${channel.provider}/${channel.handle}: ${errorMessage(error)}`),
      );
    }
    return { unchanged, synced };
  }

  private async markers(provider: SourceProvider, channels: Channel[]) {
    if (!provider.latestMarkers) return new Map<string, string | null>();
    try {
      return await provider.latestMarkers(channels);
    } catch (error) {
      console.warn(`monitor: ${provider.id} change check failed: ${errorMessage(error)}`);
      return new Map<string, string | null>();
    }
  }

  /** Best effort, once per channel per process; failures fall back to full syncs. */
  private async subscribe(provider: SourceProvider, channel: Channel): Promise<void> {
    if (!provider.subscribe || this.subscribeTried.has(channel.id)) return;
    this.subscribeTried.add(channel.id);
    try {
      await provider.subscribe(channel);
    } catch (error) {
      console.warn(
        `monitor: subscribe ${channel.provider}/${channel.handle}: ${errorMessage(error)}`,
      );
    }
  }

  private async syncAndQueue(channel: Channel, marker: string | null): Promise<number> {
    const fresh = await this.service.syncLatest(channel, marker);
    const since = channel.autoFollow ? channel.autoFollowSince : null;
    const eligible = since ? fresh.filter((post) => post.publishedAt >= since) : [];
    for (const post of eligible) await this.queue.enqueue(post.id);
    return fresh.length;
  }

  private async recheck(id: number, marker: string | null = null): Promise<void> {
    const channel = await this.channels.get(id);
    if (!channel || this.stopped) return;
    await this.check(channel, marker).catch((error: unknown) =>
      console.warn(`monitor: ${channel.provider}/${channel.handle}: ${errorMessage(error)}`),
    );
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
    void this.watchLoop(provider, channels, abort.signal);
  }

  private async watchLoop(
    provider: SourceProvider,
    channels: Channel[],
    signal: AbortSignal,
  ): Promise<void> {
    const ids = new Map(channels.map((channel) => [channel.externalId, channel.id]));
    let failures = 0;
    while (!signal.aborted) {
      const opened = Date.now();
      try {
        await provider.watch!(
          channels,
          (externalId, marker) => {
            const id = ids.get(externalId);
            if (id !== undefined) this.pushed(provider.id, id, marker);
          },
          signal,
        );
      } catch (error) {
        if (signal.aborted) return;
        console.warn(`monitor: ${provider.id} push stream: ${errorMessage(error)}`);
      }
      // A stream that stayed up a while was healthy: retry quickly.
      failures = Date.now() - opened > 60_000 ? 0 : failures + 1;
      const delay = WATCH_RETRY_MS[Math.min(failures, WATCH_RETRY_MS.length - 1)]!;
      await new Promise((resolve) => {
        const timeout = setTimeout(resolve, delay);
        signal.addEventListener('abort', () => (clearTimeout(timeout), resolve(null)), {
          once: true,
        });
      });
    }
  }

  /** The sync runs after the burst settles and records the newest pushed marker. */
  private pushed(providerId: string, id: number, marker: string | null): void {
    const key = `${providerId}:${id}`;
    clearTimeout(this.debounce.get(key)?.timeout);
    const timeout = setTimeout(() => {
      this.debounce.delete(key);
      void this.recheck(id, marker);
    }, this.pushDebounceMs);
    this.debounce.set(key, { timeout, marker });
  }
}
