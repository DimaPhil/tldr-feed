import { entryPath } from '@tldr-feed/showcase-contract';
import { type RawBuilder, sql } from 'kysely';
import { postTitle } from '../article/article-markdown.js';
import { storedSegments } from '../article/article.js';
import type { ContentType } from '../domain/content-type.js';
import {
  type AssetMap,
  type ConfigOrigin,
  type ConfigRevision,
  type DerivedItem,
  type DraftClaim,
  type DraftEvidence,
  type ItemClaim,
  type ItemContent,
  type ItemCounts,
  type ItemIntent,
  type ItemOverrides,
  type ItemStatus,
  type LedgerEntry,
  PRIORITY,
  type PostContext,
  type PublishBadge,
  type PublishingJob,
  type RuleFacts,
  type SamplePost,
  type Showcase,
  type ShowcaseDraft,
  type ShowcaseItem,
  type ShowcaseSource,
  type ShowcaseStatus,
  type ShowcaseSummary,
  type SourceRef,
  type StoredConfig,
  type TenantPush,
  type TenantSync,
} from '../domain/showcase.js';
import { UserError } from '../lib/errors.js';
import { database, type Sql } from './client.js';
import type { Json } from './generated.js';
import { requeued } from './showcase-hooks.js';

const json = (value: unknown) => sql<Json>`${JSON.stringify(value)}::text::jsonb`;
const interval = (ms: number) => sql`${ms} * interval '1 millisecond'`;

const SHOWCASE = sql`s.id, s.tenant_id, s.slug, s.status, s.auto_publish, s.auto_since,
  s.live_revision, s.preview_revision, s.config_generation, s.observed_config_generation,
  s.pushed_revision, s.site_url, s.sync_error, s.created_at, s.updated_at`;

/**
 * An item the publisher may take: it has work, its showcase is known to the public app, and the
 * showcase is open for it. A paused showcase still withdraws; an archived one does nothing.
 */
const CLAIMABLE = sql`i.dirty and i.status <> 'failed' and s.pushed_revision is not null
  and (s.status in ('draft', 'live')
    or (s.status = 'paused' and (i.post_id is null or i.intent = 'withhold')))`;

/** Whether post `p` comes from a source of showcase `s`. */
const member = (showcase: RawBuilder<unknown>) => sql`exists (
  select 1 from showcase_sources src
  where src.showcase_id = ${showcase} and src.channel_id = p.channel_id
    and (src.topic_id is null or src.topic_id = p.topic_id))`;

/** `RuleFacts` of post `p` for a showcase; `phrases` are lowercase. */
const facts = (showcase: RawBuilder<unknown>, phrases: string[]) => sql`
  p.id as post_id, p.channel_id, p.topic_id,
  array(select cat.id from categories cat where cat.name = any(p.categories) order by cat.id)
    as category_ids,
  array(select distinct m.content_type::text from post_media m where m.post_id = p.id)
    || (case when p.text <> '' then array['text'] else array[]::text[] end) as content_types,
  exists (select 1 from post_articles a where a.post_id = p.id) as has_article,
  length(coalesce(p.summary, '')) as chars,
  array(select phrase from unnest(${phrases}::text[]) as phrase
    where strpos(lower(p.text || ' ' || coalesce(p.summary, '')), phrase) > 0) as excluded,
  ${member(showcase)} as member`;

const ITEM = sql`i.showcase_id, i.item_key, i.post_id, i.intent, i.status, i.frozen,
  i.update_available, i.manual_exception, i.overrides, i.skip_reason, i.error,
  (i.remote_revision is not null) as live, i.dirty, (i.claimed_at is not null) as running,
  i.attempts, i.retry_at, i.queued_at, i.last_published_at,
  i.last_published_snapshot->>'slug' as published_slug,
  i.last_published_snapshot->>'title' as published_title,
  (select site.site_url from showcases site where site.id = i.showcase_id) as site_url,
  p.title as name, left(p.text, 300) as text, a.title as article_title`;

interface ItemRow extends Omit<ShowcaseItem, 'title' | 'publicUrl'> {
  publishedTitle: string | null;
  siteUrl: string | null;
  name: string | null;
  text: string | null;
  articleTitle: string | null;
}

function toItem<Row extends ItemRow>(row: Row) {
  const { publishedTitle, siteUrl, name, text, articleTitle, ...item } = row;
  const title =
    item.postId === null || text === null
      ? (publishedTitle ?? item.itemKey)
      : postTitle({
          id: item.postId,
          title: name,
          text,
          article: articleTitle === null ? null : { title: articleTitle },
        });
  // Addresses come from the public app: the site's as it reported it, the entry's under it.
  const publicUrl =
    item.live && siteUrl && item.publishedSlug
      ? `${siteUrl.replace(/\/+$/u, '')}${entryPath({ slug: item.publishedSlug, key: item.itemKey })}`
      : null;
  return { ...item, title, publicUrl };
}

/** A change made by hand that makes the row work for the publisher. */
const bump = (priority: number) => sql`generation = generation + 1, ${requeued(priority)}`;

/** An item change made by hand, by the row's key. */
export type ItemChange =
  | { kind: 'unpublish' }
  | { kind: 'publishAnyway' }
  | { kind: 'dismiss' }
  | { kind: 'freeze'; frozen: boolean }
  | { kind: 'acceptUpdate' }
  | { kind: 'overrides'; overrides: ItemOverrides };

export interface ItemFilter {
  /** `review`: held for a decision; `pending`: with work for the publisher. */
  status?: ItemStatus | 'live';
  limit?: number;
  offset?: number;
}

export interface BackfillFilter {
  since?: Date;
  until?: Date;
  topicId?: number;
  limit: number;
}

/** A new config revision and what it does to the showcase. */
export interface NewRevision {
  config: unknown;
  schemaVersion: number;
  origin: ConfigOrigin;
  note: string | null;
  /** Also make it the revision readers see, with what its pipeline says about publishing. */
  publish: { autoPublish: boolean; autoSince: Date | null } | null;
  /** Derive every entry again: the revision changes what entries say or which ones qualify. */
  bumpItems: boolean;
}

/** Rule facts of a ledger row, with what the public app holds of it. */
export type ItemFacts = RuleFacts & { itemKey: string; live: boolean; status: ItemStatus };

/**
 * Showcases, their configuration revisions and the ledger of what each one publishes. All claims
 * use a fencing token: a write of a run that lost its claim changes nothing.
 */
export class ShowcaseRepo {
  private readonly db;

  constructor(client: Sql) {
    this.db = database(client);
  }

