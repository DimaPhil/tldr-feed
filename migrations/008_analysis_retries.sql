-- Transient analysis failures are retried with backoff: `attempts` counts runs since the last
-- manual enqueue (crash recoveries included), `retry_at` holds a queued post back until then.
alter table posts add column attempts integer not null default 0;
alter table posts add column retry_at timestamptz;

-- Lease checks run on every idle poll; keep them off a full scan of posts.
create index posts_running_idx on posts (claimed_at) where status = 'running';

-- Set when a stored post gains text or media (a growing self-thread, an album fetched in parts),
-- in the same transaction as the change, so the re-analysis it calls for survives a crash and
-- a run that started before the change is queued again instead of finishing as done.
alter table posts add column content_changed boolean not null default false;

-- Set when a finished analysis is redone by hand: Media Ingest must process the media again
-- instead of returning its retained result. Other runs may reuse retained results.
alter table posts add column force_fresh boolean not null default false;
