import { isSlug, sitePath } from '@/routing/mode';
import { entryPath, keyOfEntryPath } from '@tldr-feed/showcase-contract';
import type { Metadata } from 'next';
import { cookies } from 'next/headers';
import { notFound, permanentRedirect } from 'next/navigation';
import { cache } from 'react';
import { db } from '@/db/client';
import { PREVIEW_COOKIE } from '@/preview/token';
import { type SiteContext, liveContext, previewContext } from './context';
import { loadCards, loadItem, loadSitemap } from './data';
import {
  feedXml,
  indexJson,
  indexable,
  notFoundFile,
  robotsTxt,
  searchJson,
  sitemapXml,
} from './files';
import { searchCards } from './queries';
import { HomeView } from './views/home';
import { ItemView } from './views/item';
import { imageUrl } from './views/shared';
import { TrackView } from './views/track';

/**
 * What each route of a showcase does, written once for the two route trees that serve it:
 * `app/sites/[site]` (public, cached) and `app/preview/[site]` (behind a preview cookie, rendered
 * per request). A route file only says which tree it is in.
 */

export type SiteParams = { params: Promise<{ site: string }> };

/** The showcase of a public request. Reads no cookie and no header, so its pages can be cached. */
export const publicSite = cache(async (slug: string) => (isSlug(slug) ? liveContext(slug) : null));

/** The showcase of a request that carries a preview cookie. */
export const previewSite = cache(async (slug: string) =>
  isSlug(slug) ? previewContext(slug, (await cookies()).get(PREVIEW_COOKIE)?.value) : null,
);

export type Resolve = (slug: string) => Promise<SiteContext | null>;

const robots = (ctx: SiteContext | null): Metadata['robots'] =>
  ctx && indexable(ctx) ? { index: true, follow: true } : { index: false, follow: false };

export function siteMetadata(ctx: SiteContext | null): Metadata {
  if (!ctx) return { title: 'Not found', robots: robots(null) };
  const { site } = ctx;
  return {
    metadataBase: new URL(ctx.origin),
    title: { default: site.name, template: `%s · ${site.name}` },
    description: site.tagline || site.about.slice(0, 200) || undefined,
    robots: robots(ctx),
    alternates: {
      canonical: sitePath(ctx.base, '/'),
      types: { 'application/rss+xml': sitePath(ctx.base, '/feed.xml') },
    },
    icons: site.logo ? [{ url: imageUrl(ctx, site.logo) }] : undefined,
    openGraph: {
      type: 'website',
      siteName: site.name,
      title: site.name,
      description: site.tagline || undefined,
      url: sitePath(ctx.base, '/'),
      locale: site.locale,
      images: site.logo
        ? [{ url: imageUrl(ctx, site.logo), width: site.logo.width, height: site.logo.height }]
        : undefined,
    },
  };
}

export async function homePage(ctx: SiteContext | null) {
  if (!ctx) notFound();
  const list = await loadCards(ctx.tenantId);
  return <HomeView ctx={ctx} cards={list.cards} total={list.total} />;
}

const trackOf = (ctx: SiteContext, slug: string) =>
  ctx.site.tracks.find((track) => track.slug === slug);

export function trackMetadata(ctx: SiteContext | null, slug: string): Metadata {
  const track = ctx ? trackOf(ctx, slug) : undefined;
  if (!ctx || !track) return {};
  return {
    title: track.title,
    description: track.description || undefined,
    alternates: { canonical: sitePath(ctx.base, `/t/${track.slug}`) },
    openGraph: {
      type: 'website',
      title: track.title,
      url: sitePath(ctx.base, `/t/${track.slug}`),
    },
  };
}

export async function trackPage(ctx: SiteContext | null, slug: string) {
  const track = ctx ? trackOf(ctx, slug) : undefined;
  if (!ctx || !track) notFound();
  const list = await loadCards(ctx.tenantId);
  return (
    <TrackView
      ctx={ctx}
      track={track}
      cards={list.cards.filter((card) => card.trackId === track.id)}
    />
  );
}

/** The entry a `/p/<slug>-<key>` address names: found by the key alone, within this showcase. */
async function entryOf(ctx: SiteContext | null, slugKey: string) {
  const key = keyOfEntryPath(slugKey);
  return ctx && key ? loadItem(ctx.tenantId, key) : null;
}

export async function itemMetadata(ctx: SiteContext | null, slugKey: string): Promise<Metadata> {
  const item = await entryOf(ctx, slugKey);
  if (!ctx || !item) return {};
  const path = sitePath(ctx.base, entryPath(item));
  const description = item.dek || undefined;
  const image = item.cover ?? ctx.site.logo;
  const images = image
    ? [
        {
          url: imageUrl(ctx, image),
          width: image.width,
          height: image.height,
          alt: image.alt ?? item.title,
        },
      ]
    : undefined;
  return {
    title: item.title,
    description,
    alternates: { canonical: path },
    openGraph: {
      type: 'article',
      title: item.title,
      description,
      url: path,
      siteName: ctx.site.name,
      publishedTime: item.publishedAt,
      tags: item.tags,
      images,
    },
    twitter: {
      card: item.cover ? 'summary_large_image' : 'summary',
      title: item.title,
      description,
    },
  };
}

export async function itemPage(ctx: SiteContext | null, slugKey: string) {
  const item = await entryOf(ctx, slugKey);
  if (!ctx || !item) notFound();
  // A retitled entry keeps its key and moves to the new slug; old links follow it.
  if (entryPath(item) !== `/p/${slugKey}`) permanentRedirect(sitePath(ctx.base, entryPath(item)));
  return <ItemView ctx={ctx} item={item} />;
}

export async function indexFile(ctx: SiteContext | null): Promise<Response> {
  return ctx ? indexJson(ctx, await loadCards(ctx.tenantId)) : notFoundFile();
}

export async function feedFile(ctx: SiteContext | null): Promise<Response> {
  return ctx ? feedXml(ctx, (await loadCards(ctx.tenantId)).cards) : notFoundFile();
}

export async function sitemapFile(ctx: SiteContext | null): Promise<Response> {
  return ctx ? sitemapXml(ctx, await loadSitemap(ctx.tenantId)) : notFoundFile();
}

export const robotsFile = (ctx: SiteContext | null): Response =>
  ctx ? robotsTxt(ctx) : notFoundFile();

/** `/search?q=`: the one reader route that asks the database, at most once a minute per query. */
export async function searchFile(ctx: SiteContext | null, request: Request): Promise<Response> {
  if (!ctx) return notFoundFile();
  const query = (new URL(request.url).searchParams.get('q') ?? '').slice(0, 200);
  return searchJson(ctx, query, await searchCards(db(), ctx.tenantId, query));
}
