import { unstable_cache } from 'next/cache';
import { FALLBACK_SECONDS, hostTag, itemTag, listsTag, tenantTag } from '@/cache/tags';
import { db } from '@/db/client';
import {
  type TenantRef,
  itemByKey,
  listCards,
  siteConfigOf,
  sitemapEntries,
  tenantBySlug,
} from './queries';

/**
 * The reader site's reads, each kept in the tag cache for a day and expired by the write that
 * changes it. A page built from them carries their tags, so it is expired with them, and a site
 * nobody writes to asks the database nothing.
 *
 * `unstable_cache` and not `'use cache'`: its entries live in the deployment's shared data cache,
 * where every function instance finds them; `'use cache'` entries made at request time live in
 * one instance's memory. (Both are described in the Next.js docs under "Caching (Previous Model)"
 * and `use cache` → "Runtime caching considerations".)
 */

const cached = <T>(read: () => Promise<T>, key: string[], tags: string[]): Promise<T> =>
  unstable_cache(read, key, { tags, revalidate: FALLBACK_SECONDS })();

/**
 * The showcase a host names. Two reads, because a cached read must name its tags before it knows
 * what it finds: whose the name is (expired with the name), then the showcase as that name shows
 * it, which also carries the tag of the showcase. Every write to a showcase expires its own tag,
 * so a name it gave up stops resolving even when the write that renamed it could not say which
 * name that was (a rename or a delete whose first attempt failed after it was stored).
 */
export async function loadTenant(slug: string): Promise<TenantRef | null> {
  const owner = await cached(
    async () => (await tenantBySlug(db(), slug))?.id ?? null,
    ['tenant-id-by-slug', slug],
    [hostTag(slug)],
  );
  if (owner === null) return null;
  const tenant = await cached(
    () => tenantBySlug(db(), slug),
    ['tenant-by-slug', slug, owner],
    [hostTag(slug), tenantTag(owner)],
  );
  return tenant?.id === owner ? tenant : null;
}

export const loadSite = (tenantId: string, channel: 'live' | 'preview') =>
  cached(
    () => siteConfigOf(db(), tenantId, channel),
    ['site', tenantId, channel],
    [tenantTag(tenantId)],
  );

export const loadCards = (tenantId: string) =>
  cached(
    () => listCards(db(), tenantId),
    ['cards', tenantId],
    [tenantTag(tenantId), listsTag(tenantId)],
  );

export const loadItem = (tenantId: string, key: string) =>
  cached(
    () => itemByKey(db(), tenantId, key),
    ['item', tenantId, key],
    [tenantTag(tenantId), itemTag(tenantId, key)],
  );

export const loadSitemap = (tenantId: string) =>
  cached(
    () => sitemapEntries(db(), tenantId),
    ['sitemap', tenantId],
    [tenantTag(tenantId), listsTag(tenantId)],
  );
