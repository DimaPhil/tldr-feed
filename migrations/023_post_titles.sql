-- A name the owner gives a saved link; search covers it too.
alter table posts
  add column title text constraint posts_title check (title is null or (title <> '' and length(title) <= 200));

drop index posts_search_idx;
alter table posts drop column search;
alter table posts add column search tsvector generated always as (
  to_tsvector('simple', coalesce(title, '') || ' ' || coalesce(text, '') || ' ' || coalesce(summary, ''))
) stored;
create index posts_search_idx on posts using gin (search);