  /** Every showcase with its site name and item counts, archived ones last; one query. */
  async list(): Promise<ShowcaseSummary[]> {
    const { rows } = await sql<Showcase & ItemCounts & { name: string; sources: number }>`
      select ${SHOWCASE}, coalesce(c.config->'site'->>'name', s.slug) as name,
        (select count(*)::int from showcase_sources src where src.showcase_id = s.id) as sources,
        n.published, n.pending, n.review, n.failed, n.skipped, n.withdrawn
      from showcases s
      left join showcase_configs c on c.showcase_id = s.id
        and c.revision = coalesce(s.preview_revision, s.live_revision)
      cross join lateral (
        select count(*) filter (where i.remote_revision is not null)::int as published,
          count(*) filter (where i.dirty and i.status <> 'failed')::int as pending,
          count(*) filter (where i.status = 'review' or i.update_available)::int as review,
          count(*) filter (where i.status = 'failed')::int as failed,
          count(*) filter (where i.status = 'skipped' and not i.dirty)::int as skipped,
          count(*) filter (where i.status = 'withdrawn' and not i.dirty)::int as withdrawn
        from showcase_items i where i.showcase_id = s.id) n
      order by (s.status = 'archived'), s.slug`.execute(this.db);
    return rows.map(({ published, pending, review, failed, skipped, withdrawn, ...showcase }) => ({
      ...showcase,
      counts: { published, pending, review, failed, skipped, withdrawn },
    }));
  }

  async get(id: number): Promise<Showcase | null> {
    const { rows } = await sql<Showcase>`
      select ${SHOWCASE} from showcases s where s.id = ${id}`.execute(this.db);
    return rows[0] ?? null;
  }

  /** A showcase's sources, with the current title of each topic and whether it is still listed. */
  async sources(id: number): Promise<ShowcaseSource[]> {
    const { rows } = await sql<ShowcaseSource>`
      select src.channel_id, src.topic_id, c.title as channel_title, c.provider,
        t.title as topic_title, coalesce(not t.visible, false) as topic_hidden
      from showcase_sources src
      join channels c on c.id = src.channel_id
      left join channel_topics t on t.channel_id = src.channel_id and t.topic_id = src.topic_id
      where src.showcase_id = ${id}
      order by c.title, src.channel_id, src.topic_id nulls first`.execute(this.db);
    return rows;
  }

  /** The showcases that take a channel or one of its topics; for the channel page's button. */
  async ofChannel(
    channelId: number,
  ): Promise<{ id: number; slug: string; topicId: number | null }[]> {
    const { rows } = await sql<{ id: number; slug: string; topicId: number | null }>`
      select s.id, s.slug, src.topic_id
      from showcase_sources src join showcases s on s.id = src.showcase_id
      where src.channel_id = ${channelId} and s.status <> 'archived'
      order by s.slug, src.topic_id nulls first`.execute(this.db);
    return rows;
  }

  /** Revisions newest first, without their configs. */
  async revisions(id: number, limit = 50): Promise<ConfigRevision[]> {
    return this.db
      .selectFrom('showcaseConfigs')
      .select(['revision', 'origin', 'note', 'createdAt'])
      .where('showcaseId', '=', id)
      .orderBy('revision', 'desc')
      .limit(limit)
      .execute() as Promise<ConfigRevision[]>;
  }

  /** One revision; `revision` null: the active one (live, else the draft). */
  async config(id: number, revision: number | null = null): Promise<StoredConfig | null> {
    const { rows } = await sql<StoredConfig>`
      select c.showcase_id, c.revision, c.origin, c.note, c.created_at, c.config
      from showcase_configs c join showcases s on s.id = c.showcase_id
      where c.showcase_id = ${id}
        and c.revision = coalesce(${revision}::int, s.live_revision, s.preview_revision)`.execute(
      this.db,
    );
    return rows[0] ?? null;
  }

  /** The config readers see and the draft a preview shows (the same row when they agree). */
  async configs(id: number): Promise<{ live: StoredConfig | null; preview: StoredConfig | null }> {
    const { rows } = await sql<StoredConfig & { isLive: boolean; isPreview: boolean }>`
      select c.showcase_id, c.revision, c.origin, c.note, c.created_at, c.config,
        (c.revision is not distinct from s.live_revision) as is_live,
        (c.revision is not distinct from s.preview_revision) as is_preview
      from showcase_configs c join showcases s on s.id = c.showcase_id
      where c.showcase_id = ${id} and c.revision in (s.live_revision, s.preview_revision)`.execute(
      this.db,
    );
    const pick = (row: (typeof rows)[number] | undefined): StoredConfig | null => {
      if (!row) return null;
      const { isLive: _isLive, isPreview: _isPreview, ...config } = row;
      return config;
    };
    return {
      live: pick(rows.find((row) => row.isLive)),
      preview: pick(rows.find((row) => row.isPreview)),
    };
  }

  async counts(id: number): Promise<ItemCounts> {
    const { rows } = await sql<ItemCounts>`
      select count(*) filter (where remote_revision is not null)::int as published,
        count(*) filter (where dirty and status <> 'failed')::int as pending,
        count(*) filter (where status = 'review' or update_available)::int as review,
        count(*) filter (where status = 'failed')::int as failed,
        count(*) filter (where status = 'skipped' and not dirty)::int as skipped,
        count(*) filter (where status = 'withdrawn' and not dirty)::int as withdrawn
      from showcase_items where showcase_id = ${id}`.execute(this.db);
    return rows[0]!;
  }

  /**
   * Creates a draft showcase with its sources and first config revision, in one statement. Throws
   * a `UserError` when the subdomain is taken here.
   */
  async create(input: {
    slug: string;
    sources: SourceRef[];
    config: unknown;
    schemaVersion: number;
    origin: ConfigOrigin;
  }): Promise<number> {
    const sources = input.sources.map((source) => ({
      channel_id: source.channelId,
      topic_id: source.topicId,
    }));
    try {
      const { rows } = await sql<{ id: number }>`
        with created as (
          insert into showcases (slug, preview_revision) values (${input.slug}, 1) returning id),
        config as (
          insert into showcase_configs (showcase_id, revision, schema_version, config, origin)
          select id, 1, ${input.schemaVersion}, ${json(input.config)}, ${input.origin}
          from created),
        linked as (
          insert into showcase_sources (showcase_id, channel_id, topic_id)
          select created.id, src.channel_id, src.topic_id
          from created, jsonb_to_recordset(${json(sources)}) as src(channel_id int, topic_id int))
        select id from created`.execute(this.db);
      return rows[0]!.id;
    } catch (error) {
      throw sourceError(error);
    }
  }

