import { describe, expect, it, vi } from 'vitest';
import type { Sql } from '../../src/db/client.js';
import { ChannelsRepo } from '../../src/db/channels-repo.js';
import type { Channel } from '../../src/domain/models.js';

const MINUTE = 60_000;

function row(id: number, overrides: Partial<Channel> = {}): Channel {
  return { id, autoFollow: true, latestMarker: 'm1', lastError: null, ...overrides } as Channel;
}

/** Answers `select … where auto_follow` with `followed`, `returning …` with `returned`. */
function setup(followed: Channel[]) {
  let now = 0;
  let returned: Channel | null = null;
  let gate: Promise<void> = Promise.resolve();
  const queries: string[] = [];
  const unsafe = vi.fn(async (query: string) => {
    const text = query.replaceAll('"', '');
    queries.push(text);
    if (text.includes('where auto_follow')) return gate.then(() => followed);
    if (text.includes('returning channels.id')) return returned ? [returned] : [];
    return [];
  });
  const sql = Object.assign(vi.fn(), { reserve: async () => ({ unsafe, release: vi.fn() }) });
  const repo = new ChannelsRepo(sql as unknown as Sql, {
    followedTtlMs: 30 * MINUTE,
    now: () => now,
  });
  return {
    repo,
    queries,
    advance: (ms: number) => (now += ms),
    returns: (channel: Channel | null) => (returned = channel),
    /** Holds the next followed-list queries until the returned function is called. */
    holdReload: () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      gate = promise;
      return () => {
        resolve();
        gate = Promise.resolve();
      };
    },
  };
}

const ids = (channels: Channel[]) => channels.map((channel) => channel.id);

describe('ChannelsRepo followed cache', () => {
  it('serves followed channels from memory until the TTL expires', async () => {
    const { repo, queries, advance } = setup([row(1), row(2)]);
    expect(ids(await repo.listFollowed())).toEqual([1, 2]);
    advance(30 * MINUTE - 1);
    expect(ids(await repo.listFollowed())).toEqual([1, 2]);
    expect(queries).toHaveLength(1);
    advance(1);
    await repo.listFollowed();
    expect(queries).toHaveLength(2);
  });

  it('reloads again when a write races the reload query', async () => {
    const { repo, queries, holdReload } = setup([row(1)]);
    const release = holdReload();
    const loading = repo.listFollowed();
    await repo.markChecked(1, null);
    release();
    await loading;
    await repo.listFollowed();
    await repo.listFollowed();
    expect(queries.filter((q) => q.includes('where auto_follow'))).toHaveLength(2);
  });

  it('applies follow, unfollow, option edits and deletes in process without a reload', async () => {
    const { repo, queries, returns } = setup([row(1), row(3)]);
    await repo.listFollowed();

    returns(row(2));
    await repo.setFollowMode(2, 'update');
    expect(ids(await repo.listFollowed())).toEqual([1, 2, 3]);

    returns(row(1, { autoFollow: false }));
    await repo.setFollowMode(1, 'off');
    expect(ids(await repo.listFollowed())).toEqual([2, 3]);

    returns(row(3, { reposts: true }));
    await repo.setOption(3, 'reposts', true);
    expect((await repo.listFollowed()).find((c) => c.id === 3)?.reposts).toBe(true);

    await repo.delete(2);
    expect(ids(await repo.listFollowed())).toEqual([3]);
    expect(queries.filter((q) => q.includes('where auto_follow'))).toHaveLength(1);
  });

  it('writes avatar URLs in one batch and updates the cache', async () => {
    const { repo, queries } = setup([row(1), row(2)]);
    await repo.listFollowed();
    const urls = ['https://pbs.twimg.com/a.jpg', 'https://yt3.ggpht.com/b.jpg'];
    await repo.saveAvatars([]);
    await repo.saveAvatars(urls.map((url, index) => ({ id: index + 1, url })));
    expect((await repo.listFollowed()).map((channel) => channel.avatarUrl)).toEqual(urls);
    expect(queries).toHaveLength(2);
  });

  it('mirrors sync results so the next tick compares against the new marker', async () => {
    const { repo, queries } = setup([row(1), row(2)]);
    await repo.listFollowed();
    await repo.markSynced(1, 'm2');
    await repo.markSynced(2, null);
    await repo.markChecked(2, 'boom');
    const [one, two] = await repo.listFollowed();
    expect(one).toMatchObject({ latestMarker: 'm2', lastError: null });
    expect(one?.syncedAt).toBeInstanceOf(Date);
    expect(two).toMatchObject({ latestMarker: 'm1', lastError: 'boom' });
    // A cheap check proves nothing about the error; only a successful sync clears it.
    await repo.markCheckedMany([2]);
    expect((await repo.listFollowed())[1]?.lastError).toBe('boom');
    await repo.markSynced(2, null);
    expect((await repo.listFollowed())[1]?.lastError).toBeNull();
    expect(queries.filter((q) => q.includes('where auto_follow'))).toHaveLength(1);
  });
});
