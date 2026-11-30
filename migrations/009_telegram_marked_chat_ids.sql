-- telegram-proxy-api#9 returns marked chat ids (-100…) where it used to return bare ones, and
-- now answers 404 for an unknown bare id. Media stored before used the bare id in its Media
-- Ingest source (tg://chat/<bare>/<message>); address it by the channel's marked id, which is
-- what new syncs store, so re-synced posts don't gain a duplicate and old media stays readable.
update post_media m
set source_uri = 'tg://chat/' || c.external_id || '/' || substring(m.source_uri from '^tg://chat/[^/]+/(.+)$')
from posts p
join channels c on c.id = p.channel_id
where m.post_id = p.id
  and c.provider = 'telegram'
  and m.source_kind = 'telegram'
  and m.source_uri ~ '^tg://chat/[^/]+/.+$'
  and m.source_uri not like 'tg://chat/' || c.external_id || '/%';