  /**
   * Replaces a showcase's sources, one change at a time per showcase. When a source is dropped, the
   * automatic entries whose post no longer comes from a source become work ahead of everything
   * else, so the publisher withdraws them; frozen ones and the ones published by hand stay. Three
   * statements: the lock is taken before the others look, and what is dropped must be gone before
   * the rule "whole or by topics" sees the rest. Returns how many entries became work.
   */
  async setSources(id: number, sources: SourceRef[]): Promise<number> {
    const rows = sources.map((source) => ({
      channel_id: source.channelId,
      topic_id: source.topicId,
    }));
    const wanted = sql`jsonb_to_recordset(${json(rows)}) as wanted(channel_id int, topic_id int)`;
    try {
      return await this.db.transaction().execute(async (tx) => {
        await sql`select id from showcases where id = ${id} for update`.execute(tx);
        const dropped = await sql<{ marked: number }>`
          with dropped as (
            delete from showcase_sources old where old.showcase_id = ${id} and not exists (
              select 1 from ${wanted} where wanted.channel_id = old.channel_id
                and wanted.topic_id is not distinct from old.topic_id)
            returning 1),
          bumped as (
            update showcase_items set ${bump(PRIORITY.withdraw)}
            where exists (select 1 from dropped) and showcase_id = ${id}
              and intent = 'auto' and not frozen
              and exists (
                select 1 from posts p where p.id = showcase_items.post_id and not exists (
                  select 1 from ${wanted} where wanted.channel_id = p.channel_id
                    and (wanted.topic_id is null or wanted.topic_id = p.topic_id)))
            returning 1)
          select count(*)::int as marked from bumped`.execute(tx);
        await sql`
          insert into showcase_sources (showcase_id, channel_id, topic_id)
          select ${id}, wanted.channel_id, wanted.topic_id from ${wanted}
          where not exists (
            select 1 from showcase_sources old where old.showcase_id = ${id}
              and old.channel_id = wanted.channel_id
              and old.topic_id is not distinct from wanted.topic_id)`.execute(tx);
        return dropped.rows[0]?.marked ?? 0;
      });
    } catch (error) {
      throw sourceError(error);
    }
  }

  /**
   * Adds a config revision as the showcase's draft, and as what readers see when `publish` is
   * given; with `bumpItems`, every entry that is neither frozen nor withheld is derived again.
   * One statement. The revision's number comes from the showcase's row (`preview_revision` is
   * always the newest one), whose lock makes revisions saved at the same time wait for each other:
   * a `max(revision) + 1` would be read from before the wait and collide. Returns the number, or
   * null when the showcase does not exist.
   */
  async addRevision(id: number, input: NewRevision): Promise<number | null> {
    const publish = input.publish !== null;
    const { rows } = await sql<{ revision: number }>`
      with moved as (
        update showcases s set preview_revision = coalesce(s.preview_revision, 0) + 1,
          live_revision = case when ${publish} then coalesce(s.preview_revision, 0) + 1
            else s.live_revision end,
          auto_publish = case when ${publish} then ${input.publish?.autoPublish ?? false}
            else s.auto_publish end,
          auto_since = case when ${publish} then ${input.publish?.autoSince ?? null}::timestamptz
            else s.auto_since end,
          config_generation = s.config_generation + 1, sync_error = null, updated_at = now()
        where s.id = ${id}
        returning s.id, s.preview_revision as revision),
      added as (
        insert into showcase_configs (showcase_id, revision, schema_version, config, origin, note)
        select id, revision, ${input.schemaVersion}, ${json(input.config)}, ${input.origin},
          ${input.note}
        from moved returning revision),
      bumped as (
        update showcase_items set generation = generation + 1, ${requeued(PRIORITY.backfill)}
        where ${input.bumpItems} and showcase_id = ${id} and post_id is not null
          and not frozen and intent <> 'withhold')
      select revision from added`.execute(this.db);
    return rows[0]?.revision ?? null;
  }

  /**
   * Makes a draft showcase live with its draft config as what readers see. Nothing is published
   * by this: entries appear as they are published. False: it was not a draft at that revision.
   */
  async goLive(
    id: number,
    revision: number,
    publish: { autoPublish: boolean; autoSince: Date | null },
  ): Promise<boolean> {
    const result = await this.db
      .updateTable('showcases')
      .set((eb) => ({
        status: 'live',
        liveRevision: revision,
        autoPublish: publish.autoPublish,
        autoSince: publish.autoSince,
        configGeneration: eb('configGeneration', '+', 1),
        syncError: null,
        updatedAt: sql<Date>`now()`,
      }))
      .where('id', '=', id)
      .where('status', '=', 'draft')
      .where('previewRevision', '=', revision)
      .executeTakeFirstOrThrow();
    return result.numUpdatedRows > 0n;
  }

  /**
   * Pauses or archives a showcase and takes its entries from the publishers working on them, so a
   * write that is under way cannot land after the site went down. False: nothing changed.
   */
  async suspend(id: number, to: 'paused' | 'archived'): Promise<boolean> {
    const from: ShowcaseStatus[] =
      to === 'paused' ? ['draft', 'live'] : ['draft', 'live', 'paused'];
    const { rows } = await sql<{ id: number }>`
      with moved as (
        update showcases set status = ${to}::showcase_status,
          config_generation = config_generation + 1, sync_error = null, updated_at = now()
        where id = ${id} and status::text = any(${from}::text[])
        returning id),
      fenced as (
        update showcase_items set claimed_at = null, claim_token = claim_token + 1
        where showcase_id in (select id from moved))
      select id from moved`.execute(this.db);
    return rows.length > 0;
  }

  /** Reopens a paused showcase as what it was: live once it went live, else a draft. */
  async resume(id: number): Promise<boolean> {
    const result = await this.db
      .updateTable('showcases')
      .set((eb) => ({
        status: sql<ShowcaseStatus>`(case when live_revision is null then 'draft' else 'live' end)::showcase_status`,
        configGeneration: eb('configGeneration', '+', 1),
        syncError: null,
        updatedAt: sql<Date>`now()`,
      }))
      .where('id', '=', id)
      .where('status', '=', 'paused')
      .executeTakeFirstOrThrow();
    return result.numUpdatedRows > 0n;
  }

  /** Changes the subdomain; the public app moves the site at the next push. */
  async rename(id: number, slug: string): Promise<void> {
    try {
      await this.db
        .updateTable('showcases')
        .set((eb) => ({
          slug,
          configGeneration: eb('configGeneration', '+', 1),
          syncError: null,
          updatedAt: sql<Date>`now()`,
        }))
        .where('id', '=', id)
        .execute();
    } catch (error) {
      throw sourceError(error);
    }
  }

  /**
   * Forgets a showcase with its ledger. Only once the public app deleted it: afterwards nothing
   * here knows what is still to be taken down.
   */
  async delete(id: number): Promise<void> {
    await this.db.deleteFrom('showcases').where('id', '=', id).execute();
  }

  /** Showcases whose public copy is behind, with the configs to send. */
  async unsynced(): Promise<TenantSync[]> {
    const { rows } = await sql<TenantSync>`
      select s.id, s.tenant_id, s.slug, s.status, s.config_generation, s.pushed_revision,
        s.pushed_slug, s.pushed_status, s.pushed_live_site, s.pushed_preview_site,
        live.config as live_config, preview.config as preview_config
      from showcases s
      left join showcase_configs live
        on live.showcase_id = s.id and live.revision = s.live_revision
      left join showcase_configs preview
        on preview.showcase_id = s.id and preview.revision = s.preview_revision
      where s.config_generation > s.observed_config_generation
      order by s.id`.execute(this.db);
    return rows;
  }

