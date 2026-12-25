import { z } from 'zod';
import { ARCHETYPE_IDS, siteConfig } from './config.js';
import { itemKey, revision, showcaseItemV1 } from './item.js';
import { assetExt, assetUpload, sha256Hex } from './primitives.js';
import { tenantSlug } from './slug.js';

/**
 * The push API of the public app (`ingest.<domain>/v1/...`): the only way anything reaches it.
 * Every request carries `Authorization: Bearer <ingest key>` and `x-showcase-contract: <version>`.
 *
 * Revisions only grow. A write at a higher revision applies; the same revision with the same
 * content is a replay and succeeds again; anything older answers `409 stale_revision`.
 */

/** The version of this contract the private app speaks. */
export const CONTRACT_VERSION = 1;
/** The versions the public app accepts: it is deployed first, so it also reads the one before. */
export const CONTRACT_RANGE = { min: 1, max: 1 } as const;
export const CONTRACT_HEADER = 'x-showcase-contract';

export const contractRange = z.object({
  min: z.number().int().min(1),
  max: z.number().int().min(1),
});
export type ContractRange = z.infer<typeof contractRange>;

/** Whether a publisher speaking `version` may talk to a public app that accepts `range`. */
export const contractSupported = (range: ContractRange, version: number = CONTRACT_VERSION) =>
  version >= range.min && version <= range.max;

