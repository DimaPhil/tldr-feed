-- Monotonic fencing token incremented on every claim, so a stalled worker whose lease expired
-- cannot overwrite, fail, retry or extend the lease of a newer run of the same post.
alter table posts add column claim_token integer not null default 0;
