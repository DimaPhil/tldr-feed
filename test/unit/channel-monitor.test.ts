import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChannelService } from '../../src/channels/channel-service.js';
import type { ChannelsRepo } from '../../src/db/channels-repo.js';
import type { Channel } from '../../src/domain/models.js';
import { ChannelMonitor } from '../../src/monitor/channel-monitor.js';
import type { SourceProvider } from '../../src/sources/source-provider.js';
import type { SourceRegistry } from '../../src/sources/source-registry.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const ago = (ms: number) => new Date(Date.now() - ms);
/** Every listed channel reports marker `m1`, i.e. unchanged for the default channel. */
const unchangedMarkers =
  (...ids: number[]) =>
  async () =>
    new Map(ids.map((id) => [`ext${id}`, 'm1'] as [string, string]));

function channel(id: number, overrides: Partial<Channel> = {}): Channel {
  return {
    id,
    provider: 'tg',
    externalId: `ext${id}`,
    handle: `@c${id}`,
    autoFollow: true,
    autoFollowSince: new Date(0),
    latestMarker: 'm1',
    syncedAt: new Date(),
    lastCheckedAt: new Date(),
    lastError: null,
    ...overrides,
  } as Channel;
}

function setup(channels: Channel[], provider: Partial<SourceProvider> = {}) {
  const repo = {
    listFollowed: vi.fn(async () => channels),
    get: vi.fn(async (id: number) => channels.find((c) => c.id === id) ?? null),
    markCheckedMany: vi.fn(async () => {}),
  };
  const synced: { id: number; marker: string | null }[] = [];
  let release: (() => void) | undefined;
  let hold = false;
  const service = {
    syncLatest: vi.fn(async (c: Channel, marker: string | null) => {
      synced.push({ id: c.id, marker });
      if (hold) await new Promise<void>((resolve) => (release = resolve));
      return { inserted: [], changed: [] as number[] };
    }),
  };
  const queue = { queueFollowed: vi.fn(async () => 0) };
  const source = { id: 'tg', ...provider } as SourceProvider;
  const monitor = new ChannelMonitor(
    repo as unknown as ChannelsRepo,
    { list: () => [source], get: () => source } as unknown as SourceRegistry,
    service as unknown as ChannelService,
    queue,
    { intervalMs: HOUR, pushDebounceMs: 10 },
  );
  return {
    monitor,
    repo,
    service,
    queue,
    synced,
    holdSyncs: () => (hold = true),
    release: () => release?.(),
  };
}

