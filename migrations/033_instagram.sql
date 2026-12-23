-- Public Instagram accounts as channels. Their media is stored as `instagram.com/p/<code>/` links
-- (`?img_index=` names a carousel's item); direct links expire, so they are looked up per analysis.
alter type media_source_kind add value 'instagram';
alter table channels drop constraint channels_provider;
alter table channels add constraint channels_provider
  check (provider in ('telegram', 'youtube', 'x', 'discord', 'web', 'instagram'));
-- An old pinned post is stored with the newest page; the feed holds it back until the history has
-- been read that far. Null: the source lists posts in order, or nothing was read since.
alter table channels add column history_reach timestamptz;
