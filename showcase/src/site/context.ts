import type { SiteConfig } from '@tldr-feed/showcase-contract';
import { addressOfSite, mediaBaseUrl, previewSecret } from '@/env';
import { readPreviewToken } from '@/preview/token';
import { loadSite, loadTenant } from './data';

/** One showcase as a request sees it: whose it is, how it looks, and whether this is a preview. */
export interface SiteContext {
  tenantId: string;
  slug: string;
  site: SiteConfig;
  /** Scheme and host of the showcase, for absolute links in feeds and metadata. */
  origin: string;
  /** The path every link of the showcase starts with: empty, or `/s/<slug>` on a shared host. */
  base: string;
  mediaBase: string;
  preview: boolean;
}

const contextOf = (
  tenant: { id: string; slug: string },
  site: SiteConfig,
  preview: boolean,
): SiteContext => ({
  tenantId: tenant.id,
  slug: tenant.slug,
  site,
  ...addressOfSite(tenant.slug),
  mediaBase: mediaBaseUrl(),
  preview,
});

/** The showcase a public request is for, or null: unknown, not live, or without a live config. */
export async function liveContext(slug: string): Promise<SiteContext | null> {
  const tenant = await loadTenant(slug);
  if (tenant?.status !== 'live') return null;
  const site = await loadSite(tenant.id, 'live');
  return site ? contextOf(tenant, site, false) : null;
}

/**
 * The showcase a request carrying a preview cookie is for. The token only counts when it was
 * minted for the showcase this host names; any other token is as good as none. A paused or
 * archived showcase is not shown to anyone.
 */
export async function previewContext(
  slug: string,
  token: string | undefined,
): Promise<SiteContext | null> {
  const tenant = await loadTenant(slug);
  if (!tenant || tenant.status === 'paused' || tenant.status === 'archived') return null;
  const preview = readPreviewToken(previewSecret(), token)?.tenantId === tenant.id;
  if (tenant.status === 'draft' && !preview) return null;
  const site = await loadSite(tenant.id, preview ? 'preview' : 'live');
  return site ? contextOf(tenant, site, preview) : null;
}
