create table categories (
  id serial primary key,
  name text not null unique,
  description text not null default '',
  created_at timestamptz not null default now()
);

create table channels (
  id serial primary key,
  provider text not null,
  external_id text not null,
  handle text not null,
  title text not null,
  url text not null,
  auto_follow boolean not null default false,
  auto_follow_since timestamptz,
  history_cursor text,
  history_exhausted boolean not null default false,
  last_checked_at timestamptz,
  last_error text,
  created_at timestamptz not null default now(),
  unique (provider, external_id)
);

-- channel_id null = global prompt. One prompt per content type per scope.
create table prompts (
  id serial primary key,
  channel_id integer references channels (id) on delete cascade,
  content_type text not null check (content_type in ('text', 'image', 'video', 'audio')),
  prompt text not null,
  provider text not null,
  model text,
  updated_at timestamptz not null default now(),
  unique nulls not distinct (channel_id, content_type)
);

create table posts (
  id serial primary key,
  channel_id integer not null references channels (id) on delete cascade,
  external_id text not null,
  published_at timestamptz not null,
  text text not null default '',
  url text not null,
  links text[] not null default '{}',
  status text not null default 'new' check (status in ('new', 'queued', 'running', 'done', 'failed')),
  summary text,
  categories text[] not null default '{}',
  error text,
  analysis_run integer not null default 0,
  queued_at timestamptz,
  analyzed_at timestamptz,
  created_at timestamptz not null default now(),
  search tsvector generated always as (
    to_tsvector('simple', coalesce(text, '') || ' ' || coalesce(summary, ''))
  ) stored,
  unique (channel_id, external_id)
);

create index posts_channel_published_idx on posts (channel_id, published_at desc, id desc);
create index posts_queue_idx on posts (queued_at) where status = 'queued';
create index posts_search_idx on posts using gin (search);
create index posts_categories_idx on posts using gin (categories);

create table post_media (
  id serial primary key,
  post_id integer not null references posts (id) on delete cascade,
  position integer not null,
  content_type text not null check (content_type in ('image', 'video', 'audio')),
  url text not null,
  source_kind text not null,
  source_uri text not null,
  job_id text,
  analysis text,
  error text,
  unique (post_id, position)
);

create table settings (
  key text primary key,
  value text not null,
  updated_at timestamptz not null default now()
);