describe('ChannelMonitor', () => {
  // A failed assertion must not leak fake timers or spies into the next test.
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('fully syncs only channels whose marker changed', async () => {
    const latestMarkers = vi.fn(
      async () =>
        new Map([
          ['ext1', 'm1'],
          ['ext2', 'm2'],
        ]),
    );
    const { monitor, repo, synced } = setup([channel(1), channel(2)], { latestMarkers });
    await monitor.runOnce();
    expect(latestMarkers).toHaveBeenCalledTimes(1);
    expect(synced).toEqual([{ id: 2, marker: 'm2' }]);
    expect(repo.markCheckedMany).toHaveBeenCalledWith([1]);
  });

  it('issues no database writes on a tick where nothing changed', async () => {
    const { monitor, repo, synced } = setup([channel(1), channel(2)], {
      latestMarkers: unchangedMarkers(1, 2),
    });
    await monitor.runOnce();
    expect(synced).toEqual([]);
    expect(repo.markCheckedMany).not.toHaveBeenCalled();
  });

  it('writes "last checked" once it is a refresh interval old, and never just to clear an error', async () => {
    const markers = unchangedMarkers(1, 2);
    const stale = setup([channel(1), channel(2, { lastCheckedAt: ago(31 * MINUTE) })], {
      latestMarkers: markers,
    });
    await stale.monitor.runOnce();
    expect(stale.repo.markCheckedMany).toHaveBeenCalledWith([1, 2]);

    // An error recorded by "load more" stays until a sync succeeds; unchanged means no write.
    const failed = setup([channel(1), channel(2, { lastError: 'boom' })], {
      latestMarkers: markers,
    });
    await failed.monitor.runOnce();
    expect(failed.repo.markCheckedMany).not.toHaveBeenCalled();
  });

  it('queues the channel’s waiting posts after a sync of a followed channel', async () => {
    const { monitor, service, queue } = setup([channel(1)]);
    service.syncLatest.mockResolvedValueOnce({ inserted: [{ id: 9 }], changed: [4] } as never);
    await monitor.check(channel(1));
    expect(queue.queueFollowed).toHaveBeenCalledWith(1);
    // Also after a sync that stored nothing: earlier posts may still be waiting.
    await monitor.check(channel(1));
    expect(queue.queueFollowed).toHaveBeenLastCalledWith(1);
    await monitor.check(channel(2, { autoFollow: false, autoFollowSince: null }));
    // Kept up to date only: synced, never queued.
    await monitor.check(channel(3, { autoFollowSince: null }));
    expect(queue.queueFollowed).toHaveBeenCalledTimes(2);
  });

  it('survives a failing tick and schedules the next one', async () => {
    vi.useFakeTimers();
    const { monitor, repo } = setup([channel(1)], { latestMarkers: unchangedMarkers(1) });
    repo.listFollowed.mockRejectedValueOnce(new Error('connection reset'));
    monitor.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(repo.listFollowed).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(repo.listFollowed).toHaveBeenCalledTimes(2);
    await monitor.stop();
    vi.useRealTimers();
  });

  it('batches full syncs due within the refresh window', async () => {
    const { monitor, synced } = setup(
      [
        channel(1, { syncedAt: ago(6 * HOUR + MINUTE) }),
        channel(2, { syncedAt: ago(5 * HOUR + 45 * MINUTE) }),
        channel(3, { syncedAt: ago(HOUR) }),
      ],
      { latestMarkers: unchangedMarkers(1, 2, 3) },
    );
    await monitor.runOnce();
    expect(synced.map((s) => s.id)).toEqual([1, 2]);
  });

  it('does not pull full syncs forward for a channel that keeps failing', async () => {
    const { monitor, synced } = setup(
      [
        channel(1, { syncedAt: ago(9 * HOUR), lastError: 'gone', latestMarker: null }),
        channel(2, { syncedAt: ago(5 * HOUR + 45 * MINUTE) }),
      ],
      { latestMarkers: unchangedMarkers(2) },
    );
    await monitor.runOnce();
    expect(synced.map((s) => s.id)).toEqual([1]);
  });

  it('still syncs unchanged channels when the last full sync is old', async () => {
    const stale = channel(1, { syncedAt: new Date(Date.now() - 7 * HOUR) });
    const { monitor, synced } = setup([stale], {
      latestMarkers: async () => new Map([['ext1', 'm1']]),
    });
    await monitor.runOnce();
    expect(synced).toEqual([{ id: 1, marker: 'm1' }]);
  });

  it('subscribes channels without a marker once, and syncs them on the refresh cadence', async () => {
    const subscribe = vi.fn(async () => {});
    const noMarker = { latestMarkers: async () => new Map([['ext1', null]]), subscribe };
    const fresh = setup([channel(1)], noMarker);
    await fresh.monitor.runOnce();
    await fresh.monitor.runOnce();
    expect(subscribe).toHaveBeenCalledTimes(1);
    expect(fresh.synced).toHaveLength(0);

    const old = setup([channel(1, { syncedAt: ago(31 * MINUTE) })], noMarker);
    await old.monitor.runOnce();
    expect(old.synced).toHaveLength(1);
  });

  it('retries a failed subscribe only after a backoff', async () => {
    const subscribe = vi.fn(async () => {
      throw new Error('FLOOD_WAIT');
    });
    const { monitor } = setup([channel(1)], {
      latestMarkers: async () => new Map([['ext1', null]]),
      subscribe,
    });
    await monitor.runOnce();
    await monitor.runOnce();
    expect(subscribe).toHaveBeenCalledTimes(1);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 6 * MINUTE);
    await monitor.runOnce();
    expect(subscribe).toHaveBeenCalledTimes(2);
  });

  it('collapses a burst of pushes into one sync that records the newest marker', async () => {
    type Emit = (externalId: string, marker: string | null) => void;
    let emit: Emit | undefined;
    const watch = vi.fn(
      (_c: unknown, onPost: Emit, signal: AbortSignal) =>
        new Promise<void>((resolve) => {
          emit = onPost;
          signal.addEventListener('abort', () => resolve());
        }),
    );
    const { monitor, synced } = setup([channel(1)], {
      latestMarkers: async () => new Map([['ext1', 'm1']]),
      watch,
    });
    monitor.start();
    await vi.waitFor(() => expect(watch).toHaveBeenCalledTimes(1));
    emit!('ext1', '7');
    emit!('ext1', '8');
    emit!('unknown', '9');
    await vi.waitFor(() => expect(synced).toEqual([{ id: 1, marker: '8' }]));
    await monitor.stop();
  });

  it('runs one more sync when asked while a sync is in flight', async () => {
    const { monitor, synced, holdSyncs, release } = setup([channel(1)]);
    holdSyncs();
    const first = monitor.check(channel(1));
    const second = monitor.check(channel(1));
    expect(second).toBe(first);
    release();
    await first;
    await vi.waitFor(() => expect(synced).toHaveLength(2));
    release();
  });

  it('queues posts stored by a sync that began before analysis was chosen', async () => {
    const analyzing = channel(1);
    const { monitor, queue, synced, holdSyncs, release } = setup([analyzing]);
    holdSyncs();
    const sync = monitor.check(channel(1, { autoFollowSince: null }));
    await monitor.followChanged(analyzing);
    release();
    await sync;
    expect(queue.queueFollowed).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(synced).toHaveLength(2));
    release();
    await vi.waitFor(() => expect(queue.queueFollowed).toHaveBeenCalledWith(1));
    await monitor.stop();
  });
});
