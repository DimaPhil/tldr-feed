-- A YouTube video analyzed as an article (Media Ingest `article` job): the validated article and
-- the frames its figures show. Frame files live on disk (`FRAMES_DIR/<frame_id>.webp`), named by
-- content hash, so rows only reference them; `posts.summary` keeps a plain-text rendering.
alter table posts add column article jsonb;

create table post_frames (
  post_id integer not null references posts (id) on delete cascade,
  position integer not null,
  frame_id text not null check (frame_id ~ '^[0-9a-f]{64}$'),
  at_ms integer not null,
  width integer not null,
  height integer not null,
  primary key (post_id, position)
);
