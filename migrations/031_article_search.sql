-- A synthesized Telegram summary is shorter than its video articles. Keep the
-- extra terms separate so the summary stays short and the search spans both.
alter table posts add column article_search tsvector;

update posts p set article_search = to_tsvector('simple', concat_ws(' ',
  a.title,
  (select string_agg(t.label || ' ' || t.text, ' ' order by t.position)
   from post_article_takeaways t where t.post_id = a.post_id),
  (select string_agg(s.heading || ' ' || array_to_string(s.paragraphs, ' '), ' ' order by s.position)
   from post_article_sections s where s.post_id = a.post_id),
  a.audience
))
from post_articles a
where p.id = a.post_id and p.summary = a.dek;

drop index posts_search_idx;
create index posts_search_idx on posts using gin ((search || coalesce(article_search, ''::tsvector)));
