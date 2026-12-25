import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Db } from '@/db/client';
import { closeTestDb, testDb } from './support/db';
import { type Harness, harness } from './support/ingest';

/**
 * The tag cache of Next.js, reduced to what the reads rely on: an entry is kept under its key
 * with the tags it was read with, and expiring a tag drops every entry that carries it.
 */
const cache = vi.hoisted(() => {
  const entries = new Map<string, { value: unknown; tags: string[] }>();
  return {
    entries,
    reads: 0,
    expire(tags: string[]) {
      for (const [key, entry] of entries)
        if (entry.tags.some((tag) => tags.includes(tag))) entries.delete(key);
    },
  };
});
vi.mock('next/cache', () => ({
  unstable_cache:
    <T>(read: () => Promise<T>, keyParts: string[], options: { tags: string[] }) =>
    async (): Promise<T> => {
      const key = JSON.stringify(keyParts);
      const hit = cache.entries.get(key);
      if (hit) return hit.value as T;
      cache.reads++;
      const value = await read();
      cache.entries.set(key, { value, tags: options.tags });
      return value;
    },
}));
const live = vi.hoisted(() => ({ db: undefined as unknown }));
vi.mock('@/db/client', async (original) => ({
  ...(await original<typeof import('@/db/client')>()),
  db: () => live.db,
}));
const { liveContext } = await import('@/site/context');
const { loadTenant } = await import('@/site/data');

let db: Db;
/** Writes whose cache invalidation reaches the cache, and writes whose invalidation is lost. */
let h: Harness;
let lossy: Harness;
const env = { ...process.env };

beforeEach(async () => {
  db = await testDb();
  live.db = db;
  cache.entries.clear();
  cache.reads = 0;
  h = harness(db, { expireTags: async (tags) => cache.expire(tags) });
  lossy = harness(db, {
    expireTags: async () => {
      throw new Error('the cache is unreachable');
    },
  });
  process.env.PLATFORM_DOMAIN = 'example.test';
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  process.env = { ...env };
  vi.restoreAllMocks();
});
afterAll(closeTestDb);

const putTenant = (on: Harness, tenantId: string, body: unknown) =>
  on.call((r) => on.api.putTenant(r, { tenantId }), { body });

describe('cached host lookups', () => {
  it('stops serving the old host after a rename whose first invalidation was lost', async () => {
    const tenantId = await h.tenant('alpha');
    expect((await liveContext('alpha'))?.tenantId).toBe(tenantId);
    expect(await liveContext('bravo')).toBeNull();

    // The rename is stored, but the cache is not told: the publisher is answered 503.
    const renamed = { slug: 'bravo', status: 'live', revision: 2 };
    const lost = await putTenant(lossy, tenantId, renamed);
    expect(lost.status).toBe(503);
    expect(lost.body.error.code).toBe('invalidation_failed');
    // The retry is a replay. It no longer knows the name the showcase had, so it cannot expire
    // that host's tag; the lookup of the old host must go with the showcase's own tag.
    let expired: string[] = [];
    const retrying = harness(db, {
      expireTags: async (tags) => {
        expired = tags;
        cache.expire(tags);
      },
    });
    expect((await putTenant(retrying, tenantId, renamed)).status).toBe(200);
    expect(expired).toEqual([`tenant:${tenantId}`, 'tenant:host:bravo']);

    expect(await liveContext('alpha')).toBeNull();
    expect(await loadTenant('alpha')).toBeNull();
    expect(await liveContext('bravo')).toMatchObject({ tenantId, slug: 'bravo' });
  });

  it('stops serving the host after a delete whose first invalidation was lost', async () => {
    const tenantId = await h.tenant('alpha');
    expect(await liveContext('alpha')).not.toBeNull();
    const remove = (on: Harness) =>
      on.call((r) => on.api.deleteTenant(r, { tenantId }), {
        method: 'DELETE',
        path: `/v1/tenants/${tenantId}?revision=2`,
      });
    expect((await remove(lossy)).status).toBe(503);
    // The replay finds no name on the tombstone, so only the showcase's own tag can expire it.
    expect((await remove(h)).status).toBe(200);
    expect(await loadTenant('alpha')).toBeNull();
    expect(await liveContext('alpha')).toBeNull();
  });

  it('follows a name to its next owner, and asks the database nothing while nothing changes', async () => {
    const first = await h.tenant('alpha');
    expect((await loadTenant('alpha'))?.id).toBe(first);
    expect(await loadTenant('nobody')).toBeNull();
    const reads = cache.reads;
    for (let i = 0; i < 3; i++) {
      expect((await loadTenant('alpha'))?.status).toBe('live');
      expect(await loadTenant('nobody')).toBeNull();
    }
    expect(cache.reads).toBe(reads);

    expect(
      (await putTenant(h, first, { slug: 'alpha', status: 'paused', revision: 2 })).status,
    ).toBe(200);
    expect((await loadTenant('alpha'))?.status).toBe('paused');
    expect((await putTenant(h, first, { slug: 'moved', status: 'live', revision: 3 })).status).toBe(
      200,
    );
    expect(await loadTenant('alpha')).toBeNull();
    const second = await h.tenant('alpha');
    expect((await loadTenant('alpha'))?.id).toBe(second);
    expect((await loadTenant('moved'))?.id).toBe(first);
  });
});
