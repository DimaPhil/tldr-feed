-- Transient analysis failures are retried with backoff: `attempts` counts runs since the last
-- manual enqueue (crash recoveries included), `retry_at` holds a queued post back until then.
alter table posts add column attempts integer not null default 0;
alter table posts add column retry_at timestamptz;

-- Lease checks run on every idle poll; keep them off a full scan of posts.
create index posts_running_idx on posts (claimed_at) where status = 'running';
