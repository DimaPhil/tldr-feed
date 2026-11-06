-- Small profile images, kept apart from channels so channel listings stay light.
create table channel_avatars (
  channel_id integer primary key references channels (id) on delete cascade,
  content_type text not null,
  data bytea not null
);

-- Set when an avatar is stored; versions the avatar URL for long-lived browser caching.
alter table channels add column avatar_updated_at timestamptz;
