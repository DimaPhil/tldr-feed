-- Public showcase sites: each publishes chosen posts of its source channels to a public app that
-- is reached only by outbound pushes. This side keeps what should be public (`showcase_items`,
-- a ledger and work queue in one) and how far the public app has caught up with it.

-- An entry's identity in the public app: the first 16 hex digits of
-- sha256(provider \0 channel external id \0 post external id), as `itemKeyOf` computes it. Bytes
-- are concatenated, because `text` cannot hold the zero byte.
create function showcase_item_key(provider text, channel_external_id text, post_external_id text)
returns text language sql immutable strict parallel safe as $$
  select left(encode(sha256(
    convert_to(provider, 'UTF8') || '\x00'::bytea ||
    convert_to(channel_external_id, 'UTF8') || '\x00'::bytea ||
    convert_to(post_external_id, 'UTF8')), 'hex'), 16)
$$;

create type showcase_status as enum ('draft', 'live', 'paused', 'archived');

create table showcases (
  id serial primary key,
  -- Its identity in the public app; the subdomain may change.
  tenant_id uuid not null unique default gen_random_uuid(),
  slug text not null unique check (slug ~ '^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$'),
  status showcase_status not null default 'draft',
  -- From the active config (`pipeline.publish`): newly analyzed posts are added by themselves,
  -- when published from `auto_since` on.
  auto_publish boolean not null default false,
  auto_since timestamptz,
  -- Revisions of `showcase_configs`: what readers see, and what a preview link shows.
  live_revision integer check (live_revision > 0),
  preview_revision integer check (preview_revision > 0),
  -- Grows with every change the public app has to learn of; `observed_…` is the last one pushed.
  config_generation integer not null default 1 check (config_generation > 0),
  observed_config_generation integer not null default 0,
  -- What the public app holds: the revision of the last accepted push (null: it does not know
  -- the showcase yet), the subdomain and status sent with it, and the digest of each pushed
  -- config's public half, so only what changed is sent again.
  pushed_revision integer,
  pushed_slug text,
  pushed_status showcase_status,
  pushed_live_site text,
  pushed_preview_site text,
  -- The site's public address, as the public app reports it.
  site_url text,
  -- Why the last push was refused for good (e.g. the subdomain is taken).
  sync_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (observed_config_generation between 0 and config_generation),
  check (status <> 'live' or live_revision is not null),
  check ((pushed_revision is null) = (pushed_status is null)),
  check ((pushed_revision is null) = (pushed_slug is null))
);
create index showcases_dirty_idx on showcases (id)
  where config_generation > observed_config_generation;

-- Where a showcase's posts come from: a whole channel, or single topics of it.
create table showcase_sources (
  showcase_id integer not null references showcases on delete cascade,
  channel_id integer not null references channels on delete cascade,
  -- Null: every post of the channel.
  topic_id integer check (topic_id > 0),
  foreign key (channel_id, topic_id) references channel_topics (channel_id, topic_id)
    on delete cascade
);
create unique index showcase_sources_key
  on showcase_sources (showcase_id, channel_id, coalesce(topic_id, 0));
create index showcase_sources_channel_idx on showcase_sources (channel_id);

-- A channel is a source as a whole or by topics, never both.
create function showcase_sources_exclusive() returns trigger language plpgsql as $$
begin
  if exists (
    select 1 from showcase_sources other
    where other.showcase_id = new.showcase_id and other.channel_id = new.channel_id
      and (other.topic_id is null) <> (new.topic_id is null)
  ) then
    raise exception 'a showcase takes a channel as a whole or by topics, not both'
      using errcode = '23P01';
  end if;
  return new;
end $$;
create trigger showcase_sources_exclusive before insert or update on showcase_sources
  for each row execute function showcase_sources_exclusive();

-- Every configuration a showcase ever had; rows are only added, a rollback adds a copy.
create table showcase_configs (
  showcase_id integer not null references showcases on delete cascade,
  revision integer not null check (revision > 0),
  schema_version integer not null check (schema_version > 0),
  config jsonb not null check (jsonb_typeof(config) = 'object'),
  origin text not null check (origin in ('agent', 'user', 'rollback')),
  note text,
  created_at timestamptz not null default now(),
  primary key (showcase_id, revision)
);

create type showcase_draft_status as enum ('queued', 'running', 'done', 'failed');

