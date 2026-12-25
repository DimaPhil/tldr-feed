import { unstable_cache } from 'next/cache';
import { FALLBACK_SECONDS, hostTag, itemTag, listsTag, tenantTag } from '@/cache/tags';
import { db } from '@/db/client';
import { itemByKey, listCards, siteConfigOf, sitemapEntries, tenantBySlug } from './queries';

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

export const loadTenant = (slug: string) =>
  cached(() => tenantBySlug(db(), slug), ['tenant-by-slug', slug], [hostTag(slug)]);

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
