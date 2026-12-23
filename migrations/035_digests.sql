-- A digest per section: one text over the section's analyzed posts, written by a subscription
-- agent at the section's own times of the day.
create table digest_settings (
  section_id integer primary key references sections on delete cascade,
  -- Times of day (`HH:MM`) in `time_zone`; none: digests are only written by hand.
  times text[] not null
    check (array_to_string(times, ',', '?') ~ '^(([01][0-9]|2[0-3]):[0-5][0-9](,(?=.)|$))*$'),
  time_zone text not null check (time_zone ~ '\S'),
  provider text not null check (provider ~ '\S'),
  model text not null check (model ~ '\S'),
  -- Null: the app's own prompt.
  prompt text check (prompt ~ '\S'),
  -- Scheduled times up to this one have their digest, or came before the schedule was saved.
  scheduled_through timestamptz not null default now()
);

create type digest_status as enum ('queued', 'running', 'done', 'failed');

create table digests (
  id serial primary key,
  section_id integer not null references sections on delete cascade,
  -- The digest covers the 24 hours up to this time.
  window_end timestamptz not null,
  status digest_status not null default 'queued',
  -- The headline and the text are kept while the digest is written again.
  title text check (title ~ '\S'),
  content text,
  -- Who wrote `content`; null when there was nothing to write about.
  provider text,
  model text,
  written_at timestamptz,
  read_at timestamptz,
  error text,
  attempts integer not null default 0,
  claim_token integer not null default 0,
  claimed_at timestamptz,
  retry_at timestamptz,
  check ((status = 'running') = (claimed_at is not null)),
  check (retry_at is null or status = 'queued'),
  check (status <> 'done' or (content is not null and error is null)),
  check ((content is null) = (written_at is null)),
  check ((provider is null) = (model is null)),
  check (title is null or content is not null),
  check (read_at is null or content is not null)
);
create index digests_section_idx on digests (section_id, window_end desc, id desc);
create index digests_pending_idx on digests (window_end) where status in ('queued', 'running');

-- The posts a digest was written from: its sources, and what later digests need not repeat.
create table digest_posts (
  digest_id integer not null references digests on delete cascade,
  post_id integer not null references posts on delete cascade,
  primary key (digest_id, post_id)
);
create index digest_posts_post_idx on digest_posts (post_id);

-- The images a digest shows, by the number its text uses (`I3`).
create table digest_images (
  digest_id integer not null references digests on delete cascade,
  ref integer not null check (ref > 0),
  post_id integer not null references posts on delete cascade,
  -- Where the app serves its copy: a video frame, or a picture of a post.
  path text not null check (path ~ '^/(frames/[0-9a-f]{64}\.webp|pictures/[0-9a-f]{64}\.jpg)$'),
  width integer not null check (width > 0),
  height integer not null check (height > 0),
  -- The frame's moment in its video.
  at_ms integer check (at_ms >= 0),
  primary key (digest_id, ref)
);
create index digest_images_post_idx on digest_images (post_id);
