import { sql, type Kysely } from 'kysely';
import { PRIORITY } from '../domain/showcase.js';
import type { DB } from './generated.js';

/**
 * What other repositories do to showcase items inside their own transactions, so a post's entries
 * change together with the post or not at all. Each is one statement.
 */

/** What every row that becomes work gets: its place in the queue and a fresh retry budget. */
export const requeued = (priority: number) => sql`
  priority = ${priority}, queued_at = now(), retry_at = null, attempts = 0, error = null,
  status = (case when showcase_items.status = 'failed' then 'pending'
    else showcase_items.status end)`;

/**
 * A post's analysis just finished (same transaction as its `done`): its entries are published
 * again (a frozen one only learns that an update waits, a withheld one stays withheld), and every
 * live showcase that publishes by itself and takes the post's channel or topic gets an entry for
 * it. An entry left behind by a deleted channel is taken over when its post is back. Returns how
 * many rows became work.
 */
export async function markAnalyzed(tx: Kysely<DB>, postId: number): Promise<number> {
  const { rows } = await sql<{ marked: number }>`
    with flagged as (
      update showcase_items set update_available = true
      where post_id = ${postId} and frozen and not update_available
      returning 1),
    bumped as (
      update showcase_items set generation = generation + 1, ${requeued(PRIORITY.auto)}
      where post_id = ${postId} and not frozen and intent <> 'withhold'
      returning 1),
    added as (
      insert into showcase_items (showcase_id, item_key, post_id, intent, priority)
      select s.id, showcase_item_key(c.provider, c.external_id, p.external_id), p.id,
        'auto', ${PRIORITY.auto}
      from posts p
      join channels c on c.id = p.channel_id
      join showcases s on s.status = 'live' and s.auto_publish
        and (s.auto_since is null or p.published_at >= s.auto_since)
      where p.id = ${postId}
        and exists (
          select 1 from showcase_sources src
          where src.showcase_id = s.id and src.channel_id = p.channel_id
            and (src.topic_id is null or src.topic_id = p.topic_id))
        and not exists (
          select 1 from showcase_items known
          where known.showcase_id = s.id and known.post_id = p.id)
      on conflict (showcase_id, item_key) do update set
        post_id = excluded.post_id, intent = 'auto', manual_exception = false,
        generation = showcase_items.generation + 1, ${requeued(PRIORITY.auto)}
      where showcase_items.post_id is null
      returning 1)
    select ((select count(*) from bumped) + (select count(*) from added))::int as marked,
      (select count(*) from flagged) as flagged`.execute(tx);
  return rows[0]?.marked ?? 0;
}

/**
 * Before a channel is deleted, in the same transaction: the entries of its posts are withheld
 * ahead of other work and taken from any publisher working on them, and a showcase about to lose
 * its last source is paused, which takes its other entries from their publishers too. The rows
 * keep their key and revision, so the publisher can still withdraw them once the posts are gone.
 * Returns how many rows became work.
 */
export async function withdrawChannel(tx: Kysely<DB>, channelId: number): Promise<number> {
  const own = sql`(select id from posts where channel_id = ${channelId})`;
  const { rows } = await sql<{ marked: number }>`
    with paused as (
      update showcases s set status = 'paused', config_generation = config_generation + 1,
        updated_at = now()
      where s.status in ('draft', 'live')
        and exists (
          select 1 from showcase_sources src
          where src.showcase_id = s.id and src.channel_id = ${channelId})
        and not exists (
          select 1 from showcase_sources src
          where src.showcase_id = s.id and src.channel_id <> ${channelId})
      returning s.id),
    fenced as (
      update showcase_items set claimed_at = null, claim_token = claim_token + 1
      where showcase_id in (select id from paused)
        and (post_id is null or post_id not in ${own})
      returning 1),
    withheld as (
      update showcase_items set
        generation = generation
          + (not (intent = 'withhold' and generation > observed_generation))::int,
        intent = 'withhold', manual_exception = false, claimed_at = null,
        claim_token = claim_token + 1, ${requeued(PRIORITY.withdraw)}
      where post_id in ${own}
      returning 1)
    select ((select count(*) from withheld) + (select count(*) from paused))::int as marked,
      (select count(*) from fenced) as fenced`.execute(tx);
  return rows[0]?.marked ?? 0;
}

/**
 * A category was renamed or is about to be deleted (same transaction): the entries of the posts
 * carrying it are derived again, since rules and mappings name categories. Call it while the posts
 * carry `name`. Frozen and withheld entries stay as they are.
 */
export async function markCategory(tx: Kysely<DB>, name: string): Promise<number> {
  const { rows } = await sql<{ marked: number }>`
    with bumped as (
      update showcase_items set generation = generation + 1, ${requeued(PRIORITY.backfill)}
      where not frozen and intent <> 'withhold' and post_id in (
        select id from posts where categories @> array[${name}]::text[])
      returning 1)
    select count(*)::int as marked from bumped`.execute(tx);
  return rows[0]?.marked ?? 0;
}
