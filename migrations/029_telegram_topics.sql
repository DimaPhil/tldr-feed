-- Telegram topic IDs are message IDs scoped to one forum. General has ID 1.
create table channel_topics (
  channel_id integer not null references channels (id) on delete cascade,
  topic_id integer not null check (topic_id > 0),
  title text not null,
  visible boolean not null,
  primary key (channel_id, topic_id)
);

alter table posts add column topic_id integer,
  add foreign key (channel_id, topic_id) references channel_topics (channel_id, topic_id);

create index posts_topic_idx on posts (channel_id, topic_id, published_at desc, id desc)
  where topic_id is not null;
