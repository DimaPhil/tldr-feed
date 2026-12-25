import { createHash, timingSafeEqual } from 'node:crypto';
import { ENTRY_SLUG_PATTERN, keyOfEntryPath, slugOfHost } from '@tldr-feed/showcase-contract';
import { PATH_API_PREFIX, SITE_PREFIX, isSlug, routingModeOf } from './mode';

export const PROXY_HOST_HEADER = 'x-showcase-host';
export const PROXY_SECRET_HEADER = 'x-showcase-proxy-secret';

const sha256 = (value: string) => createHash('sha256').update(value).digest();

/**
 * Resolves the authoritative host for routing. Uses `X-Showcase-Host` only when `PROXY_HOST_SECRET`
 * is configured and the request presents a constant-time matching `X-Showcase-Proxy-Secret`; every
 * other request uses the raw `Host` header directly.
 */
export function resolveHost(
  headers: Pick<Headers, 'get'>,
  proxySecret: string | undefined,
): string | null {
  if (proxySecret) {
    const offered = headers.get(PROXY_SECRET_HEADER);
    const forwarded = headers.get(PROXY_HOST_HEADER);
    if (offered && forwarded && timingSafeEqual(sha256(offered), sha256(proxySecret))) {
      return forwarded;
    }
  }
  return headers.get('host');
}

export type RouteDecision =
  /** Nothing is served: the apex, an unknown or malformed host, a path that names nothing. */
  | { kind: 'not_found' }
  /** The push API; `path` is where its route lives (`/v1/…`). */
  | { kind: 'ingest'; path: string }
  /** A page or file of one showcase; `path` is its path within the showcase, already checked. */
  | { kind: 'site'; slug: string; path: string }
  /** `path` mode only: the host's own `/robots.txt`. */
  | { kind: 'robots' };

const SITE_FILES = new Set(['/index.json', '/search', '/feed.xml', '/sitemap.xml', '/robots.txt']);

/** Whether a path of a showcase is one of its files; every other path of it is an HTML page. */
export const isSiteFile = (pathname: string): boolean => SITE_FILES.has(pathname);

/** The paths a showcase has. Anything else never reaches a route, so it cannot fill a cache. */
export function isSitePath(pathname: string): boolean {
  if (pathname === '/' || SITE_FILES.has(pathname)) return true;
  const [, section, name, ...rest] = pathname.split('/');
  if (rest.length > 0 || !name || name.length > 120) return false;
  if (section === 't') return ENTRY_SLUG_PATTERN.test(name);
  if (section === 'p') return /^[a-z0-9-]+$/.test(name) && keyOfEntryPath(name) !== null;
  return false;
}

const hostName = (host: string): string =>
  host.trim().toLowerCase().replace(/:\d+$/, '').replace(/\.$/, '');

/**
 * What a request is for, decided from the `Host` header the connection carried and the path.
 * `host` must be that header and nothing else: `X-Forwarded-Host`, `Forwarded` and the like are
 * written by whoever sends the request and never reach this function.
 *
 * With a wildcard domain the host names the showcase. Without one (`path` mode) every host the
 * platform routes here is the same site, and the path names the showcase.
 */
export function routeRequest(input: {
  host: string | null | undefined;
  pathname: string;
  baseDomain: string | undefined;
}): RouteDecision {
  const { host, pathname, baseDomain } = input;
  if (!host || host.includes(',')) return { kind: 'not_found' };

  if (routingModeOf(baseDomain) === 'path') {
    if (pathname === '/robots.txt') return { kind: 'robots' };
    if (pathname.startsWith(`${PATH_API_PREFIX}/v1/`))
      return { kind: 'ingest', path: pathname.slice(PATH_API_PREFIX.length) };
    const [, prefix, slug, ...rest] = pathname.split('/');
    const path = `/${rest.join('/')}`;
    if (`/${prefix}` !== SITE_PREFIX || !slug || !isSlug(slug) || !isSitePath(path))
      return { kind: 'not_found' };
    // `/s/<slug>/` is the front page with a slash too many; the app has one address for it.
    if (rest.length > 0 && path === '/') return { kind: 'not_found' };
    return { kind: 'site', slug, path };
  }

  if (hostName(host) === `ingest.${baseDomain}`)
    return pathname.startsWith('/v1/') ? { kind: 'ingest', path: pathname } : { kind: 'not_found' };
  const slug = slugOfHost(host, baseDomain!);
  if (slug === null || !isSitePath(pathname)) return { kind: 'not_found' };
  return { kind: 'site', slug, path: pathname };
}

/** The route a showcase request is served by, in either mode. */
export const internalPath = (prefix: string, slug: string, path: string): string =>
  `${prefix}/${slug}${path === '/' ? '' : path}`;