export const ERROR_CODES = [
  'unauthorized',
  'not_found',
  'invalid_request',
  'unsupported_contract',
  'payload_too_large',
  'slug_reserved',
  'slug_taken',
  'tenant_deleted',
  'stale_revision',
  'digest_conflict',
  'missing_assets',
  'asset_invalid',
  'invalidation_failed',
  'internal',
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

export const errorEnvelope = z.object({
  error: z.object({
    /** One of `ERROR_CODES`; kept open so an older publisher reads a newer app's errors. */
    code: z.string(),
    message: z.string(),
    /** With `stale_revision`: the revision the public app holds. */
    currentRevision: z.number().int().optional(),
    /** With `missing_assets`: the `<sha256>.<ext>` names that are not stored. */
    missing: z.array(z.string()).optional(),
  }),
});
export type ErrorEnvelope = z.infer<typeof errorEnvelope>;

export const tenantId = z.uuid();

export const TENANT_STATUSES = ['draft', 'live', 'paused', 'archived'] as const;
export type TenantStatus = (typeof TENANT_STATUSES)[number];

/** `GET /v1/platform` */
export const platformResponse = z.object({
  baseDomain: z.string().min(1),
  contract: contractRange,
  archetypes: z.array(z.object({ id: z.enum(ARCHETYPE_IDS).or(z.string()), version: z.number() })),
  /** Where stored images are served from. */
  mediaBaseUrl: z.string(),
  /** `presigned`: images go straight to object storage; `proxy`: through the ingest API. */
  assetUpload: z.enum(['presigned', 'proxy']),
  /**
   * `subdomain` (the default when absent): a showcase lives at `https://<slug>.<baseDomain>`.
   * `path`: one host serves everything, a showcase at `https://<baseDomain>/s/<slug>` and this API
   * under `/api` (a free `*.vercel.app` address has no wildcard subdomains). A publisher never
   * builds public addresses itself: it uses the `url` the tenant and item writes answer with.
   */
  routing: z.enum(['subdomain', 'path']).optional(),
});
export type PlatformResponse = z.infer<typeof platformResponse>;

/**
 * `PUT /v1/tenants/{tenantId}`: creates a showcase or changes its subdomain or status.
 * `draft` is visible only through a preview link; `paused` and `archived` answer 404.
 */
export const tenantPutBody = z.object({
  slug: tenantSlug,
  status: z.enum(TENANT_STATUSES),
  revision,
});
export type TenantPutBody = z.infer<typeof tenantPutBody>;

export const tenantPutResponse = z.object({
  tenantId,
  slug: z.string(),
  status: z.enum(TENANT_STATUSES),
  revision,
  /** The site's public address. */
  url: z.string(),
});
export type TenantPutResponse = z.infer<typeof tenantPutResponse>;

export const CONFIG_CHANNELS = ['live', 'preview'] as const;
export type ConfigChannel = (typeof CONFIG_CHANNELS)[number];

/**
 * `PUT /v1/tenants/{tenantId}/config`: `live` is what readers see; `preview` replaces it for a
 * visitor holding a preview link. Each channel has its own revision.
 */
export const configPutBody = z.object({
  revision,
  channel: z.enum(CONFIG_CHANNELS),
  site: siteConfig,
});
export type ConfigPutBody = z.infer<typeof configPutBody>;

export const configPutResponse = z.object({ channel: z.enum(CONFIG_CHANNELS), revision });

/** `POST /v1/tenants/{tenantId}/preview-links` (no body): a link that works for 24 hours. */
export const previewLinkResponse = z.object({
  url: z.string(),
  expiresAt: z.iso.datetime({ offset: true }),
});
export type PreviewLinkResponse = z.infer<typeof previewLinkResponse>;

/** `POST /v1/tenants/{tenantId}/assets/missing` */
export const assetsMissingBody = z.object({ assets: z.array(assetUpload).min(1).max(200) });
export type AssetsMissingBody = z.infer<typeof assetsMissingBody>;

export const assetsMissingResponse = z.object({
  /** The images not stored yet, each with where to `PUT` its bytes. */
  missing: z.array(
    z.object({
      sha256: sha256Hex,
      ext: assetExt,
      /**
       * `presigned`: `PUT` the bytes to `uploadUrl` with exactly `headers` and no bearer token.
       * `proxy`: `uploadUrl` is the ingest API's own asset endpoint; send the bearer token too.
       */
      via: z.enum(['presigned', 'proxy']),
      uploadUrl: z.string(),
      headers: z.record(z.string(), z.string()),
      expiresAt: z.iso.datetime({ offset: true }).nullable(),
    }),
  ),
});
export type AssetsMissingResponse = z.infer<typeof assetsMissingResponse>;

/** `PUT /v1/tenants/{tenantId}/assets/{sha256}.{ext}`: raw bytes with their `Content-Type`. */
export const assetPutResponse = z.object({
  sha256: sha256Hex,
  ext: assetExt,
  bytes: z.number().int(),
});

/**
 * `PUT /v1/tenants/{tenantId}/items/{itemKey}`: `item.key` equals the path's key and
 * `item.revision` is the revision of the write. `payloadHash` is the publisher's digest of the
 * entry without its revision (see `payloadHashOf`); the public app only compares it.
 */
export const itemPutBody = z.object({
  payloadHash: sha256Hex,
  item: showcaseItemV1,
});
export type ItemPutBody = z.infer<typeof itemPutBody>;

export const itemPutResponse = z.object({
  key: itemKey,
  revision,
  /** False: a replay of a write that had already been applied. */
  applied: z.boolean(),
  /** The entry's public address. */
  url: z.string(),
});
export type ItemPutResponse = z.infer<typeof itemPutResponse>;

/** `DELETE /v1/tenants/{tenantId}/items/{itemKey}?revision=N` */
export const itemDeleteResponse = z.object({ key: itemKey, revision, deleted: z.literal(true) });

/** `DELETE /v1/tenants/{tenantId}?revision=N` */
export const tenantDeleteResponse = z.object({ tenantId, deleted: z.literal(true) });

/** `GET /v1/tenants/{tenantId}/state?cursor=…`: everything the public app holds for a showcase. */
export const tenantStateResponse = z.object({
  tenant: z.object({
    slug: z.string(),
    status: z.enum(TENANT_STATUSES),
    revision,
    liveConfigRevision: revision.nullable(),
    previewConfigRevision: revision.nullable(),
  }),
  items: z.array(
    z.object({
      key: itemKey,
      revision,
      /** A withdrawn entry: only its revision is kept. */
      deleted: z.boolean(),
      payloadHash: sha256Hex.nullable(),
    }),
  ),
  /** Pass as `cursor` for the next page; null: this was the last. */
  nextCursor: z.string().nullable(),
});
export type TenantStateResponse = z.infer<typeof tenantStateResponse>;

/** Paths of the ingest API, relative to its base URL. */
export const ingestPaths = {
  platform: () => '/v1/platform',
  tenant: (tenant: string) => `/v1/tenants/${tenant}`,
  config: (tenant: string) => `/v1/tenants/${tenant}/config`,
  previewLinks: (tenant: string) => `/v1/tenants/${tenant}/preview-links`,
  assetsMissing: (tenant: string) => `/v1/tenants/${tenant}/assets/missing`,
  asset: (tenant: string, name: string) => `/v1/tenants/${tenant}/assets/${name}`,
  item: (tenant: string, key: string) => `/v1/tenants/${tenant}/items/${key}`,
  state: (tenant: string) => `/v1/tenants/${tenant}/state`,
};

/**
 * The request bodies of one contract version. The public app parses a request with the schemas of
 * the version its `x-showcase-contract` header names, so it keeps reading a publisher that is one
 * version behind (or ahead, while the two are deployed one after the other).
 */
export interface WireSchemas {
  tenantPut: z.ZodType<TenantPutBody>;
  configPut: z.ZodType<ConfigPutBody>;
  assetsMissing: z.ZodType<AssetsMissingBody>;
  itemPut: z.ZodType<ItemPutBody>;
}

const WIRE: Record<number, WireSchemas> = {
  1: {
    tenantPut: tenantPutBody,
    configPut: configPutBody,
    assetsMissing: assetsMissingBody,
    itemPut: itemPutBody,
  },
};

/** The schemas of a contract version, or null when this build does not read it. */
export function wireSchemas(version: number): WireSchemas | null {
  if (!contractSupported(CONTRACT_RANGE, version)) return null;
  return WIRE[version] ?? null;
}

/** The contract version a request names; a request without the header speaks the oldest. */
export function contractOfHeader(value: string | null | undefined): number | null {
  if (value === null || value === undefined || value === '') return CONTRACT_RANGE.min;
  return /^[1-9]\d{0,5}$/.test(value) ? Number(value) : null;
}
