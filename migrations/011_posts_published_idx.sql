-- Newest-first listing across channels (read API).
create index posts_published_idx on posts (published_at desc, id desc);
