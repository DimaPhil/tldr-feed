-- A missing topic override inherits the channel prompt, then the global prompt.
alter table prompts
  add column topic_id integer,
  add constraint prompts_topic_channel check (topic_id is null or channel_id is not null),
  add foreign key (channel_id, topic_id) references channel_topics (channel_id, topic_id) on delete cascade,
  drop constraint prompts_channel_id_content_type_key,
  add unique nulls not distinct (channel_id, topic_id, content_type);
