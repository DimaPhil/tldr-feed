import { describe, expect, it, vi } from 'vitest';
import type { ChannelService } from '../../src/channels/channel-service.js';
import type { ChannelsRepo } from '../../src/db/channels-repo.js';
import type { Channel, Post } from '../../src/domain/models.js';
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
    autoFollowSince: null,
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
      return [] as Post[];
    }),
  };
  const source = { id: 'tg', ...provider } as SourceProvider;
  const monitor = new ChannelMonitor(
    repo as unknown as ChannelsRepo,
    { list: () => [source], get: () => source } as unknown as SourceRegistry,
    service as unknown as ChannelService,
    { enqueue: async () => {} },
    { intervalMs: HOUR, pushDebounceMs: 10 },
  );
  return {
    monitor,
    repo,
    synced,
    holdSyncs: () => (hold = true),
    release: () => release?.(),
  };
}

describe('ChannelMonitor', () => {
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

  it('writes "last checked" once it is a refresh interval old or an error must be cleared', async () => {
    const markers = unchangedMarkers(1, 2);
    const stale = setup([channel(1), channel(2, { lastCheckedAt: ago(31 * MINUTE) })], {
      latestMarkers: markers,
    });
    await stale.monitor.runOnce();
    expect(stale.repo.markCheckedMany).toHaveBeenCalledWith([1, 2]);

    const failed = setup([channel(1), channel(2, { lastError: 'boom' })], {
      latestMarkers: markers,
    });
    await failed.monitor.runOnce();
    expect(failed.repo.markCheckedMany).toHaveBeenCalledWith([1, 2]);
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

  it('subscribes channels without a marker once, and syncs them meanwhile', async () => {
    const subscribe = vi.fn(async () => {});
    const { monitor, synced } = setup([channel(1)], {
      latestMarkers: async () => new Map([['ext1', null]]),
      subscribe,
    });
    await monitor.runOnce();
    await monitor.runOnce();
    expect(subscribe).toHaveBeenCalledTimes(1);
    expect(synced).toHaveLength(2);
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
});
