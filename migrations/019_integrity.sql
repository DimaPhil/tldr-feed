-- Integrity pass: lifecycle invariants for the analysis queue, one canonical list of a post's
-- categories, one row per media item, typed channel and prompt rules, and indexes for the queue
-- sweep and channel counts. Ambiguous legacy data aborts with counts; only provably obsolete values
-- (timers and errors of states a post already left, providers media prompts ignore, duplicate
-- media rows) are normalized.
lock table categories, channels, prompts, posts, post_media, post_frames, post_articles,
  post_transcripts, post_transcript_segments in access exclusive mode;
-- Pending migrations share one transaction: check rows 018 copied now, so tables can be altered.
set constraints all immediate;

do $$
declare
  problems text[] := '{}';
  n bigint;
begin
  select count(*) into n from categories where name !~ '^\S(.*\S)?$' or strpos(name, ',') > 0;
  if n > 0 then problems := problems || format('%s blank, padded or comma category names', n); end if;
  select count(*) - count(distinct lower(name)) into n from categories;
  if n > 0 then problems := problems || format('%s case-insensitive duplicate category names', n); end if;
  select count(*) into n from post_media where analysis is not null and error is not null;
  if n > 0 then problems := problems || format('%s media items with both analysis and error', n); end if;
  select count(*) into n from post_frames f where not exists (select from post_articles a where a.post_id = f.post_id);
  if n > 0 then problems := problems || format('%s frames without an article', n); end if;
  select count(*) into n from post_transcripts t where not exists (
    select from post_transcript_segments s where s.post_id = t.post_id and s.position = 0);
  if n > 0 then problems := problems || format('%s transcripts without segment 0', n); end if;
  select count(*) into n from channels where auto_follow and auto_follow_since is null;
  if n > 0 then problems := problems || format('%s followed channels without a start time', n); end if;
  select count(*) into n from channels where history_exhausted and history_cursor is not null;
  if n > 0 then problems := problems || format('%s exhausted channels with a history cursor', n); end if;
  select count(*) into n from channels where external_id !~ '\S';
  if n > 0 then problems := problems || format('%s channels with a blank external id', n); end if;
  select count(*) into n from channels where provider not in ('telegram', 'youtube', 'x', 'discord');
  if n > 0 then problems := problems || format('%s channels of an unsupported provider', n); end if;
  select count(*) into n from prompts where prompt !~ '\S';
  if n > 0 then problems := problems || format('%s blank prompts', n); end if;
  select count(*) into n from prompts
  where content_type = 'text' and (provider = 'all' or provider !~ '\S' or model !~ '\S');
  if n > 0 then problems := problems || format('%s text prompts without a provider or with a blank model', n); end if;
  if cardinality(problems) > 0 then
    raise exception 'Migration 019 preflight failed: %', array_to_string(problems, '; ');
  end if;
end $$;

-- Timers and errors left behind by states a post already left: claims outside `running`,
-- retry times outside `queued`, errors of finished runs. Interrupted runs the lease would requeue
-- on startup are requeued now when they lack a claim.
update posts set claimed_at = null where status <> 'running' and claimed_at is not null;
update posts set retry_at = null where status <> 'queued' and retry_at is not null;
update posts set error = null where status = 'done' and error is not null;
update posts set queued_at = created_at where status = 'queued' and queued_at is null;
update posts set status = 'queued', claimed_at = null, queued_at = coalesce(queued_at, now())
where status = 'running' and (claimed_at is null or claim_token = 0 or attempts = 0);

alter table posts
  add constraint posts_claim_running check ((claimed_at is not null) = (status = 'running')),
  add constraint posts_running_claim check (status <> 'running' or (claim_token > 0 and attempts > 0)),
  add constraint posts_retry_queued check (retry_at is null or status = 'queued'),
  add constraint posts_queued_at check (status <> 'queued' or queued_at is not null),
  add constraint posts_done_error check (status <> 'done' or error is null);

-- Heartbeats rewrite `claimed_at` every few seconds; indexing running posts by id keeps those
-- updates HOT. Lease checks scan the few running rows either way.
drop index posts_running_idx;
create index posts_running_idx on posts (id) where status = 'running';
-- The auto-follow sweep looks only at posts still waiting or changed since analysis.
create index posts_pending_idx on posts (channel_id) where status = 'new' or content_changed;
-- Channel post counts read this narrow index instead of the wide post rows.
create index posts_channel_status_idx on posts (channel_id, status) include (id);

-- `posts.categories` is the one list: the article's copy went stale on every rename.
alter table post_articles drop column categories;
alter table categories
  add constraint categories_name_shape check (name ~ '^\S(.*\S)?$' and strpos(name, ',') = 0);
create unique index categories_name_lower_key on categories (lower(name));

-- One row per media item, keyed like `mediaKey`: plain links without their re-signed query.
-- Earlier duplicates keep the row holding an analysis, then the earliest.
delete from post_media m
using (
  select id, row_number() over (
    partition by post_id, source_kind,
      case when source_kind = 'http' then split_part(source_uri, '?', 1) else source_uri end
    order by (analysis is null), (error is not null), position, id
  ) as copy
  from post_media
) d
where m.id = d.id and d.copy > 1;
create unique index post_media_identity_key on post_media (post_id, source_kind,
  md5(case when source_kind = 'http' then split_part(source_uri, '?', 1) else source_uri end));
alter table post_media add constraint post_media_result check (analysis is null or error is null);

-- Frames exist for an article's figures; a transcript has at least one segment.
alter table post_frames add constraint post_frames_article
  foreign key (post_id) references post_articles on delete cascade;
alter table post_transcripts
  add column first_position integer not null default 0 check (first_position = 0),
  add constraint transcript_requires_segment foreign key (post_id, first_position)
    references post_transcript_segments (post_id, position) deferrable initially deferred;

update channels set auto_follow_since = null where not auto_follow and auto_follow_since is not null;
alter table channels
  add constraint channels_follow check (auto_follow = (auto_follow_since is not null)),
  add constraint channels_history check (not history_exhausted or history_cursor is null),
  add constraint channels_external_id check (external_id ~ '\S'),
  add constraint channels_provider check (provider in ('telegram', 'youtube', 'x', 'discord'));

-- Media prompts run on the channel's or the global media provider: `all` marks that (012). Text
-- prompts name any LLM provider; a missing model is reported when the prompt runs.
update prompts set provider = 'all', model = null
where content_type <> 'text' and (provider <> 'all' or model is not null);
alter table prompts
  add constraint prompts_prompt check (prompt ~ '\S'),
  add constraint prompts_provider check (case when content_type = 'text'
    then provider <> 'all' and provider ~ '\S' and (model is null or model ~ '\S')
    else provider = 'all' and model is null end);
