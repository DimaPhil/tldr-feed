-- Telegram and Instagram have no public lasting link to an account's picture: the app keeps a copy
-- on disk, named by its content hash, and serves it itself.
alter table channels drop constraint channels_avatar_url_check;
alter table channels add constraint channels_avatar_url_check check (
  avatar_url ~ '^https://(pbs\.twimg\.com|yt3\.(ggpht|googleusercontent)\.com|cdn\.discordapp\.com)/[^?#[:space:]]+(\?size=64)?$'
  or avatar_url ~ '^/avatars/[0-9a-f]{64}\.jpg$'
);
