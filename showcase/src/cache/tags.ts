/** Cache tags. Every cached read carries the tags of what it shows; every write expires them. */

/** Everything of one showcase: its config and every page. */
export const tenantTag = (tenantId: string) => `tenant:${tenantId}`;
/** Lists of entries: home, tracks, `/index.json`, the feed and the sitemap. */
export const listsTag = (tenantId: string) => `tenant:${tenantId}:lists`;
export const itemTag = (tenantId: string, key: string) => `item:${tenantId}:${key}`;
/** Which showcase a subdomain names, and whether it is being served. */
export const hostTag = (slug: string) => `tenant:host:${slug}`;

/** Cached reads are kept for a day when nothing expires them sooner. */
export const FALLBACK_SECONDS = 86_400;
