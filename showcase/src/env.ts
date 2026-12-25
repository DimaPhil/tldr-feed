import { type RoutingMode, type SiteAddress, routingModeOf, siteAddress } from '@/routing/mode';

/**
 * Everything the app reads from its environment, read when it is needed and never at import:
 * `next build` runs with none of it set.
 */

const read = (name: string): string | undefined => {
  const value = process.env[name]?.trim();
  return value ? value : undefined;
};

export function required(name: string): string {
  const value = read(name);
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

/** The apex every showcase is a subdomain of, e.g. `fieldbooks.page`; lowercase, no port. */
export const platformDomain = (): string | undefined => read('PLATFORM_DOMAIN')?.toLowerCase();

/** Where stored images are served from, without a trailing slash. */
export const mediaBaseUrl = (): string => (read('MEDIA_PUBLIC_URL') ?? '').replace(/\/+$/, '');

export const ingestKeyDigests = (): string[] =>
  [read('INGEST_KEY_SHA256'), read('INGEST_KEY_SHA256_NEXT')]
    .filter((value): value is string => value !== undefined)
    .map((value) => value.toLowerCase());

export const previewSecret = (): string | undefined => read('PREVIEW_SIGNING_SECRET');

/**
 * Shared secret for an upstream edge proxy (e.g. Cloudflare Worker forwarding `*.<domain>` to a
 * `.vercel.app` origin). Only requests carrying a matching `X-Showcase-Proxy-Secret` header may
 * supply the logical host via `X-Showcase-Host`.
 */
export const proxyHostSecret = (): string | undefined => read('PROXY_HOST_SECRET');

export type AssetStoreKind = 'r2' | 'vercel-blob' | 'memory';

export function assetStoreKind(): AssetStoreKind {
  const value = read('ASSET_STORE') ?? 'r2';
  if (value === 'r2' || value === 'vercel-blob' || value === 'memory') return value;
  throw new Error(`ASSET_STORE must be r2, vercel-blob or memory`);
}

export const routingMode = (): RoutingMode => routingModeOf(platformDomain());

/**
 * The host that serves the app in `path` mode, when the environment knows it: the configured
 * `*.vercel.app` name, else the production name Vercel gives every deployment. Without either
 * (a local run), only a request can tell.
 */
export const servingHost = (): string | undefined =>
  platformDomain() ?? read('VERCEL_PROJECT_PRODUCTION_URL')?.toLowerCase();

/** The public address of a showcase, as far as the environment alone can tell it. */
export const addressOfSite = (slug: string): SiteAddress =>
  siteAddress(routingMode(), slug, {
    domain: servingHost(),
    origin: 'http://localhost:3000',
  });