  /**
   * Records what pushes left in the public app, all in one statement. A showcase that changed
   * since its push started keeps what it had: it is pushed again anyway. So does one whose
   * generation another push already brought home: the slower of two pushes of one generation (an
   * operator's `syncNow` beside the round) must not undo what the faster one recorded.
   */
  async savePushes(pushes: TenantPush[]): Promise<void> {
    if (pushes.length === 0) return;
    const rows = pushes.map(({ id, generation, pushed, caughtUp, syncError, raiseAbove }) => ({
      id,
      generation,
      revision: pushed?.revision ?? null,
      slug: pushed?.slug ?? null,
      status: pushed?.status ?? null,
      live_site: pushed?.liveSite ?? null,
      preview_site: pushed?.previewSite ?? null,
      site_url: pushed?.siteUrl ?? null,
      caught_up: caughtUp,
      sync_error: syncError,
      raise_above: raiseAbove,
    }));
    await sql`
      update showcases s set
        pushed_revision = r.revision, pushed_slug = r.slug,
        pushed_status = r.status::showcase_status, pushed_live_site = r.live_site,
        pushed_preview_site = r.preview_site, site_url = coalesce(r.site_url, s.site_url),
        observed_config_generation = case when r.caught_up and r.raise_above is null
          then r.generation else s.observed_config_generation end,
        config_generation = case when r.raise_above is null then s.config_generation
          else greatest(s.config_generation, r.raise_above) + 1 end,
        sync_error = r.sync_error
      from jsonb_to_recordset(${json(rows)}) as r(
        id int, generation int, revision int, slug text, status text, live_site text,
        preview_site text, site_url text, caught_up boolean, sync_error text, raise_above int)
      where s.id = r.id and s.config_generation = r.generation
        and s.observed_config_generation < r.generation`.execute(this.db);
  }

  /**
   * Takes the most urgent item with work that is due and not held by a live claim, and starts its
   * lease under a new fencing token. Comes with its showcase and the showcase's active config.
   */
  async claimNext(leaseMs: number): Promise<ItemClaim | null> {
    const { rows } = await sql<
      Omit<ItemClaim, 'showcase'> & {
        tenantId: string;
        slug: string;
        showcaseStatus: ShowcaseStatus;
        siteUrl: string | null;
      }
    >`
      with next as (
        select i.showcase_id, i.item_key
        from showcase_items i join showcases s on s.id = i.showcase_id
        where ${CLAIMABLE}
          and (i.retry_at is null or i.retry_at <= now())
          and (i.claimed_at is null or i.claimed_at < now() - ${interval(leaseMs)})
        order by i.priority, i.queued_at, i.item_key
        limit 1
        for update of i skip locked)
      update showcase_items i set claim_token = i.claim_token + 1, claimed_at = now(),
        attempts = i.attempts + 1, retry_at = null
      from next
      join showcases s on s.id = next.showcase_id
      left join showcase_configs c on c.showcase_id = s.id
        and c.revision = coalesce(s.live_revision, s.preview_revision)
      where i.showcase_id = next.showcase_id and i.item_key = next.item_key
      returning i.showcase_id, i.item_key, i.claim_token, i.generation, i.attempts, i.post_id,
        i.intent, i.frozen, i.manual_exception, i.status, i.overrides, i.derived,
        i.derived_input_hash, i.asset_map, i.remote_revision, i.payload_hash, i.published_hash,
        i.last_published_snapshot->>'slug' as published_slug,
        s.tenant_id, s.slug, s.status as showcase_status, s.site_url, c.config`.execute(this.db);
    const row = rows[0];
    if (!row) return null;
    const { tenantId, slug, showcaseStatus, siteUrl, ...claim } = row;
    return {
      ...claim,
      showcase: { id: claim.showcaseId, tenantId, slug, status: showcaseStatus, siteUrl },
    };
  }

  /**
   * Time until there may be work for the publisher: an item or a draft is due, or the lease of one
   * taken by a run that died expires; null when nothing waits. `exceptDraft`: the draft this
   * process is writing. `draftsOnly`: items do not count (the publisher sends nothing just now).
   */
  async msUntilNext(
    leaseMs: number,
    draftLeaseMs: number,
    exceptDraft: number | null,
    draftsOnly = false,
  ): Promise<number | null> {
    const { rows } = await sql<{ ms: number | null }>`
      select (extract(epoch from least(
        (select min(case when i.claimed_at >= now() - ${interval(leaseMs)}
            then i.claimed_at + ${interval(leaseMs)} else coalesce(i.retry_at, now()) end)
          from showcase_items i join showcases s on s.id = i.showcase_id
          where not ${draftsOnly} and ${CLAIMABLE}),
        (select min(case when d.status = 'queued' then coalesce(d.retry_at, now())
            else d.claimed_at + ${interval(draftLeaseMs)} end)
          from showcase_drafts d
          where d.status in ('queued', 'running') and d.id is distinct from ${exceptDraft}::int)
      ) - now()) * 1000)::float8 as ms`.execute(this.db);
    return rows[0]?.ms ?? null;
  }

  /** Renews an item's lease; false: the claim is lost. */
  async renew(claim: ItemClaim): Promise<boolean> {
    const result = await this.held(claim)
      .set({ claimedAt: sql<Date>`now()` })
      .executeTakeFirstOrThrow();
    return result.numUpdatedRows > 0n;
  }

  /**
   * Stores the entry about to be sent, before any request: a retry then sends the same content,
   * and a later run knows the public app may hold it. False: the claim is lost.
   */
  async saveDerived(
    claim: ItemClaim,
    derived: {
      derived: DerivedItem;
      derivedInputHash: string;
      assetMap: AssetMap;
      payloadHash: string;
    },
  ): Promise<boolean> {
    const result = await this.held(claim)
      .set({
        derived: json(derived.derived),
        derivedInputHash: derived.derivedInputHash,
        assetMap: json(derived.assetMap),
        payloadHash: derived.payloadHash,
      })
      .executeTakeFirstOrThrow();
    return result.numUpdatedRows > 0n;
  }

  /**
   * The public app accepted the entry at the claimed generation. A change made meanwhile raised
   * `generation`, so the row stays work. `updateAvailable`: whether a newer version of the post
   * still waits for a decision (null: as the row says). False: the claim is lost.
   */
  async completePublish(
    claim: ItemClaim,
    snapshot: ItemContent,
    publishedHash: string,
    updateAvailable: boolean | null,
  ): Promise<boolean> {
    const result = await this.held(claim)
      .set({
        observedGeneration: claim.generation,
        remoteRevision: claim.generation,
        status: 'published',
        lastPublishedSnapshot: json(snapshot),
        lastPublishedAt: sql<Date>`now()`,
        publishedHash,
        skipReason: null,
        ...(updateAvailable === null ? {} : { updateAvailable }),
        ...released,
      })
      .executeTakeFirstOrThrow();
    return result.numUpdatedRows > 0n;
  }

