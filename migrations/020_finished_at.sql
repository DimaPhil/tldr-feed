-- When a post's last run ended (done, failed or stopped), for the jobs dashboard's recent list.
-- Earlier finishes are unknown except a done post's analysis time.
alter table posts add column finished_at timestamptz;
update posts set finished_at = analyzed_at where status = 'done';
alter table posts
  add constraint posts_finished_at check (finished_at is null or status in ('done', 'failed'));
create index posts_finished_idx on posts (finished_at) where status = 'failed';
