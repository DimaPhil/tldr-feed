-- Cheap change detection: the newest-item marker a source reported at the last full sync, and
-- when that sync ran. The monitor skips full syncs while the marker is unchanged.
alter table channels add column latest_marker text;
alter table channels add column synced_at timestamptz;
