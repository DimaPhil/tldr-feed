lock table channels in access exclusive mode;

do $$
begin
  if exists (
    select 1 from channels
    where options <> '{}'::jsonb
      and not (provider = 'x' and options in ('{"reposts":true}'::jsonb, '{"reposts":false}'::jsonb))
  ) then
    raise exception 'Unsupported channel options; review before migrating';
  end if;
end $$;

alter table channels
  add column reposts boolean not null default false check (not reposts or provider = 'x'),
  add column avatar_url text check (
    avatar_url ~ '^https://(pbs\.twimg\.com|yt3\.(ggpht|googleusercontent)\.com|cdn\.discordapp\.com)/[^?#[:space:]]+(\?size=64)?$'
  );

update channels set reposts = true where options = '{"reposts":true}'::jsonb;

alter table channels drop column options, drop column avatar_updated_at;
drop table channel_avatars;