-- A configuration being written by an agent: from a brief, or as a change to `base_revision`.
create table showcase_drafts (
  id serial primary key,
  showcase_id integer not null references showcases on delete cascade,
  -- What the site should be, or what to change.
  brief text not null default '',
  -- The revision to refine; null: write a new one.
  base_revision integer,
  provider text not null check (provider ~ '\S'),
  model text not null check (model ~ '\S'),
  status showcase_draft_status not null default 'queued',
  claim_token integer not null default 0,
  claimed_at timestamptz,
  attempts integer not null default 0,
  retry_at timestamptz,
  error text,
  -- The revision it saved.
  result_revision integer,
  created_at timestamptz not null default now(),
  finished_at timestamptz,
  check ((status = 'running') = (claimed_at is not null)),
  check (retry_at is null or status = 'queued'),
  check (status <> 'done' or (result_revision is not null and error is null))
);
create index showcase_drafts_showcase_idx on showcase_drafts (showcase_id, id desc);
create index showcase_drafts_pending_idx on showcase_drafts (id) where status in ('queued', 'running');

create type showcase_intent as enum ('auto', 'publish', 'withhold');
create type showcase_item_status as enum
  ('pending', 'published', 'review', 'skipped', 'withdrawn', 'failed');

-- One row per post a showcase publishes, considered or withdrew: what should be public
-- (`intent`, `generation`) and what the public app holds (`observed_generation`,
-- `remote_revision`). A row whose two sides differ is work for the publisher.
create table showcase_items (
  showcase_id integer not null references showcases on delete cascade,
  item_key text not null check (item_key ~ '^[0-9a-f]{16}$'),
  -- Null once the post is gone: the entry is then withdrawn under its key.
  post_id integer references posts on delete set null,

  -- `auto`: published while it passes the showcase's rules; `publish`: by hand, whatever the
  -- rules say; `withhold`: not public, and not published again by itself.
  intent showcase_intent not null default 'auto',
  -- The published version stays as it is; a new analysis only sets `update_available`.
  frozen boolean not null default false,
  update_available boolean not null default false,
  -- Published by hand although the fit check held it back.
  manual_exception boolean not null default false,
  -- Fields set by hand; they replace the derived ones at every publication.
  overrides jsonb not null default '{}' check (jsonb_typeof(overrides) = 'object'),

  -- The entry as last derived from the post, the content it was derived from, and the images
  -- already prepared for it, by their source.
  derived jsonb,
  derived_input_hash text,
  asset_map jsonb,
  last_published_snapshot jsonb,
  last_published_at timestamptz,

  -- `generation` grows with every change to what should be public; the publisher catches up to
  -- it and records how far it got in `observed_generation`.
  generation integer not null default 1 check (generation > 0),
  observed_generation integer not null default 0,
  -- The revision the public app holds; null: it holds no copy.
  remote_revision integer,
  -- Digest of the entry about to be sent (set before any request, so a retry sends the same),
  -- and of the entry the public app holds.
  payload_hash text,
  published_hash text,
  status showcase_item_status not null default 'pending',
  -- Why it is not public, or why its update waits.
  skip_reason text,
  -- Lower is sooner: withdrawals 1, by hand 10, automatic 20, backfill 30.
  priority smallint not null default 20,
  dirty boolean generated always as (
    generation > observed_generation or (post_id is null and remote_revision is not null)
  ) stored,
  -- When it last became work.
  queued_at timestamptz not null default now(),

  claim_token integer not null default 0,
  claimed_at timestamptz,
  attempts integer not null default 0,
  retry_at timestamptz,
  error text,
  created_at timestamptz not null default now(),

  primary key (showcase_id, item_key),
  check (observed_generation between 0 and generation),
  check (status <> 'published' or remote_revision is not null),
  check (status <> 'withdrawn' or remote_revision is null),
  check (not manual_exception or intent <> 'withhold')
);
create unique index showcase_items_post_key on showcase_items (showcase_id, post_id)
  where post_id is not null;
create index showcase_items_post_idx on showcase_items (post_id);
create index showcase_items_dirty_idx on showcase_items (priority, queued_at)
  where dirty and status <> 'failed';

-- A post that disappears (with its channel) takes its entry down: whatever deletes the post, the
-- entry is withheld under its key, ahead of other work, and a publisher working on it loses its
-- claim. The channel deletion marks the same rows first, so a row is counted once.
create function showcase_items_orphaned() returns trigger language plpgsql as $$
begin
  if not (old.intent = 'withhold' and old.generation > old.observed_generation) then
    new.generation := old.generation + 1;
  end if;
  new.intent := 'withhold';
  new.manual_exception := false;
  new.priority := 1;
  new.queued_at := now();
  new.claimed_at := null;
  new.claim_token := old.claim_token + 1;
  new.retry_at := null;
  new.attempts := 0;
  if old.status = 'failed' then
    new.status := 'pending';
  end if;
  return new;
end $$;
create trigger showcase_items_orphaned before update of post_id on showcase_items
  for each row when (new.post_id is null and old.post_id is not null)
  execute function showcase_items_orphaned();
