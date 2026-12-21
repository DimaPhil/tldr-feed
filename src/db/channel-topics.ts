import { sql, type Kysely } from 'kysely';
import type { ChannelTopic, FetchedPost } from '../domain/models.js';
import type { DB } from './generated.js';

// Run inside the post transaction. Topic metadata alone must never invalidate an analysis.
export async function storeTopics(
  db: Kysely<DB>,
  channelId: number,
  topics: ChannelTopic[] | undefined,
  posts: Pick<FetchedPost, 'externalId' | 'topicId'>[],
) {
  const titles = new Map(topics?.map((t) => [t.id, t.title]));
  const assigned = posts.flatMap((p) =>
    p.topicId ? [{ external_id: p.externalId, topic_id: p.topicId }] : [],
  );
  // A topic can be deleted or created between the directory and history reads.
  const ids = new Set([...titles.keys(), ...assigned.map((p) => p.topic_id)]);
  if (!topics && !ids.size) return;
  const rows = [...ids]
    .toSorted((a, b) => a - b)
    .map((id) => ({ topic_id: id, title: titles.get(id) ?? null }));
  // Keep old labels for archived posts, but only offer current topics in the picker.
  await sql`
    with incoming as (
      select * from jsonb_to_recordset(${JSON.stringify(rows)}::text::jsonb) as t(topic_id integer,title text)
    ), directory as (
      select * from incoming
      union all
      select topic_id, null::text from channel_topics
      where channel_id=${channelId} and visible and ${topics !== undefined}::boolean
        and topic_id not in (select topic_id from incoming)
    )
    insert into channel_topics(channel_id,topic_id,title,visible)
    select ${channelId}, topic_id, coalesce(title, case when topic_id=1 then 'General' else 'Topic ' || topic_id end), title is not null
    from directory order by topic_id
    on conflict(channel_id,topic_id) do update set
      title=case when excluded.visible then excluded.title else channel_topics.title end,
      visible=excluded.visible
    where ${topics !== undefined}::boolean and (channel_topics.visible <> excluded.visible
      or (excluded.visible and channel_topics.title <> excluded.title))
  `.execute(db);
  if (assigned.length)
    await sql`
    update posts set topic_id=a.topic_id
    from jsonb_to_recordset(${JSON.stringify(assigned)}::text::jsonb) as a(external_id text,topic_id integer)
    where posts.channel_id=${channelId} and posts.external_id=a.external_id
      and posts.topic_id is distinct from a.topic_id
  `.execute(db);
}
