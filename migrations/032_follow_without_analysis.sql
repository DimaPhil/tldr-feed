-- A followed channel can be kept up to date without analyzing its new posts: `auto_follow` alone
-- updates it, `auto_follow_since` also queues what is published from that time on.
alter table channels
  drop constraint channels_follow,
  add constraint channels_follow check (auto_follow or auto_follow_since is null);
