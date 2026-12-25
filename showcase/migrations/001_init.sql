-- The public app's own database: nothing here comes from, or points into, the private app's.
-- Every table is keyed by tenant, and every query names the tenant it reads or writes.

create table tenants (
  id uuid primary key,
  -- The subdomain label; null once the showcase is deleted, which frees the name.
  slug text,
  status text not null check (status in ('draft', 'live', 'paused', 'archived')),
  revision integer not null check (revision >= 1),
  -- A tombstone: the showcase was deleted at `revision` and only that revision is kept.
  deleted boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (deleted = (slug is null))
);
create unique index tenants_slug_key on tenants (slug) where slug is not null;

create table site_configs (
  tenant_id uuid not null references tenants (id) on delete cascade,
  channel text not null check (channel in ('live', 'preview')),
  revision integer not null check (revision >= 1),
  site jsonb not null,
  -- SHA-256 of the canonical JSON of `site`: tells a replayed write from a conflicting one.
  content_hash text not null,
  updated_at timestamptz not null default now(),
  primary key (tenant_id, channel)
);

create table items (
  tenant_id uuid not null references tenants (id) on delete cascade,
  key text not null check (key ~ '^[0-9a-f]{16}$'),
  revision integer not null check (revision >= 1),
  -- A tombstone: the entry was withdrawn at `revision`; everything below is null.
  deleted boolean not null default false,
  payload_hash text,
  payload jsonb,
  -- What lists, feeds and the sitemap read without opening `payload`.
  slug text,
  track_id text,
  featured boolean not null default false,
  published_at timestamptz,
  card jsonb,
  search tsvector,
  updated_at timestamptz not null default now(),
  primary key (tenant_id, key),
  check (deleted = (payload is null))
);
create index items_latest on items (tenant_id, published_at desc, key) where not deleted;
create index items_search on items using gin (search);

-- An image stored for a showcase. The same bytes in two showcases are two rows and two objects.
create table assets (
  tenant_id uuid not null references tenants (id) on delete cascade,
  sha256 text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  ext text not null check (ext in ('webp', 'jpg', 'png')),
  bytes integer not null check (bytes > 0),
  created_at timestamptz not null default now(),
  primary key (tenant_id, sha256, ext)
);

-- Which entry shows which image; an image no entry (and no logo) shows is deleted.
create table item_assets (
  tenant_id uuid not null,
  item_key text not null,
  sha256 text not null,
  ext text not null,
  primary key (tenant_id, item_key, sha256, ext),
  foreign key (tenant_id, item_key) references items (tenant_id, key) on delete cascade,
  foreign key (tenant_id, sha256, ext) references assets (tenant_id, sha256, ext)
);
create index item_assets_asset on item_assets (tenant_id, sha256, ext);

-- Custom domains (v1.1): nothing reads this table yet, and no unverified name is ever routed.
create table site_domains (
  domain text primary key,
  tenant_id uuid not null references tenants (id) on delete cascade,
  verified_at timestamptz,
  created_at timestamptz not null default now()
);
create index site_domains_tenant on site_domains (tenant_id);