  /**
   * Ends a run that sent nothing new: the row caught up with the claimed generation as `status`.
   * `withdrawn`: the public app no longer holds a copy. `updateAvailable`: a newer version waits
   * for a decision. False: the claim is lost.
   */
  async settle(
    claim: ItemClaim,
    outcome: {
      status: ItemStatus;
      skipReason: string | null;
      withdrawn?: boolean;
      updateAvailable?: boolean;
      /** Stored with the outcome, so the same content is not sent to the model again. */
      derived?: { derived: DerivedItem; derivedInputHash: string };
    },
  ): Promise<boolean> {
    const result = await this.held(claim)
      .set({
        observedGeneration: claim.generation,
        status: outcome.status,
        skipReason: outcome.skipReason,
        ...(outcome.withdrawn
          ? { remoteRevision: null, payloadHash: null, publishedHash: null }
          : {}),
        ...(outcome.updateAvailable === undefined
          ? {}
          : { updateAvailable: outcome.updateAvailable }),
        ...(outcome.derived
          ? {
              derived: json(outcome.derived.derived),
              derivedInputHash: outcome.derived.derivedInputHash,
            }
          : {}),
        ...released,
      })
      .executeTakeFirstOrThrow();
    return result.numUpdatedRows > 0n;
  }

  /** Drops the row of a withdrawn entry whose post is gone: nothing is left to track. */
  async forget(claim: ItemClaim): Promise<boolean> {
    const result = await this.db
      .deleteFrom('showcaseItems')
      .where('showcaseId', '=', claim.showcaseId)
      .where('itemKey', '=', claim.itemKey)
      .where('claimToken', '=', claim.claimToken)
      .where('claimedAt', 'is not', null)
      .where('postId', 'is', null)
      .executeTakeFirstOrThrow();
    return result.numDeletedRows > 0n;
  }

  /** Gives an item back untouched, without using up a retry: the publisher itself has to wait. */
  async release(claim: ItemClaim): Promise<void> {
    await this.held(claim)
      .set({ claimedAt: null, attempts: sql<number>`greatest(attempts - 1, 0)` })
      .execute();
  }

  /** Puts an item back in the queue, held back for `delayMs`, keeping the error. */
  async retryLater(claim: ItemClaim, error: string, delayMs: number): Promise<void> {
    await this.held(claim)
      .set({
        claimedAt: null,
        error,
        retryAt: sql<Date>`now() + ${interval(delayMs)}`,
      })
      .execute();
  }

  /** Gives up on an item until someone retries it; what the public app holds stays. */
  async fail(claim: ItemClaim, error: string): Promise<void> {
    await this.held(claim)
      .set({
        status: 'failed',
        error,
        claimedAt: null,
        retryAt: null,
      })
      .execute();
  }

  /**
   * The public app holds this revision or a later one with other content: continue above it, as a
   * new write. The claim ends without using up a retry.
   */
  async bumpGeneration(claim: ItemClaim, above: number): Promise<void> {
    await this.held(claim)
      .set({
        generation: sql<number>`greatest(generation, ${above}::int) + 1`,
        claimedAt: null,
        attempts: sql<number>`greatest(attempts - 1, 0)`,
      })
      .execute();
  }

  /** What the publisher needs of a post besides the post itself; one query. */
  async postContext(
    showcaseId: number,
    postId: number,
    withTranscript: boolean,
  ): Promise<PostContext | null> {
    const { rows } = await sql<{
      id: number;
      provider: string;
      externalId: string;
      handle: string;
      url: string;
      title: string;
      topicTitle: string | null;
      categoryIds: number[];
      member: boolean;
      transcript: unknown[] | null;
    }>`
      select c.id, c.provider, c.external_id, c.handle, c.url, c.title,
        (select t.title from channel_topics t
          where t.channel_id = p.channel_id and t.topic_id = p.topic_id) as topic_title,
        array(select cat.id from categories cat where cat.name = any(p.categories)
          order by cat.id) as category_ids,
        ${member(sql`${showcaseId}`)} as member,
        case when ${withTranscript} then (
          select json_agg(json_build_object('startMs', seg.start_ms, 'endMs', seg.end_ms,
            'text', seg.text, 'speaker', seg.speaker, 'videoNumber', seg.video_number)
            order by seg.position)
          from post_transcript_segments seg where seg.post_id = p.id) end as transcript
      from posts p join channels c on c.id = p.channel_id
      where p.id = ${postId}`.execute(this.db);
    const row = rows[0];
    if (!row) return null;
    const { topicTitle, categoryIds, member: isMember, transcript, ...channel } = row;
    return {
      channel,
      topicTitle,
      categoryIds,
      member: isMember,
      transcript:
        transcript &&
        storedSegments.parse(
          (transcript as Record<string, unknown>[]).map(({ speaker, videoNumber, ...segment }) => ({
            ...segment,
            ...(speaker === null ? {} : { speaker }),
            ...(videoNumber === null ? {} : { videoNumber }),
          })),
        ),
    };
  }

  /**
   * Publishes a post on a showcase by hand, whatever the rules say: its row is made or changed to
   * `publish` and becomes work ahead of automatic items. One statement. `unanalyzed`: the post has
   * no analysis to publish, and nothing changed; `missing`: the post or the showcase does not exist.
   */
  async publish(
    showcaseId: number,
    postId: number,
  ): Promise<{ itemKey: string } | { refused: 'unanalyzed' | 'missing' }> {
    const { rows } = await sql<{ itemKey: string | null }>`
      with post as (
        select p.id, p.external_id, c.provider, c.external_id as channel_external_id,
          (p.summary is not null) as analyzed
        from posts p join channels c on c.id = p.channel_id
        where p.id = ${postId}),
      existing as (
        update showcase_items set intent = 'publish', manual_exception = false,
          update_available = false, skip_reason = null, generation = generation + 1,
          ${requeued(PRIORITY.manual)}
        where showcase_id = ${showcaseId}
          and post_id = (select id from post where analyzed)
        returning item_key),
      added as (
        insert into showcase_items (showcase_id, item_key, post_id, intent, priority)
        select ${showcaseId},
          showcase_item_key(post.provider, post.channel_external_id, post.external_id), post.id,
          'publish', ${PRIORITY.manual}
        from post
        where post.analyzed and not exists (select 1 from existing)
          and exists (select 1 from showcases where id = ${showcaseId})
        on conflict (showcase_id, item_key) do update set
          post_id = excluded.post_id, intent = 'publish', manual_exception = false,
          generation = showcase_items.generation + 1, ${requeued(PRIORITY.manual)}
        where showcase_items.post_id is null
        returning item_key)
      select item_key from existing union all select item_key from added
      union all select null from post where not analyzed`.execute(this.db);
    const row = rows[0];
    if (!row) return { refused: 'missing' };
    return row.itemKey === null ? { refused: 'unanalyzed' } : { itemKey: row.itemKey };
  }

