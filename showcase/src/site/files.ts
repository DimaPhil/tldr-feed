import { sitePath, siteUrl } from '@/routing/mode';
import { entryPath } from '@tldr-feed/showcase-contract';
import type { Card } from './card';
import type { SiteContext } from './context';
import { xmlText } from './format';
import type { CardList, SitemapEntry } from './queries';

/** The files a showcase serves besides its pages. Each is built from data the caller loaded. */

const NOINDEX = 'noindex, nofollow';
const FEED_ENTRIES = 50;

/** Search engines may list a showcase only when it says so, and never a preview of it. */
export const indexable = (ctx: SiteContext): boolean => ctx.site.indexable && !ctx.preview;

function headers(ctx: SiteContext | null, contentType: string): Headers {
  const result = new Headers({ 'content-type': contentType });
  if (!ctx || !indexable(ctx)) result.set('x-robots-tag', NOINDEX);
  if (ctx?.preview) result.set('cache-control', 'no-store');
  return result;
}

export const notFoundFile = (): Response =>
  new Response('Not found\n', { status: 404, headers: headers(null, 'text/plain; charset=utf-8') });

const json = (ctx: SiteContext, body: unknown, cacheControl?: string): Response => {
  const result = headers(ctx, 'application/json; charset=utf-8');
  if (cacheControl && !ctx.preview) result.set('cache-control', cacheControl);
  return new Response(JSON.stringify(body), { headers: result });
};

/** `/index.json`: every card the browser filters and searches, up to the list limit. */
export const indexJson = (ctx: SiteContext, list: CardList): Response =>
  json(ctx, { total: list.total, truncated: list.total > list.cards.length, items: list.cards });

/** `/search?q=`: full-text matches, asked of the database each time and stored nowhere. */
export const searchJson = (ctx: SiteContext, query: string, items: Card[]): Response =>
  json(ctx, { query, items }, 'no-store');

export function feedXml(ctx: SiteContext, cards: Card[]): Response {
  const { site } = ctx;
  const items = cards.slice(0, FEED_ENTRIES).map((card) => {
    const link = siteUrl(ctx, entryPath(card));
    return [
      '<item>',
      `<title>${xmlText(card.title)}</title>`,
      `<link>${xmlText(link)}</link>`,
      `<guid isPermaLink="false">${xmlText(`${ctx.tenantId}:${card.key}`)}</guid>`,
      `<pubDate>${new Date(card.publishedAt).toUTCString()}</pubDate>`,
      card.dek ? `<description>${xmlText(card.dek)}</description>` : '',
      ...card.tags.map((tag) => `<category>${xmlText(tag)}</category>`),
      '</item>',
    ].join('');
  });
  const body = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom"><channel>',
    `<title>${xmlText(site.name)}</title>`,
    `<link>${xmlText(siteUrl(ctx, '/'))}</link>`,
    `<description>${xmlText(site.tagline || site.name)}</description>`,
    `<language>${xmlText(site.locale)}</language>`,
    `<atom:link href="${xmlText(siteUrl(ctx, '/feed.xml'))}" rel="self" type="application/rss+xml"/>`,
    ...items,
    '</channel></rss>',
  ].join('\n');
  return new Response(body, { headers: headers(ctx, 'application/rss+xml; charset=utf-8') });
}

export function sitemapXml(ctx: SiteContext, entries: SitemapEntry[]): Response {
  const url = (path: string, modified?: string) =>
    `<url><loc>${xmlText(siteUrl(ctx, path))}</loc>${
      modified ? `<lastmod>${xmlText(modified)}</lastmod>` : ''
    }</url>`;
  const body = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    url('/'),
    ...ctx.site.tracks.map((track) => url(`/t/${track.slug}`)),
    ...entries.map((entry) => url(entryPath(entry), entry.updatedAt)),
    '</urlset>',
  ].join('\n');
  return new Response(body, { headers: headers(ctx, 'application/xml; charset=utf-8') });
}

/** `/robots.txt`: everything is off limits unless the showcase asks to be listed. */
export function robotsTxt(ctx: SiteContext): Response {
  const body = indexable(ctx)
    ? `User-agent: *\nAllow: /\nDisallow: ${sitePath(ctx.base, '/search')}\n\nSitemap: ${siteUrl(ctx, '/sitemap.xml')}\n`
    : 'User-agent: *\nDisallow: /\n';
  return new Response(body, { headers: headers(ctx, 'text/plain; charset=utf-8') });
}
