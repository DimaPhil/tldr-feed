-- What a video's article was written from and by: the timed transcript, the spoken language, the
-- writer (Media Ingest provider and model) and the speech recognition engine. Kept apart from
-- `posts`, so lists never load the segments; replaced with the article on every analysis.
create table post_transcripts (
  post_id integer primary key references posts (id) on delete cascade,
  segments jsonb not null,
  duration_ms integer not null,
  language text,
  writer text not null,
  writer_model text not null,
  engine text not null
);