  /** Applies a change made by hand to one row; false when the row does not exist. */
  async change(showcaseId: number, itemKey: string, change: ItemChange): Promise<boolean> {
    let set: RawBuilder<unknown>;
    switch (change.kind) {
      case 'unpublish':
        set = sql`intent = 'withhold', manual_exception = false, update_available = false,
          ${bump(PRIORITY.withdraw)}`;
        break;
      case 'publishAnyway':
        set = sql`manual_exception = true, update_available = false, skip_reason = null,
          intent = (case when intent = 'withhold' then 'auto' else intent end)::showcase_intent,
          ${bump(PRIORITY.manual)}`;
        break;
      case 'dismiss':
        // A live entry keeps its published version; one that never was public is withheld.
        set = sql`update_available = false,
          skip_reason = case when remote_revision is null then skip_reason end,
          intent = (case when remote_revision is null then 'withhold' else intent end)::showcase_intent,
          manual_exception = manual_exception and remote_revision is not null,
          generation = generation + (remote_revision is null)::int,
          priority = case when remote_revision is null then ${PRIORITY.withdraw} else priority end,
          queued_at = case when remote_revision is null then now() else queued_at end`;
        break;
      case 'freeze':
        // Thawing an entry with an update waiting publishes that update.
        set = change.frozen
          ? sql`frozen = true`
          : sql`frozen = false, update_available = false,
              generation = generation + update_available::int,
              priority = case when update_available then ${PRIORITY.manual} else priority end,
              queued_at = case when update_available then now() else queued_at end`;
        break;
      case 'acceptUpdate':
        // Forgetting what the entry was derived from makes the next run derive it anew, a frozen
        // one too. The entry itself stays: it is what remains public if that run comes to nothing.
        set = sql`update_available = false, skip_reason = null, derived_input_hash = null,
          ${bump(PRIORITY.manual)}`;
        break;
      case 'overrides':
        set = sql`overrides = ${json(change.overrides)}, ${bump(PRIORITY.manual)}`;
        break;
    }
    const { rows } = await sql`
      update showcase_items set ${set}
      where showcase_id = ${showcaseId} and item_key = ${itemKey}
      returning 1`.execute(this.db);
    return rows.length > 0;
  }

  /**
   * Adds posts to a showcase's ledger in one statement; posts already there are left alone, and a
   * row left by a deleted channel is taken over. Returns how many rows became work.
   */
  async addItems(
    showcaseId: number,
    postIds: number[],
    intent: Exclude<ItemIntent, 'withhold'>,
    priority: number,
  ): Promise<number> {
    if (postIds.length === 0) return 0;
    const { rows } = await sql`
      insert into showcase_items (showcase_id, item_key, post_id, intent, priority)
      select ${showcaseId}, showcase_item_key(c.provider, c.external_id, p.external_id), p.id,
        ${intent}::showcase_intent, ${priority}
      from posts p join channels c on c.id = p.channel_id
      where p.id = any(${postIds}::int[]) and not exists (
        select 1 from showcase_items known
        where known.showcase_id = ${showcaseId} and known.post_id = p.id)
      on conflict (showcase_id, item_key) do update set
        post_id = excluded.post_id, intent = excluded.intent, manual_exception = false,
        generation = showcase_items.generation + 1, ${requeued(priority)}
      where showcase_items.post_id is null
      returning 1`.execute(this.db);
    return rows.length;
  }

  /**
   * Rule facts of the analyzed posts of a showcase's sources that have no row yet, newest first:
   * what a backfill would consider. `phrases`: lowercase phrases to look for.
   */
  async candidates(
    showcaseId: number,
    filter: BackfillFilter,
    phrases: string[],
  ): Promise<RuleFacts[]> {
    const { rows } = await sql<RuleFacts>`
      select ${facts(sql`${showcaseId}`, phrases)}
      from posts p
      where p.status = 'done' and p.summary is not null and ${member(sql`${showcaseId}`)}
        and (${filter.since ?? null}::timestamptz is null or p.published_at >= ${filter.since ?? null})
        and (${filter.until ?? null}::timestamptz is null or p.published_at <= ${filter.until ?? null})
        and (${filter.topicId ?? null}::int is null or p.topic_id = ${filter.topicId ?? null})
        and not exists (
          select 1 from showcase_items known
          where known.showcase_id = ${showcaseId} and known.post_id = p.id)
      order by p.published_at desc, p.id desc
      limit ${filter.limit}`.execute(this.db);
    return rows.map(toFacts);
  }

  /** Rule facts of a showcase's automatic entries, with what the public app holds of each. */
  async itemFacts(showcaseId: number, phrases: string[]): Promise<ItemFacts[]> {
    const { rows } = await sql<ItemFacts>`
      select ${facts(sql`${showcaseId}`, phrases)}, i.item_key,
        (i.remote_revision is not null) as live, i.status
      from showcase_items i join posts p on p.id = i.post_id
      where i.showcase_id = ${showcaseId} and i.intent = 'auto'`.execute(this.db);
    return rows.map(toFacts);
  }

  /** Makes failed items work again, of one showcase or all; returns how many. */
  async retryFailed(showcaseId: number | null): Promise<number> {
    const { rows } = await sql`
      update showcase_items set ${requeued(PRIORITY.manual)}
      where status = 'failed'
        and (${showcaseId}::int is null or showcase_id = ${showcaseId})
      returning 1`.execute(this.db);
    return rows.length;
  }

  /**
   * Sends everything again: the showcase, its configs and every entry that should be public, as
   * if the public app held nothing. One statement; returns how many entries became work.
   */
  async republishAll(showcaseId: number): Promise<number> {
    const { rows } = await sql<{ items: number }>`
      with tenant as (
        update showcases set config_generation = config_generation + 1, pushed_revision = null,
          pushed_slug = null, pushed_status = null, pushed_live_site = null,
          pushed_preview_site = null, sync_error = null, updated_at = now()
        where id = ${showcaseId}),
      items as (
        update showcase_items set generation = generation + 1, published_hash = null,
          ${requeued(PRIORITY.backfill)}
        where showcase_id = ${showcaseId} and post_id is not null and intent <> 'withhold'
          and (remote_revision is not null or status in ('published', 'pending', 'failed'))
        returning 1)
      select count(*)::int as items from items`.execute(this.db);
    return rows[0]?.items ?? 0;
  }

  /** Every row of a showcase's ledger, as Verify compares it with the public app. */
  async ledger(showcaseId: number): Promise<LedgerEntry[]> {
    return this.db
      .selectFrom('showcaseItems')
      .select(['itemKey', 'postId', 'intent', 'status', 'remoteRevision', 'publishedHash'])
      .select(sql<boolean>`dirty`.as('dirty'))
      .where('showcaseId', '=', showcaseId)
      .orderBy('itemKey')
      .execute();
  }

  /**
   * Takes charge of entries the public app holds and the ledger does not know: each gets a row
   * whose post is gone, which the publisher withdraws. Returns how many rows were added.
   */
  async adoptRemote(showcaseId: number, keys: string[]): Promise<number> {
    if (keys.length === 0) return 0;
    const { rows } = await sql`
      insert into showcase_items
        (showcase_id, item_key, intent, remote_revision, priority)
      select ${showcaseId}, key, 'withhold', 1, ${PRIORITY.withdraw}
      from unnest(${keys}::text[]) as key
      on conflict do nothing
      returning 1`.execute(this.db);
    return rows.length;
  }

