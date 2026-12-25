import { slugProblem } from '@tldr-feed/showcase-contract';

/**
 * How one deployment tells its showcases apart.
 *
 * - `subdomain`: `<slug>.<domain>` is a showcase and `ingest.<domain>` is the push API. It needs a
 *   domain with wildcard DNS; the domain may have any number of labels.
 * - `path`: one host serves every showcase under `/s/<slug>` and the push API under `/api/v1`.
 *   This is what a free `*.vercel.app` address can do, and what an unset domain means.
 *
 * Both read the same database, so moving from `path` to `subdomain` is setting `PLATFORM_DOMAIN`.
 */
export type RoutingMode = 'subdomain' | 'path';

export const routingModeOf = (domain: string | undefined): RoutingMode =>
  !domain || domain === 'vercel.app' || domain.endsWith('.vercel.app') ? 'path' : 'subdomain';

/** Where showcases live in `path` mode; also the internal route tree a subdomain is rewritten to. */
export const SITE_PREFIX = '/s';
/** The internal route tree of a visitor who holds a preview cookie; never reachable by its path. */
export const PREVIEW_PREFIX = '/preview';
/** Where the push API lives in `path` mode. In `subdomain` mode it is `/v1` on its own host. */
export const PATH_API_PREFIX = '/api';

export interface SiteAddress {
  /** Scheme and host, e.g. `https://cooking.fieldbooks.page` or `https://app.vercel.app`. */
  origin: string;
  /** The path every address of the showcase starts with: empty, or `/s/<slug>`. */
  base: string;
}

/**
 * The public address of a showcase. `host` is the configured domain; in `path` mode it is the
 * host that serves the app, and `origin` may be given instead when only a request knows it.
 */
export function siteAddress(
  mode: RoutingMode,
  slug: string,
  host: { domain?: string; origin?: string },
): SiteAddress {
  if (mode === 'subdomain') return { origin: `https://${slug}.${host.domain ?? ''}`, base: '' };
  const origin = host.domain ? `https://${host.domain}` : (host.origin ?? '');
  return { origin, base: `${SITE_PREFIX}/${slug}` };
}

/** A path of a showcase as a link: `/t/x` → `/s/<slug>/t/x`; the front page is the base itself. */
export const sitePath = (base: string, path: string): string =>
  path === '/' ? base || '/' : `${base}${path}`;

/** The full address of a path of a showcase. */
export const siteUrl = (address: SiteAddress, path: string): string =>
  `${address.origin}${sitePath(address.base, path)}`;

/** Whether `slug` can name a showcase at all; anything else is never looked up. */
export const isSlug = (slug: string): boolean => slugProblem(slug) === null;
