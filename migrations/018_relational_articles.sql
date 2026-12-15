lock table posts, post_frames, post_transcripts in access exclusive mode;

alter table post_frames add unique (post_id, frame_id);

create table post_articles (
  post_id integer primary key references posts on delete cascade,
  title text not null check (title collate "C" ~ U&'[^\0009-\000D\0020\00A0\1680\2000-\200A\2028\2029\202F\205F\3000\FEFF]'),
  dek text not null,
  audience text not null,
  language text not null,
  categories text[] not null check (array_ndims(categories) <= 1 and array_position(categories, null) is null),
  first_position integer not null default 0 check (first_position = 0)
);

create table post_article_takeaways (
  post_id integer references post_articles on delete cascade,
  position integer check (position >= 0),
  label text not null,
  text text not null,
  at_ms integer not null check (at_ms between 0 and 2000000000),
  primary key (post_id, position)
);

create table post_article_sections (
  post_id integer references post_articles on delete cascade,
  position integer check (position >= 0),
  heading text not null,
  at_ms integer not null check (at_ms between 0 and 2000000000),
  paragraphs text[] not null check (array_ndims(paragraphs) <= 1 and array_position(paragraphs, null) is null),
  frame_id text,
  figure_at_ms integer check (figure_at_ms between 0 and 2000000000),
  caption text,
  alt text,
  check (num_nonnulls(frame_id, figure_at_ms, caption, alt) in (0, 4)),
  foreign key (post_id, frame_id) references post_frames (post_id, frame_id) deferrable initially deferred,
  primary key (post_id, position)
);

alter table post_articles add constraint article_requires_section
  foreign key (post_id, first_position) references post_article_sections (post_id, position)
  deferrable initially deferred;

create table post_transcript_segments (
  post_id integer references post_transcripts on delete cascade,
  position integer check (position >= 0),
  start_ms integer not null check (start_ms between 0 and 2000000000),
  end_ms integer not null check (end_ms between start_ms and 2000000000),
  text text not null,
  speaker text,
  primary key (post_id, position)
);

insert into post_articles (post_id, title, dek, audience, language, categories)
select id, article->>'title', article->>'dek', article->>'audience', article->>'language',
  array(select jsonb_array_elements_text(article->'categories'))
from posts where article is not null;

insert into post_article_takeaways (post_id, position, label, text, at_ms)
select id, ordinal - 1, item->>'label', item->>'text', (item->'atMs')::integer
from posts cross join lateral jsonb_array_elements(article->'takeaways') with ordinality as parts(item, ordinal);

insert into post_article_sections (post_id, position, heading, at_ms, paragraphs, frame_id, figure_at_ms, caption, alt)
select id, ordinal - 1, item->>'heading', (item->'atMs')::integer,
  array(select jsonb_array_elements_text(item->'paragraphs')),
  item->'figure'->>'frameId', (item->'figure'->'atMs')::integer, item->'figure'->>'caption', item->'figure'->>'alt'
from posts cross join lateral jsonb_array_elements(article->'sections') with ordinality as parts(item, ordinal);

insert into post_transcript_segments (post_id, position, start_ms, end_ms, text, speaker)
select post_id, ordinal - 1, (item->'startMs')::integer, (item->'endMs')::integer, item->>'text', item->>'speaker'
from post_transcripts cross join lateral jsonb_array_elements(segments) with ordinality as parts(item, ordinal);

alter table posts drop column article;
alter table post_transcripts drop column segments;
drop function valid_article(jsonb), valid_transcript_segments(jsonb);
drop function valid_video_ms(jsonb), valid_string_array(jsonb);