  /** A page of a showcase's items, the ones that last became work first. */
  async items(showcaseId: number, filter: ItemFilter = {}): Promise<ShowcaseItem[]> {
    const { status } = filter;
    const where =
      status === undefined
        ? sql`true`
        : status === 'live'
          ? sql`i.remote_revision is not null`
          : status === 'review'
            ? sql`(i.status = 'review' or i.update_available)`
            : status === 'pending'
              ? sql`(i.dirty and i.status <> 'failed')`
              : sql`i.status = ${status}::showcase_item_status`;
    const { rows } = await sql<ItemRow>`
      select ${ITEM}
      from showcase_items i
      left join posts p on p.id = i.post_id
      left join post_articles a on a.post_id = p.id
      where i.showcase_id = ${showcaseId} and ${where}
      order by i.queued_at desc, i.item_key
      limit ${filter.limit ?? 100} offset ${filter.offset ?? 0}`.execute(this.db);
    return rows.map(toItem);
  }

  /** One row by its key. */
  async item(showcaseId: number, itemKey: string): Promise<ShowcaseItem | null> {
    const { rows } = await sql<ItemRow>`
      select ${ITEM}
      from showcase_items i
      left join posts p on p.id = i.post_id
      left join post_articles a on a.post_id = p.id
      where i.showcase_id = ${showcaseId} and i.item_key = ${itemKey}`.execute(this.db);
    return rows[0] ? toItem(rows[0]) : null;
  }

  /** What a row was derived to and what was published of it, for the overrides editor. */
  async itemContent(
    showcaseId: number,
    itemKey: string,
  ): Promise<{ derived: DerivedItem | null; published: ItemContent | null } | null> {
    const row = await this.db
      .selectFrom('showcaseItems')
      .select(['derived', 'lastPublishedSnapshot as published'])
      .where('showcaseId', '=', showcaseId)
      .where('itemKey', '=', itemKey)
      .executeTakeFirst();
    return (row as { derived: DerivedItem | null; published: ItemContent | null }) ?? null;
  }

  /**
   * The publishing jobs list: items with work (running, queued, held back for a retry) and the
   * ones that need someone (failed, held for review), of every showcase that is not archived.
   */
  async jobs(limit = 200): Promise<PublishingJob[]> {
    const { rows } = await sql<ItemRow & Pick<PublishingJob, 'showcaseSlug' | 'state'>>`
      select ${ITEM}, s.slug as showcase_slug,
        (case when i.status = 'failed' then 'failed'
          when i.dirty and i.claimed_at is not null then 'running'
          when i.dirty and i.retry_at is not null then 'retrying'
          when i.dirty then 'queued'
          else 'review' end) as state
      from showcase_items i
      join showcases s on s.id = i.showcase_id
      left join posts p on p.id = i.post_id
      left join post_articles a on a.post_id = p.id
      where s.status <> 'archived'
        and (i.dirty or i.status in ('failed', 'review') or i.update_available)
      order by array_position(array['running', 'queued', 'retrying', 'failed', 'review'],
          (case when i.status = 'failed' then 'failed'
            when i.dirty and i.claimed_at is not null then 'running'
            when i.dirty and i.retry_at is not null then 'retrying'
            when i.dirty then 'queued'
            else 'review' end)),
        i.priority, i.queued_at, i.item_key
      limit ${limit}`.execute(this.db);
    return rows.map(toItem);
  }

  /**
   * For a page of posts, in one query: every showcase a post can be published on (its channel or
   * topic is a source, or it has a row there), with the state of its row. Posts of channels no
   * showcase takes get no entry.
   */
  async badges(postIds: number[]): Promise<PublishBadge[]> {
    if (postIds.length === 0) return [];
    const { rows } = await sql<PublishBadge>`
      select p.id as post_id, s.id as showcase_id, s.slug, s.status as showcase_status,
        i.item_key, i.intent, i.status, (i.remote_revision is not null) as live,
        coalesce(i.dirty and i.status <> 'failed', false) as dirty,
        coalesce(i.update_available, false) as update_available
      from posts p
      join showcases s on s.status <> 'archived'
      left join showcase_items i on i.showcase_id = s.id and i.post_id = p.id
      where p.id = any(${postIds}::int[])
        and (i.post_id is not null or ${member(sql`s.id`)})
      order by p.id, s.slug`.execute(this.db);
    return rows;
  }

  /** What deleting a channel would take down: live entries, and the showcases they are on. */
  async liveItemsOfChannel(channelId: number): Promise<{ items: number; showcases: number }> {
    const { rows } = await sql<{ items: number; showcases: number }>`
      select count(*)::int as items, count(distinct i.showcase_id)::int as showcases
      from showcase_items i join posts p on p.id = i.post_id
      where p.channel_id = ${channelId} and i.remote_revision is not null`.execute(this.db);
    return rows[0]!;
  }

  /** Queues a draft of a showcase's configuration; returns its id. */
  async createDraft(input: {
    showcaseId: number;
    brief: string;
    baseRevision: number | null;
    provider: string;
    model: string;
  }): Promise<number> {
    const { id } = await this.db
      .insertInto('showcaseDrafts')
      .values(input)
      .returning('id')
      .executeTakeFirstOrThrow();
    return id;
  }

  /** A showcase's drafts, newest first. */
  async drafts(showcaseId: number, limit = 5): Promise<ShowcaseDraft[]> {
    return this.db
      .selectFrom('showcaseDrafts')
      .select([
        'id',
        'showcaseId',
        'brief',
        'baseRevision',
        'provider',
        'model',
        'status',
        'error',
        'resultRevision',
        'createdAt',
        'finishedAt',
      ])
      .where('showcaseId', '=', showcaseId)
      .orderBy('id', 'desc')
      .limit(limit)
      .execute();
  }

  /** Claims the next draft to write; a run whose lease expired was cut short and starts over. */
  async claimDraft(leaseMs: number): Promise<DraftClaim | null> {
    const next = this.db
      .selectFrom('showcaseDrafts')
      .select('id')
      .where((eb) =>
        eb.or([
          eb.and([
            eb('status', '=', 'queued'),
            eb.or([eb('retryAt', 'is', null), eb('retryAt', '<=', sql<Date>`now()`)]),
          ]),
          eb.and([
            eb('status', '=', 'running'),
            eb('claimedAt', '<', sql<Date>`now() - ${interval(leaseMs)}`),
          ]),
        ]),
      )
      .orderBy('id')
      .limit(1)
      .forUpdate()
      .skipLocked();
    const row = await this.db
      .updateTable('showcaseDrafts')
      .set((eb) => ({
        status: 'running',
        claimedAt: sql<Date>`now()`,
        retryAt: null,
        attempts: eb('attempts', '+', 1),
        claimToken: eb('claimToken', '+', 1),
      }))
      .where('id', '=', next)
      .returning([
        'id',
        'showcaseId',
        'brief',
        'baseRevision',
        'provider',
        'model',
        'claimToken',
        'attempts',
      ])
      .executeTakeFirst();
    return row ?? null;
  }

