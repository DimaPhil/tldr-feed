import { sql } from 'kysely';
import type { ShowcaseItemV1, SiteConfig, TenantStatus } from '@tldr-feed/showcase-contract';
import type { Db } from '@/db/client';
import type { Card } from './card';

/**
 * Everything the reader site reads. Each query names its tenant: there is no read across
 * showcases, and the only lookup that is not by tenant id is the one that finds it from the host.
 */

export interface TenantRef {
  id: string;
  slug: string;
  status: TenantStatus;
}

/** Most entries a list, `/index.json` or the feed holds; search covers what lies beyond. */
export const LIST_LIMIT = 500;
export const SEARCH_LIMIT = 30;
const SITEMAP_LIMIT = 5000;

export async function tenantBySlug(db: Db, slug: string): Promise<TenantRef | null> {
  const row = await db
    .selectFrom('tenants')
    .select(['id', 'slug', 'status'])
    .where('slug', '=', slug)
    .where('deleted', '=', false)
    .executeTakeFirst();
  return row?.slug ? { id: row.id, slug: row.slug, status: row.status } : null;
}

/** The config of a channel; a showcase without a `preview` config previews its `live` one. */
export async function siteConfigOf(
  db: Db,
  tenantId: string,
  channel: 'live' | 'preview',
): Promise<SiteConfig | null> {
  const rows = await db
    .selectFrom('site_configs')
    .select(['channel', 'site'])
    .where('tenant_id', '=', tenantId)
    .execute();
  const pick = (name: string) => rows.find((row) => row.channel === name)?.site;
  return (channel === 'preview' ? (pick('preview') ?? pick('live')) : pick('live')) ?? null;
}

export interface CardList {
  /** Newest first, at most `LIST_LIMIT`. */
  cards: Card[];
  /** How many entries the showcase has; above `cards.length` the list is cut. */
  total: number;
}

export async function listCards(db: Db, tenantId: string): Promise<CardList> {
  const rows = await db
    .selectFrom('items')
    .select(['card', sql<string>`count(*) over ()`.as('total')])
    .where('tenant_id', '=', tenantId)
    .where('deleted', '=', false)
    .orderBy('published_at', 'desc')
    .orderBy('key')
    .limit(LIST_LIMIT)
    .execute();
  return {
    cards: rows.flatMap((row) => (row.card ? [row.card] : [])),
    total: Number(rows[0]?.total ?? 0),
  };
}

export async function itemByKey(
  db: Db,
  tenantId: string,
  key: string,
): Promise<ShowcaseItemV1 | null> {
  const row = await db
    .selectFrom('items')
    .select('payload')
    .where('tenant_id', '=', tenantId)
    .where('key', '=', key)
    .where('deleted', '=', false)
    .executeTakeFirst();
  return row?.payload ?? null;
}

/** A prefix query of the words in `text`, or null when it has none. */
export function searchQueryOf(text: string): string | null {
  const words = (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
    .slice(0, 8)
    .map((word) => word.slice(0, 40));
  return words.length > 0 ? words.map((word) => `${word}:*`).join(' & ') : null;
}

export async function searchCards(db: Db, tenantId: string, text: string): Promise<Card[]> {
  const query = searchQueryOf(text);
  if (!query) return [];
  const rows = await db
    .selectFrom('items')
    .select('card')
    .where('tenant_id', '=', tenantId)
    .where('deleted', '=', false)
    .where(sql<boolean>`search @@ to_tsquery('simple', ${query})`)
    .orderBy(sql`ts_rank(search, to_tsquery('simple', ${query}))`, 'desc')
    .orderBy('published_at', 'desc')
    .limit(SEARCH_LIMIT)
    .execute();
  return rows.flatMap((row) => (row.card ? [row.card] : []));
}

export interface SitemapEntry {
  key: string;
  slug: string;
  updatedAt: string;
}

export async function sitemapEntries(db: Db, tenantId: string): Promise<SitemapEntry[]> {
  const rows = await db
    .selectFrom('items')
    .select(['key', 'slug', 'updated_at'])
    .where('tenant_id', '=', tenantId)
    .where('deleted', '=', false)
    .orderBy('published_at', 'desc')
    .limit(SITEMAP_LIMIT)
    .execute();
  return rows.flatMap((row) =>
    row.slug ? [{ key: row.key, slug: row.slug, updatedAt: row.updated_at.toISOString() }] : [],
  );
}
