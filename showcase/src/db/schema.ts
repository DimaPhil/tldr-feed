import type { ColumnType, Generated } from 'kysely';
import type {
  AssetExt,
  SiteConfig,
  ShowcaseItemV1,
  TenantStatus,
} from '@tldr-feed/showcase-contract';
import type { Card } from '@/site/card';

type Timestamp = ColumnType<Date, Date | string | undefined, Date | string>;
/** A `jsonb` column: read as a value, written as JSON text (see `json()` in `client.ts`). */
type Json<T> = ColumnType<T, unknown, unknown>;

export interface TenantsTable {
  id: string;
  slug: string | null;
  status: TenantStatus;
  revision: number;
  deleted: Generated<boolean>;
  created_at: Generated<Date>;
  updated_at: Timestamp;
}

export interface SiteConfigsTable {
  tenant_id: string;
  channel: 'live' | 'preview';
  revision: number;
  site: Json<SiteConfig>;
  content_hash: string;
  updated_at: Timestamp;
}

export interface ItemsTable {
  tenant_id: string;
  key: string;
  revision: number;
  deleted: Generated<boolean>;
  payload_hash: string | null;
  payload: Json<ShowcaseItemV1 | null>;
  slug: string | null;
  track_id: string | null;
  featured: Generated<boolean>;
  published_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  card: Json<Card | null>;
  search: ColumnType<string | null, unknown, unknown>;
  updated_at: Timestamp;
}

export interface AssetsTable {
  tenant_id: string;
  sha256: string;
  ext: AssetExt;
  bytes: number;
  created_at: Generated<Date>;
}

export interface ItemAssetsTable {
  tenant_id: string;
  item_key: string;
  sha256: string;
  ext: AssetExt;
}

export interface SiteDomainsTable {
  domain: string;
  tenant_id: string;
  verified_at: Date | null;
  created_at: Generated<Date>;
}

export interface Database {
  tenants: TenantsTable;
  site_configs: SiteConfigsTable;
  items: ItemsTable;
  assets: AssetsTable;
  item_assets: ItemAssetsTable;
  site_domains: SiteDomainsTable;
}
