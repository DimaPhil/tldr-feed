-- The jobs board's Finished tab pages done and failed posts newest first by when their last run
-- ended. Without this the page scans every finished post.
create index posts_finished_desc_idx on posts (finished_at desc, id desc)
  where status in ('done', 'failed');
