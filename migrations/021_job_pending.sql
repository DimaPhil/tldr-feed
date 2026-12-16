-- `job_pending`: the item's Media Ingest job is under way (set with its job id, cleared by its
-- analysis or error), so Stop, the jobs board and job links find the current run's job even when
-- a re-analysis keeps the previous analysis. `started_at`: when the current run was claimed
-- (`claimed_at` moves with every lease renewal).
alter table post_media add column job_pending boolean not null default false;
alter table posts add column started_at timestamptz;
update posts set started_at = claimed_at where status = 'running';
