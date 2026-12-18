-- `web` channels are collections of web pages saved one link at a time (`unsorted` holds pages
-- saved without one). Nothing syncs them: they are never followed and have no history to page.
alter table channels drop constraint channels_provider;
alter table channels
  add constraint channels_provider check (provider in ('telegram', 'youtube', 'x', 'discord', 'web')),
  add constraint channels_web_collection check (
    provider <> 'web' or (not auto_follow and history_exhausted)
  );
