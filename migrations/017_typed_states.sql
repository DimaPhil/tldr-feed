create type post_status as enum ('new', 'queued', 'running', 'done', 'failed');
create type media_content_type as enum ('image', 'video', 'audio');
create type media_source_kind as enum ('http', 'telegram', 'youtube');
create type prompt_content_type as enum ('text', 'image', 'video', 'audio');

drop index posts_queue_idx;
drop index posts_running_idx;
alter table posts drop constraint posts_status_check, alter column status drop default;
alter table posts
  alter column status type post_status using status::post_status,
  add constraint posts_counters check (analysis_run >= 0 and attempts >= 0 and claim_token >= 0),
  add constraint posts_links_shape check (array_ndims(links) <= 1 and array_position(links, null) is null),
  add constraint posts_categories_shape check (array_ndims(categories) <= 1 and array_position(categories, null) is null);
alter table posts alter column status set default 'new';
create index posts_queue_idx on posts (queued_at, id) where status = 'queued';
create index posts_running_idx on posts (claimed_at) where status = 'running';

alter table post_media drop constraint post_media_content_type_check;
alter table post_media
  alter column content_type type media_content_type using content_type::media_content_type,
  alter column source_kind type media_source_kind using source_kind::media_source_kind,
  add constraint post_media_position check (position >= 0);
alter table post_frames add constraint post_frames_position check (position >= 0);

alter table prompts drop constraint prompts_content_type_check;
alter table prompts alter column content_type type prompt_content_type using content_type::prompt_content_type;