  /** Renews a draft's lease between model calls; false: the claim is lost. */
  async renewDraft(claim: DraftClaim): Promise<boolean> {
    const result = await this.writing(claim)
      .set({ claimedAt: sql<Date>`now()` })
      .executeTakeFirstOrThrow();
    return result.numUpdatedRows > 0n;
  }

  /**
   * Saves what a draft wrote as the showcase's new draft revision and ends the draft; numbered
   * like `addRevision`. The entries of a showcase that is still a draft follow its draft config,
   * so they are derived again (not the frozen and withheld ones) and a preview shows them as the
   * new config makes them. Returns the revision; null when the claim was lost, and nothing is
   * saved then.
   */
  async completeDraft(
    claim: DraftClaim,
    revision: Omit<NewRevision, 'publish' | 'bumpItems'>,
  ): Promise<number | null> {
    const { rows } = await sql<{ revision: number }>`
      with draft as (
        select d.id, d.showcase_id from showcase_drafts d
        where d.id = ${claim.id} and d.status = 'running' and d.claim_token = ${claim.claimToken}
        for update),
      moved as (
        update showcases s set preview_revision = coalesce(s.preview_revision, 0) + 1,
          config_generation = s.config_generation + 1, sync_error = null, updated_at = now()
        from draft where s.id = draft.showcase_id
        returning s.id as showcase_id, s.preview_revision as revision, s.live_revision),
      added as (
        insert into showcase_configs (showcase_id, revision, schema_version, config, origin, note)
        select showcase_id, revision, ${revision.schemaVersion}, ${json(revision.config)},
          ${revision.origin}, ${revision.note}
        from moved returning revision),
      done as (
        update showcase_drafts d set status = 'done', claimed_at = null, error = null,
          result_revision = added.revision, finished_at = now()
        from added where d.id = ${claim.id}),
      bumped as (
        update showcase_items set generation = generation + 1, ${requeued(PRIORITY.backfill)}
        where showcase_id in (select showcase_id from moved where live_revision is null)
          and post_id is not null and not frozen and intent <> 'withhold')
      select revision from added`.execute(this.db);
    return rows[0]?.revision ?? null;
  }

  async failDraft(claim: DraftClaim, error: string): Promise<void> {
    await this.writing(claim)
      .set({ status: 'failed', error, claimedAt: null, finishedAt: sql<Date>`now()` })
      .execute();
  }

  /** Puts a draft back in the queue, held back for `delayMs`. */
  async retryDraftLater(claim: DraftClaim, error: string | null, delayMs: number): Promise<void> {
    await this.writing(claim)
      .set({
        status: 'queued',
        error,
        claimedAt: null,
        retryAt: sql<Date>`now() + ${interval(delayMs)}`,
      })
      .execute();
  }

  /**
   * What an agent is told to draft a configuration: the showcase's channels, their topics, the
   * categories, and the newest analyzed posts of its sources.
   */
  async draftEvidence(showcaseId: number, samples: number): Promise<DraftEvidence | null> {
    const sources = sql`(select src.channel_id from showcase_sources src
      where src.showcase_id = ${showcaseId})`;
    const [showcase, channels, topics, categories, posts] = await Promise.all([
      this.get(showcaseId),
      sql<DraftEvidence['channels'][number]>`
        select c.id, c.title, c.provider, c.handle from channels c
        where c.id in ${sources} order by c.id`.execute(this.db),
      sql<DraftEvidence['topics'][number]>`
        select t.channel_id, t.topic_id, t.title,
          (select count(*)::int from posts p
            where p.channel_id = t.channel_id and p.topic_id = t.topic_id) as posts,
          exists (select 1 from showcase_sources src where src.showcase_id = ${showcaseId}
            and src.channel_id = t.channel_id and src.topic_id = t.topic_id) as source
        from channel_topics t
        where t.visible and t.channel_id in ${sources}
        order by t.channel_id, t.topic_id`.execute(this.db),
      this.db
        .selectFrom('categories')
        .select(['id', 'name', 'description'])
        .orderBy('name')
        .execute(),
      sql<
        Omit<SamplePost, 'title'> & {
          name: string | null;
          text: string;
          articleTitle: string | null;
        }
      >`
        select ${facts(sql`${showcaseId}`, [])}, p.published_at, p.title as name,
          left(p.text, 300) as text, a.title as article_title,
          left(coalesce(p.summary, ''), 600) as excerpt
        from posts p left join post_articles a on a.post_id = p.id
        where p.status = 'done' and p.summary is not null and ${member(sql`${showcaseId}`)}
        order by p.published_at desc, p.id desc
        limit ${samples}`.execute(this.db),
    ]);
    if (!showcase) return null;
    return {
      slug: showcase.slug,
      channels: channels.rows,
      topics: topics.rows,
      categories,
      samples: posts.rows.map(({ name, text, articleTitle, ...sample }) => ({
        ...toFacts(sample),
        title: postTitle({
          id: sample.postId,
          title: name,
          text,
          article: articleTitle === null ? null : { title: articleTitle },
        }),
      })),
    };
  }

  /** Every topic of a showcase's source channels, hidden ones included; one query. */
  async sourceTopics(
    showcaseId: number,
  ): Promise<{ channelId: number; topicId: number; title: string; visible: boolean }[]> {
    const { rows } = await sql<{
      channelId: number;
      topicId: number;
      title: string;
      visible: boolean;
    }>`
      select t.channel_id, t.topic_id, t.title, t.visible
      from channel_topics t
      where t.channel_id in (select src.channel_id from showcase_sources src
        where src.showcase_id = ${showcaseId})
      order by t.channel_id, t.title, t.topic_id`.execute(this.db);
    return rows;
  }

  /** Writes of the run that holds an item: none once its claim is lost. */
  private held(claim: Pick<ItemClaim, 'showcaseId' | 'itemKey' | 'claimToken'>) {
    return this.db
      .updateTable('showcaseItems')
      .where('showcaseId', '=', claim.showcaseId)
      .where('itemKey', '=', claim.itemKey)
      .where('claimToken', '=', claim.claimToken)
      .where('claimedAt', 'is not', null);
  }

  private writing(claim: DraftClaim) {
    return this.db
      .updateTable('showcaseDrafts')
      .where('id', '=', claim.id)
      .where('status', '=', 'running')
      .where('claimToken', '=', claim.claimToken);
  }
}

/** What ends a claim that finished its work: the lease, the retry budget and the last error. */
const released = { claimedAt: null, retryAt: null, attempts: 0, error: null } as const;

/** Postgres returns `content_types` as text: they are the enum's values plus `text`. */
function toFacts<Row extends RuleFacts>(row: Row): Row {
  return { ...row, contentTypes: row.contentTypes as ContentType[] };
}

/** A unique or exclusion violation of a showcase write, as the message an operator can act on. */
function sourceError(error: unknown): unknown {
  const code = (error as { code?: string }).code;
  if (code === '23505') return new UserError('A showcase with this subdomain exists');
  if (code === '23P01') return new UserError('Choose a channel as a whole or by topics, not both');
  if (code === '23503') return new UserError('A chosen channel or topic no longer exists');
  return error;
}
