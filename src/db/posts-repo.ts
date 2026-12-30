import { type ExpressionBuilder, sql, type InferResult } from 'kysely';
import { jsonBuildObject } from 'kysely/helpers/postgres';
import {
  type Article,
  type PostFrame,
  parseFrameId,
  storedArticle,
  storedPreview,
  storedSegments,
} from '../article/article.js';
import { articleText } from '../article/article-text.js';
import type { PostTranscript } from '../article/transcript.js';
import type { ContentType } from '../domain/content-type.js';
import {
  type FetchedPost,
  type ChannelTopic,
  type CustomPrompts,
  type Post,
  type PostPreview,
  type PostStatus,
  STOPPED_ERROR,
  mediaKey,
  type SiteCount,
} from '../domain/models.js';
import { logEvent } from '../lib/log.js';
import { storeTopics } from './channel-topics.js';
import { database, type Sql } from './client.js';
import type { DB } from './generated.js';
import { markAnalyzed } from './showcase-hooks.js';

/** Claimed post handle carrying the monotonic fencing token that authorizes its writes. */
export interface PostClaim {
  id: number;
  claimToken: number;
  waitMs?: number;
}

/**
 * What became of a run's result: stored as the post's analysis (`done`), stored while the post
 * went back to the queue because its content changed during the run (`requeued`), or dropped
 * because the run no longer owned the post (`fenced`). `marked`: showcase entries that became work
 * for the publisher, which only a `done` produces.
 */
export interface Completion {
  outcome: 'done' | 'requeued' | 'fenced';
  marked: number;
}

/** What a run learned about one media item: its Media Ingest job, its analysis or its error. */
export type MediaResult = { jobId: string } | { analysis: string } | { error: string };

/** An article and the stored frames its figures show. */
export interface PostArticle {
  article: Article;
  frames: PostFrame[];
  /** The transcript it was written from; null when the result carried no speech. */
  transcript?: PostTranscript | null;
}

export interface PostFilter {
  topicId?: number;
  query?: string;
  category?: string;
  /** Host of the post's link without `www.` (see `SITE`). */
  site?: string;
  /** Any of these statuses. */
  statuses?: PostStatus[];
  /** Posts holding media of this type; `text`: posts with text. */
  contentType?: ContentType;
}

/** A post's site: the host of its link, without `www.`. */
const SITE = sql<string>`coalesce(substring(posts.url from '^[a-zA-Z][a-zA-Z0-9+.-]*://(?:www\.)?([^/:?#]+)'), '')`;

/** Filters across channels, as the read API takes them. */
export interface PostListFilter extends PostFilter {
  channelId?: number;
  /** Channels of this section. */
  sectionId?: number;
  status?: PostStatus;
  /** Published at or after this time. */
  since?: Date;
}

export interface PostPageCursor {
  publishedAt: Date;
  id: number;
}

/** Where a page of finished posts continues: after this post, by when its run ended. */
export interface FinishedCursor {
  finishedAt: Date;
  id: number;
}

/** The posts published just before and after one in its channel. */
export interface PostNeighbors {
  newer: number | null;
  older: number | null;
}

/** A post the jobs dashboard lists: its queue times besides the preview. */
export type PostActivity = PostPreview & {
  queuedAt: Date | null;
  /** When the current (or last) run was claimed. */
  startedAt: Date | null;
  finishedAt: Date | null;
};

/** Per channel: posts running and queued, and failed since the board's window. */
export interface ActivityCount {
  channelId: number;
  running: number;
  queued: number;
  failed: number;
}

/** Posts a bulk action applies to: one, a channel's or all. */
export type PostScope = { postId: number } | { channelId: number } | Record<string, never>;

export interface InsertResult {
  /** Posts stored for the first time. */
  inserted: Post[];
  /** Ids of known posts that gained text, links or media. */
  changed: number[];
}

function* batches<Row>(rows: Row[]) {
  for (let offset = 0; offset < rows.length; offset += 5000)
    yield rows.slice(offset, offset + 5000);
}

function selectPosts(db: ReturnType<typeof database>, preview: boolean) {
  return db
    .selectFrom('posts')
    .leftJoin('postArticles as article', 'article.postId', 'posts.id')
    .select([
      'id',
      'channelId',
      sql<ChannelTopic | null>`(select json_build_object('id',t.topic_id,'title',t.title) from channel_topics t where t.channel_id=posts.channel_id and t.topic_id=posts.topic_id)`.as(
        'topic',
      ),
      'externalId',
      'publishedAt',
      'posts.title',
      'text',
      'url',
      'links',
      'status',
      preview
        ? sql<string | null>`case when article.dek <> '' then null else summary end`.as('summary')
        : 'summary',
      'posts.categories',
      'error',
      'analysisRun',
      'claimToken',
      'attempts',
      'retryAt',
      'forceFresh',
      'analyzedAt',
      preview
        ? sql<CustomPrompts | null>`null`.as('customPrompts')
        : sql<CustomPrompts | null>`posts.custom_prompts`.as('customPrompts'),
    ])
    .select(({ selectFrom, ref: articleRef }) => [
      sql<string>`(select provider from channels where channels.id = posts.channel_id)`.as(
        'channelProvider',
      ),
      jsonBuildObject({
        title: articleRef('article.title'),
        dek: articleRef('article.dek'),
        audience: articleRef('article.audience'),
        ...(preview
          ? {}
          : {
              language: articleRef('article.language'),
              categories: articleRef('posts.categories'),
            }),
      }).as('header'),
      selectFrom('postArticleTakeaways as takeaway')
        .whereRef('takeaway.postId', '=', 'article.postId')
        .select(({ fn, ref }) =>
          fn
            .jsonAgg(
              jsonBuildObject({
                label: ref('takeaway.label'),
                text: ref('takeaway.text'),
                atMs: ref('takeaway.atMs'),
              }),
            )
            .orderBy('takeaway.position')
            .as('items'),
        )
        .as('takeaways'),
      selectFrom('postArticleSections as section')
        .whereRef('section.postId', '=', 'article.postId')
        .$if(preview, (query) => query.where('section.frameId', 'is not', null))
        .select(({ fn, ref }) =>
          fn
            .jsonAgg(
              jsonBuildObject({
                ...(preview
                  ? {}
                  : {
                      heading: ref('section.heading'),
                      atMs: ref('section.atMs'),
                      paragraphs: ref('section.paragraphs'),
                    }),
                frameId: ref('section.frameId'),
                figureAtMs: ref('section.figureAtMs'),
                caption: ref('section.caption'),
                alt: ref('section.alt'),
              }),
            )
            .orderBy('section.position')
            .as('items'),
        )
        .as('sections'),
      selectFrom('postFrames')
        .whereRef('postFrames.postId', '=', 'posts.id')
        .select(({ fn, ref }) =>
          fn
            .jsonAgg(
              jsonBuildObject({
                frameId: ref('frameId'),
                atMs: ref('atMs'),
                width: ref('width'),
                height: ref('height'),
              }),
            )
            .orderBy('position')
            .as('frames'),
        )
        .as('frames'),
      selectFrom('postTranscripts')
        .whereRef('postTranscripts.postId', '=', 'posts.id')
        .select(({ ref }) =>
          jsonBuildObject({
            durationMs: ref('durationMs'),
            language: ref('postTranscripts.language'),
            writer: ref('writer'),
            writerModel: ref('writerModel'),
            engine: ref('engine'),
          }).as('info'),
        )
        .as('transcript'),
      selectFrom('postMedia')
        .whereRef('postMedia.postId', '=', 'posts.id')
        .select(({ fn, ref }) =>
          fn
            .jsonAgg(
              jsonBuildObject({
                id: ref('postMedia.id'),
                postId: ref('postMedia.postId'),
                position: ref('position'),
                contentType: ref('contentType'),
                url: ref('postMedia.url'),
                thumbnailUrl: ref('thumbnailUrl'),
                jobId: ref('jobId'),
                jobPending: ref('jobPending'),
                analysis: preview
                  ? sql<
                      string | null
                    >`case when article.post_id is null or post_media.content_type <> 'video' then post_media.analysis end`
                  : ref('analysis'),
                ...(preview
                  ? { analyzed: sql<boolean>`coalesce(post_media.analysis <> '', false)` }
                  : {}),
                error: ref('postMedia.error'),
                source: jsonBuildObject({ kind: ref('sourceKind'), uri: ref('sourceUri') }),
              }),
            )
            .orderBy('position')
            .as('media'),
        )
        .as('media'),
    ])
    .orderBy('publishedAt', 'desc')
    .orderBy('id', 'desc');
}

function toPost<Document>(
  row: InferResult<ReturnType<typeof selectPosts>>[number],
  schema: { parse(value: unknown): Document },
) {
  const { header, takeaways, sections, ...post } = row;
  return {
    ...post,
    article:
      header.title === null
        ? null
        : schema.parse({
            ...header,
            takeaways: takeaways ?? [],
            sections: (sections ?? []).map(({ frameId, figureAtMs, caption, alt, ...section }) =>
              frameId === null
                ? section
                : { ...section, figure: { frameId, atMs: figureAtMs, caption, alt } },
            ),
          }),
    frames: (row.frames ?? []).map((frame) => ({ ...frame, frameId: parseFrameId(frame.frameId) })),
    media: row.media ?? [],
  };
}

/**
 * The text a known post keeps when fetched again (`mergeText` in SQL): the fuller version wins;
 * album parts fetched separately (each with its own caption) are joined.
 */
const MERGED_TEXT = sql<string>`case
    when excluded.text = '' or strpos(posts.text, excluded.text) > 0 then posts.text
    when posts.text = '' or strpos(excluded.text, posts.text) > 0 then excluded.text
    when posts.external_id like 'album:%' then posts.text || E'\\n\\n' || excluded.text
    when length(excluded.text) > length(posts.text) then excluded.text
    else posts.text end`;

/**
 * `mediaKey` in SQL: the source kind, and plain links without their (re-signed) query string.
 * `post_media_identity_key` enforces the same identity.
 */
const MEDIA_KEY = (alias: 'e' | 'm') =>
  sql`${sql.ref(`${alias}.sourceKind`)}::text || ':' || case when ${sql.ref(`${alias}.sourceKind`)} = 'http'
    then split_part(${sql.ref(`${alias}.sourceUri`)}, '?', 1) else ${sql.ref(`${alias}.sourceUri`)} end`;

const now = sql<Date>`now()`;
const queued = {
  status: 'queued',
  queuedAt: now,
  error: null,
  attempts: 0,
  retryAt: null,
  finishedAt: null,
  forceFresh: false,
} as const;

export class PostsRepo {
  private readonly db;

  constructor(client: Sql) {
    this.db = database(client);
  }

  async topics(channelId: number) {
    const { rows } = await sql<ChannelTopic & { count: number }>`
      select t.topic_id as id,t.title,count(p.id)::int as count
      from channel_topics t left join posts p using(channel_id,topic_id)
      where t.channel_id=${channelId} and t.visible
      group by t.channel_id,t.topic_id
      order by max(p.published_at) desc nulls last,t.topic_id
    `.execute(this.db);
    return rows;
  }

  /**
   * Stores posts. A post that already exists (an album split across pages, a self-thread that
   * grew) gains new text with its links, and any media it is missing; only such real changes
   * are written. They are reported and flagged (`content_changed`) in the same transaction, so
   * the post is analyzed again even if the process stops right after.
   */
  async insertMany(
    channelId: number,
    posts: FetchedPost[],
    topics?: ChannelTopic[],
  ): Promise<InsertResult> {
    // Sources list newest first; inserting oldest first makes ids follow publication order, which
    // breaks ties between posts sharing a timestamp (Telegram dates have 1 s precision). The
    // (stable) sort also makes concurrent syncs of one channel lock its posts in the same order.
    const batch = mergeDuplicates(posts.filter(hasValidDate))
      .toReversed()
      .toSorted((a, b) => a.publishedAt.getTime() - b.publishedAt.getTime());
    if (batch.length === 0) {
      if (topics) await storeTopics(this.db, channelId, topics, []);
      return { inserted: [], changed: [] };
    }
    // A fixed number of statements per batch regardless of size: round trips dominate on Neon.
    const { inserted, changed } = await this.db.transaction().execute(async (tx) => {
      const rows = batch.map((post) => ({
        external_id: post.externalId,
        published_at: post.publishedAt.toISOString(),
        text: post.text,
        url: post.url,
        links: post.links,
      }));
      const { rows: written } = await sql<{ id: number; inserted: boolean }>`
        insert into posts (channel_id, external_id, published_at, text, url, links)
        select ${channelId}, p.external_id, p.published_at, p.text, p.url, p.links
        from jsonb_to_recordset(${JSON.stringify(rows)}::text::jsonb) as p(
          external_id text, published_at timestamptz, text text, url text, links text[])
        on conflict (channel_id, external_id) do update set
          text = ${MERGED_TEXT},
          links = posts.links || array(
            select link from unnest(excluded.links) as link where link <> all(posts.links)),
          content_changed = true
        -- Only new text is a change: links alone are not (signed CDN links in Discord messages
        -- change on every re-sign); new links arrive with the text that holds them. A known post
        -- is locked even when unchanged, so one sync at a time appends to its media below.
        where ${MERGED_TEXT} <> posts.text
        returning id, (xmax = 0) as inserted`.execute(tx);
      await storeTopics(tx, channelId, topics, batch);
      const ids = await tx
        .selectFrom('posts')
        .select(['id', 'externalId'])
        .where('channelId', '=', channelId)
        .where(
          'externalId',
          'in',
          batch.map((post) => post.externalId),
        )
        .execute();
      const postIds = new Map(ids.map((row) => [row.externalId, row.id]));
      const media = batch.flatMap((post) =>
        post.media.map((item, ord) => ({
          post_id: postIds.get(post.externalId),
          ord,
          content_type: item.contentType,
          url: item.url,
          thumbnail_url: item.thumbnailUrl ?? null,
          source_kind: item.source.kind,
          source_uri: item.source.uri,
        })),
      );
      const grown =
        media.length === 0
          ? []
          : // New media is appended after a post's existing media; known sources are skipped.
            (
              await sql<{ postId: number }>`
              insert into post_media (
                post_id, position, content_type, url, thumbnail_url, source_kind, source_uri)
              select m.post_id,
                coalesce((select max(e.position) + 1 from post_media e where e.post_id = m.post_id), 0)
                  + row_number() over (partition by m.post_id order by m.ord) - 1,
                m.content_type, m.url, m.thumbnail_url, m.source_kind, m.source_uri
              from jsonb_to_recordset(${JSON.stringify(media)}::text::jsonb) as m(
                post_id int, ord int, content_type media_content_type, url text, thumbnail_url text,
                source_kind media_source_kind, source_uri text)
              where not exists (
                select 1 from post_media e
                where e.post_id = m.post_id
                  and ${MEDIA_KEY('e')} = ${MEDIA_KEY('m')})
              returning post_id`.execute(tx)
            ).rows;
      const insertedIds = written.filter((row) => row.inserted).map((row) => row.id);
      const fresh = new Set(insertedIds);
      const changedIds = [
        ...new Set(
          [...written.filter((row) => !row.inserted), ...grown.map((row) => ({ id: row.postId }))]
            .map((row) => row.id)
            .filter((id) => !fresh.has(id)),
        ),
      ];
      if (changedIds.length > 0)
        await tx
          .updateTable('posts')
          .set({ contentChanged: true })
          .where('id', 'in', changedIds)
          .execute();
      return { inserted: insertedIds, changed: changedIds };
    });
    return { inserted: await this.getMany(inserted), changed };
  }

  /** Whether a post with any of these external ids is stored for the channel. */
  async hasAny(channelId: number, externalIds: string[]): Promise<boolean> {
    if (externalIds.length === 0) return false;
    const row = await this.db
      .selectFrom('posts')
      .select('id')
      .where('channelId', '=', channelId)
      .where('externalId', 'in', externalIds)
      .limit(1)
      .executeTakeFirst();
    return row !== undefined;
  }

  /** The id of the channel's post with this external id; null when it has none. */
  async idOf(channelId: number, externalId: string): Promise<number | null> {
    const row = await this.db
      .selectFrom('posts')
      .select('id')
      .where('channelId', '=', channelId)
      .where('externalId', '=', externalId)
      .executeTakeFirst();
    return row?.id ?? null;
  }

  /** Sites of a channel's posts, most posts first. */
  async sites(channelId: number): Promise<SiteCount[]> {
    return this.db
      .selectFrom('posts')
      .select([SITE.as('site'), sql<number>`count(*)::int`.as('posts')])
      .where('channelId', '=', channelId)
      .groupBy(SITE)
      .orderBy(sql`count(*)`, 'desc')
      .orderBy(SITE)
      .execute();
  }

  async setTitle(id: number, title: string | null): Promise<void> {
    await this.db.updateTable('posts').set({ title }).where('id', '=', id).execute();
  }

  /** Moves a post to another channel; false when that channel already holds the same post. */
  async moveTo(id: number, channelId: number): Promise<boolean> {
    try {
      await this.db.updateTable('posts').set({ channelId }).where('id', '=', id).execute();
      return true;
    } catch (error) {
      if ((error as { code?: string }).code === '23505') return false;
      throw error;
    }
  }

  async get(id: number): Promise<Post | null> {
    const [post] = await this.getMany([id]);
    return post ?? null;
  }

  async preview(id: number): Promise<PostPreview | null> {
    const row = await selectPosts(this.db, true).where('id', '=', id).executeTakeFirst();
    return row ? toPost(row, storedPreview) : null;
  }

  /** Newest-first page of a channel's stored posts, optionally filtered. */
  page(
    channelId: number,
    limit: number,
    before: PostPageCursor | null,
    filter: Omit<PostListFilter, 'channelId'> = {},
  ): Promise<PostPreview[]> {
    return this.list(limit, before, { ...filter, channelId });
  }

  /** Newest-first page of stored posts of every channel, or one, optionally filtered. */
  async list(
    limit: number,
    before: PostPageCursor | null,
    filter: PostListFilter = {},
  ): Promise<PostPreview[]> {
    let query = selectPosts(this.db, true);
    if (filter.channelId !== undefined) query = query.where('channelId', '=', filter.channelId);
    if (before)
      query = query.where(sql<boolean>`(published_at,id) < (${before.publishedAt},${before.id})`);
    if (filter.topicId !== undefined) query = query.where('posts.topicId', '=', filter.topicId);
    if (filter.query)
      query = query.where(
        sql<boolean>`(search || coalesce(article_search, ''::tsvector)) @@ websearch_to_tsquery('simple', ${filter.query})`,
      );
    if (filter.category)
      query = query.where(sql<boolean>`posts.categories @> array[${filter.category}]::text[]`);
    if (filter.site !== undefined) query = query.where(sql<boolean>`${SITE} = ${filter.site}`);
    if (filter.status) query = query.where('status', '=', filter.status);
    if (filter.statuses?.length) query = query.where('status', 'in', filter.statuses);
    if (filter.since) query = query.where('publishedAt', '>=', filter.since);
    if (filter.sectionId !== undefined)
      query = query.where('channelId', 'in', (eb) =>
        eb.selectFrom('channels').select('id').where('sectionId', '=', filter.sectionId!),
      );
    const type = filter.contentType;
    if (type === 'text') query = query.where('text', '<>', '');
    else if (type)
      query = query.where(({ exists, selectFrom }) =>
        exists(
          selectFrom('postMedia as typed')
            .select('typed.id')
            .whereRef('typed.postId', '=', 'posts.id')
            .where('typed.contentType', '=', type),
        ),
      );
    return (await query.limit(limit).execute()).map((row) => toPost(row, storedPreview));
  }

  /** The channel's posts published right after and right before this one, in one query. */
  async neighbors(post: Pick<Post, 'id' | 'channelId' | 'publishedAt'>): Promise<PostNeighbors> {
    const at = sql`(${post.publishedAt}::timestamptz, ${post.id}::integer)`;
    const { rows } = await sql<PostNeighbors>`select
        (select id from posts where channel_id = ${post.channelId} and (published_at, id) > ${at}
          order by published_at, id limit 1) as newer,
        (select id from posts where channel_id = ${post.channelId} and (published_at, id) < ${at}
          order by published_at desc, id desc limit 1) as older`.execute(this.db);
    return rows[0] ?? { newer: null, older: null };
  }

  /**
   * Marks a post for analysis by hand, also one held back for an automatic retry (now). Analyzing
   * a finished or failed post again starts a new run: new Media Ingest jobs, so a job that can't
   * be retried as it is (changed source) is not replayed. Media Ingest still reuses its retained
   * results for media that completed, except when a finished analysis is redone (`force_fresh`).
   * Hurrying a held-back retry continues its run, `force_fresh` and idempotency keys included.
   *
   * `prompts` replace the configured ones for this analysis and its retries; without them a new
   * run uses the configured ones, and a hurried retry keeps what it had. Returns false when the
   * post is already queued or running (nothing changes) or gone.
   */
  async enqueue(id: number, prompts: CustomPrompts | null = null): Promise<boolean> {
    const custom = sql<string | null>`${prompts && JSON.stringify(prompts)}::text::jsonb`;
    const result = await this.db
      .updateTable('posts')
      .set({
        ...queued,
        forceFresh: sql<boolean>`status = 'done' or (status = 'queued' and force_fresh)`,
        analysisRun: sql<number>`analysis_run + (status in ('done','failed'))::int`,
        customPrompts: sql<
          string | null
        >`case when status = 'queued' then coalesce(${custom}, custom_prompts) else ${custom} end`,
      })
      .where('id', '=', id)
      .where((eb) =>
        eb.or([
          eb('status', 'not in', ['queued', 'running']),
          eb.and([eb('status', '=', 'queued'), eb('retryAt', '>', now)]),
        ]),
      )
      .executeTakeFirstOrThrow();
    return result.numUpdatedRows > 0n;
  }

  /**
   * Queues failed posts (stopped ones included) that finished since `since` again, as a manual
   * Analyze does, for one post, a channel or all; returns how many.
   */
  async retryFailed(scope: PostScope, since: Date): Promise<number> {
    const result = await this.db
      .updateTable('posts')
      .set({ ...queued, analysisRun: sql<number>`analysis_run + 1` })
      .where('status', '=', 'failed')
      .where('finishedAt', '>=', since)
      .where(inScope(scope))
      .executeTakeFirstOrThrow();
    return Number(result.numUpdatedRows);
  }

  /**
   * Stops the analysis of queued (also held-back) and running posts in `scope`: they fail with
   * `STOPPED_ERROR`. A running worker's later writes are fenced off by the status. Returns the
   * stopped posts' ids and their media's Media Ingest jobs still under way (`job_pending`).
   */
  async stop(scope: PostScope): Promise<{ ids: number[]; jobIds: string[] }> {
    // One statement: the jobs read are those of the runs this update stopped, never of a run
    // started right after.
    const rows = await this.db
      .with('stopped', (db) =>
        db
          .updateTable('posts')
          .set({
            status: 'failed',
            error: STOPPED_ERROR,
            claimedAt: null,
            retryAt: null,
            finishedAt: now,
          })
          .where('status', 'in', ['queued', 'running'])
          .where(inScope(scope))
          .returning('id'),
      )
      .selectFrom('stopped')
      .leftJoin('postMedia', (join) =>
        join.onRef('postMedia.postId', '=', 'stopped.id').on('postMedia.jobPending', '=', true),
      )
      .select(['stopped.id', 'postMedia.jobId'])
      .execute();
    return {
      ids: [...new Set(rows.map((row) => row.id))],
      jobIds: rows.flatMap((row) => row.jobId ?? []),
    };
  }

  /**
   * The jobs dashboard: running and queued posts, and failed ones that finished since `since`,
   * newest first within each status; at most `limit`.
   */
  async activity(since: Date, limit = 500): Promise<PostActivity[]> {
    const rows = await selectPosts(this.db, true)
      .clearOrderBy()
      .select(['queuedAt', 'startedAt', 'finishedAt'])
      .where((eb) =>
        eb.or([
          eb('status', 'in', ['queued', 'running']),
          eb.and([eb('status', '=', 'failed'), eb('finishedAt', '>=', since)]),
        ]),
      )
      .orderBy(sql`array_position(array['running','queued','failed']::post_status[], status)`)
      .orderBy(sql`coalesce(claimed_at, retry_at, queued_at)`, 'asc')
      .orderBy('finishedAt', 'desc')
      .orderBy('id')
      .limit(limit)
      .execute();
    return rows.map((row) => ({
      ...toPost(row, storedPreview),
      queuedAt: row.queuedAt,
      startedAt: row.startedAt,
      finishedAt: row.finishedAt,
    }));
  }

  /**
   * Done and failed posts newest first by when their last run ended, of every channel or one;
   * the board's Finished tab. Pages by `(finished_at, id)` along `posts_finished_desc_idx`.
   */
  async finished(
    limit: number,
    before: FinishedCursor | null,
    channelId?: number,
  ): Promise<PostActivity[]> {
    let query = selectPosts(this.db, true)
      .clearOrderBy()
      .select(['queuedAt', 'startedAt', 'finishedAt'])
      // Literal, so the planner matches `posts_finished_desc_idx` without knowing parameters.
      .where(sql<boolean>`status in ('done', 'failed')`)
      .where('finishedAt', 'is not', null);
    if (channelId !== undefined) query = query.where('channelId', '=', channelId);
    if (before)
      query = query.where(sql<boolean>`(finished_at, id) < (${before.finishedAt}, ${before.id})`);
    const rows = await query
      .orderBy('finishedAt', 'desc')
      .orderBy('id', 'desc')
      .limit(limit)
      .execute();
    return rows.map((row) => ({
      ...toPost(row, storedPreview),
      queuedAt: row.queuedAt,
      startedAt: row.startedAt,
      finishedAt: row.finishedAt,
    }));
  }

  /** Complete per-channel counts for the board, which lists at most `activity`'s limit. */
  async activityCounts(since: Date): Promise<ActivityCount[]> {
    return this.db
      .selectFrom('posts')
      .select((eb) => {
        const count = eb.fn.countAll();
        return [
          'channelId',
          eb.cast<number>(count.filterWhere('status', '=', 'running'), 'integer').as('running'),
          eb.cast<number>(count.filterWhere('status', '=', 'queued'), 'integer').as('queued'),
          eb.cast<number>(count.filterWhere('status', '=', 'failed'), 'integer').as('failed'),
        ];
      })
      .where((eb) =>
        eb.or([
          eb('status', 'in', ['queued', 'running']),
          eb.and([eb('status', '=', 'failed'), eb('finishedAt', '>=', since)]),
        ]),
      )
      .groupBy('channelId')
      .execute();
  }

  /**
   * Queues posts of channels that analyze new posts, published since that was chosen: every one still `new`
   * (also those a failed sync or a crash left behind) and every one whose content changed since
   * its analysis. Returns how many.
   */
  async queueFollowed(channelId: number | null = null): Promise<number> {
    let query = this.db
      .updateTable('posts')
      .from('channels')
      .set(queued)
      .whereRef('channels.id', '=', 'posts.channelId')
      .where('channels.autoFollow', '=', true)
      .whereRef('posts.publishedAt', '>=', 'channels.autoFollowSince')
      .where((eb) =>
        eb.or([
          eb('status', '=', 'new'),
          eb.and([eb('contentChanged', '=', true), eb('status', 'not in', ['queued', 'running'])]),
        ]),
      );
    if (channelId !== null) query = query.where('posts.channelId', '=', channelId);
    return Number((await query.executeTakeFirstOrThrow()).numUpdatedRows);
  }

  /**
   * Atomically takes the oldest queued post that is due and starts its lease with a new monotonic
   * fencing token. The run reads the post afterwards, so earlier content changes are covered by it.
   */
  async claimNext(): Promise<PostClaim | null> {
    const next = this.db
      .selectFrom('posts')
      .select('id')
      .where('status', '=', 'queued')
      .where((eb) => eb.or([eb('retryAt', 'is', null), eb('retryAt', '<=', now)]))
      .orderBy('queuedAt')
      .limit(1)
      .forUpdate()
      .skipLocked();
    // The same statement clears earlier runs' pending-job flags: this run sets its own.
    const row = await this.db
      .with('claimed', (db) =>
        db
          .updateTable('posts')
          .set((eb) => ({
            status: 'running',
            claimedAt: now,
            startedAt: now,
            retryAt: null,
            attempts: eb('attempts', '+', 1),
            claimToken: eb('claimToken', '+', 1),
            contentChanged: false,
          }))
          .where('id', '=', next)
          .returning([
            'id',
            'claimToken',
            sql<number>`greatest(0, extract(epoch from now() - queued_at) * 1000)::float8`.as(
              'waitMs',
            ),
          ]),
      )
      .with('reset', (db) =>
        db
          .updateTable('postMedia')
          .set({ jobPending: false })
          .where('jobPending', '=', true)
          .where('postId', 'in', (eb) => eb.selectFrom('claimed').select('id'))
          .returning('postMedia.id'),
      )
      .selectFrom('claimed')
      .select(['id', 'claimToken', 'waitMs'])
      .executeTakeFirst();
    return row ?? null;
  }

  /** Renews the lease of a running analysis, fenced on its claim token; false: the claim is lost. */
  async heartbeat(id: number, claimToken: number): Promise<boolean> {
    const result = await this.running(id, claimToken)
      .set({ claimedAt: now })
      .executeTakeFirstOrThrow();
    return result.numUpdatedRows > 0n;
  }

  /**
   * Returns runs whose lease expired (crashed or restarted worker; never one in `except`) to the
   * queue, or fails them once `maxAttempts` runs are used, so a post that kills the process stops
   * looping. Interruptions and transient retries share that budget.
   */
  async requeueStale(leaseMs: number, except: number[], maxAttempts: number): Promise<number> {
    let query = this.db
      .updateTable('posts')
      .set({
        status: sql<PostStatus>`(case when attempts >= ${maxAttempts} then 'failed' else 'queued' end)::post_status`,
        claimedAt: null,
        error: sql<string | null>`case when attempts >= ${maxAttempts}
          then 'Analysis did not finish after ' || attempts || ' runs (last one interrupted)'
          else error end`,
        finishedAt: sql<Date | null>`case when attempts >= ${maxAttempts} then now() end`,
      })
      .where('status', '=', 'running')
      .where((eb) =>
        eb.or([
          eb('claimedAt', 'is', null),
          eb('claimedAt', '<', sql<Date>`now() - ${leaseMs} * interval '1 millisecond'`),
        ]),
      );
    if (except.length) query = query.where('id', 'not in', except);
    return Number((await query.executeTakeFirstOrThrow()).numUpdatedRows);
  }

  /**
   * Time until there may be work: the earliest lease of a running post (other than `except`)
   * expires or a held-back retry is due; null if neither exists.
   */
  async msUntilNextWork(leaseMs: number, except: number[]): Promise<number | null> {
    let oldest = this.db
      .selectFrom('posts')
      .select(({ fn }) => fn.min('claimedAt').as('oldest'))
      .where('status', '=', 'running');
    if (except.length) oldest = oldest.where('id', 'not in', except);
    const retry = this.db
      .selectFrom('posts')
      .select(({ fn }) => fn.min('retryAt').as('retry'))
      .where('status', '=', 'queued');
    const { ms } = await this.db
      .selectNoFrom(
        sql<number | null>`(extract(epoch from least(
      ${oldest} + ${leaseMs} * interval '1 millisecond', ${retry}
    ) - now()) * 1000)::float8`.as('ms'),
      )
      .executeTakeFirstOrThrow();
    return ms;
  }

  /** Puts a running post back in the queue, held back for `delayMs`, keeping the error. */
  async retryLater(id: number, error: string, delayMs: number, claimToken: number): Promise<void> {
    await this.running(id, claimToken)
      .set({
        status: 'queued',
        error,
        claimedAt: null,
        retryAt: sql<Date>`now() + ${delayMs} * interval '1 millisecond'`,
      })
      .execute();
  }

  /**
   * Puts a running post that can't be analyzed yet back in the queue for `delayMs`, with a fresh
   * retry budget: a held-back post with no attempts is one that waits (`isWaiting`).
   */
  async hold(id: number, reason: string, delayMs: number, claimToken: number): Promise<void> {
    await this.running(id, claimToken)
      .set({
        status: 'queued',
        error: reason,
        attempts: 0,
        claimedAt: null,
        retryAt: sql<Date>`now() + ${delayMs} * interval '1 millisecond'`,
      })
      .execute();
  }

  /**
   * Records a media item's job, analysis or error for the run holding `claim`; a stalled run's
   * late write changes nothing. One statement locks the post while it still runs under that claim
   * and updates only that post's item. A job id (a new job is under way) keeps the stored
   * analysis and clears an earlier run's error; an analysis clears the error and an error the
   * analysis.
   */
  async saveMediaResult(claim: PostClaim, mediaId: number, result: MediaResult): Promise<void> {
    await this.db
      .with('owner', (db) =>
        db
          .selectFrom('posts')
          .select('id')
          .where('id', '=', claim.id)
          .where('status', '=', 'running')
          .where('claimToken', '=', claim.claimToken)
          .forShare(),
      )
      .updateTable('postMedia')
      .set(
        'jobId' in result
          ? { jobId: result.jobId, jobPending: true, error: null }
          : 'analysis' in result
            ? { analysis: result.analysis, error: null, jobPending: false }
            : { analysis: null, error: result.error, jobPending: false },
      )
      .where('id', '=', mediaId)
      .where('postId', 'in', (eb) => eb.selectFrom('owner').select('id'))
      .execute();
  }

  /**
   * Stores a run's result. Applies only while the same claim still owns the post (fenced by
   * `claimToken`, so a stalled worker whose lease expired cannot overwrite a newer run). When its
   * content changed during the run (a sync added text or media), the result is kept and the post
   * is queued again with a fresh retry budget, so the newer content is analyzed too. The article
   * and its frame rows and transcript are replaced with the result's (none: removed); frame files
   * are not deleted. Categories are given by id and stored under their current names, in the given
   * order; ones deleted during the run are left out. Locking them before the post (as renames and
   * deletes do) keeps a concurrent rename or delete from missing this post. A finished analysis
   * marks the post's showcase entries in the same transaction (`markAnalyzed`), so a lost claim, a
   * requeue or a rollback leaves the publisher nothing to do.
   */
  async complete(
    id: number,
    summary: string,
    categoryIds: number[],
    article: PostArticle | null,
    claimToken: number,
  ): Promise<Completion> {
    return this.db.transaction().execute(async (tx) => {
      const ids = [...new Set(categoryIds)];
      const current =
        ids.length === 0
          ? []
          : await tx
              .selectFrom('categories')
              .select(['id', 'name'])
              .where('id', 'in', ids)
              .orderBy('id')
              .forShare()
              .execute();
      const names = new Map(current.map((category) => [category.id, category.name]));
      const stored = await this.running(id, claimToken, tx)
        .set({
          summary,
          articleSearch:
            article && article.article.dek === summary
              ? sql<string>`to_tsvector('simple', ${article.article.title + ' ' + articleText({ ...article.article, dek: '' })}::text)`
              : null,
          categories: ids.flatMap((categoryId) => names.get(categoryId) ?? []),
          error: null,
          claimedAt: null,
          retryAt: null,
          analyzedAt: now,
          finishedAt: sql<Date | null>`case when content_changed then null else now() end`,
          status: sql<PostStatus>`(case when content_changed then 'queued' else 'done' end)::post_status`,
          queuedAt: sql<Date | null>`case when content_changed then now() else queued_at end`,
          attempts: sql<number>`case when content_changed then 0 else attempts end`,
          forceFresh: sql<boolean>`case when content_changed then false else force_fresh end`,
        })
        .returning('status')
        .executeTakeFirst();
      if (!stored) return { outcome: 'fenced', marked: 0 };
      // Frames, sections and takeaways go with the article; segments with the transcript.
      await tx
        .with('article', (db) => db.deleteFrom('postArticles').where('postId', '=', id))
        .deleteFrom('postTranscripts')
        .where('postId', '=', id)
        .execute();
      if (article) {
        const {
          sections,
          takeaways,
          categories: _categories,
          ...header
        } = storedArticle.parse(article.article);
        await tx
          .insertInto('postArticles')
          .values({ postId: id, ...header })
          .execute();
        for (const rows of batches(
          article.frames.map(({ frameId, atMs, width, height }, position) => ({
            postId: id,
            position,
            frameId,
            atMs,
            width,
            height,
          })),
        ))
          await tx.insertInto('postFrames').values(rows).execute();
        for (const rows of batches(
          sections.map(({ figure, ...section }, position) => ({
            postId: id,
            position,
            ...section,
            frameId: figure?.frameId ?? null,
            figureAtMs: figure?.atMs ?? null,
            caption: figure?.caption ?? null,
            alt: figure?.alt ?? null,
          })),
        ))
          await tx.insertInto('postArticleSections').values(rows).execute();
        for (const rows of batches(
          takeaways.map((item, position) => ({ postId: id, position, ...item })),
        ))
          await tx.insertInto('postArticleTakeaways').values(rows).execute();
      }
      if (article?.transcript) {
        const { segments, durationMs, language, writer, writerModel, engine } = article.transcript;
        await tx
          .insertInto('postTranscripts')
          .values({
            postId: id,
            durationMs,
            language,
            writer,
            writerModel,
            engine,
          })
          .execute();
        for (const rows of batches(
          storedSegments.parse(segments).map((segment, position) => ({
            postId: id,
            position,
            ...segment,
            speaker: segment.speaker ?? null,
            videoNumber: segment.videoNumber ?? null,
          })),
        ))
          await tx.insertInto('postTranscriptSegments').values(rows).execute();
      }
      if (stored.status !== 'done') return { outcome: 'requeued', marked: 0 };
      return { outcome: 'done', marked: await markAnalyzed(tx, id) };
    });
  }

  /** The timed transcript of a post's video; null when none is stored. */
  async transcript(post: Pick<Post, 'id' | 'transcript'>): Promise<PostTranscript | null> {
    if (!post.transcript) return null;
    const row = await this.db
      .selectFrom('postTranscripts')
      .select(['durationMs', 'language', 'writer', 'writerModel', 'engine'])
      .select(({ selectFrom }) =>
        selectFrom('postTranscriptSegments as segment')
          .whereRef('segment.postId', '=', 'postTranscripts.postId')
          .select(({ fn, ref }) =>
            fn
              .jsonAgg(
                jsonBuildObject({
                  startMs: ref('startMs'),
                  endMs: ref('endMs'),
                  text: ref('text'),
                  speaker: ref('speaker'),
                  videoNumber: ref('videoNumber'),
                }),
              )
              .orderBy('position')
              .as('items'),
          )
          .as('segments'),
      )
      .where('postId', '=', post.id)
      .executeTakeFirst();
    if (!row) return null;
    const { segments, ...info } = row;
    return {
      ...info,
      segments: storedSegments.parse(
        (segments ?? []).map(({ speaker, videoNumber, ...segment }) => ({
          ...segment,
          ...(speaker === null ? {} : { speaker }),
          ...(videoNumber === null ? {} : { videoNumber }),
        })),
      ),
    };
  }

  async fail(id: number, error: string, claimToken: number): Promise<void> {
    await this.running(id, claimToken)
      .set({ status: 'failed', error, claimedAt: null, retryAt: null, finishedAt: now })
      .execute();
  }

  private running(id: number, claimToken: number, db = this.db) {
    return db
      .updateTable('posts')
      .where('id', '=', id)
      .where('status', '=', 'running')
      .where('claimToken', '=', claimToken);
  }

  private async getMany(ids: number[]): Promise<Post[]> {
    if (ids.length === 0) return [];
    return (await selectPosts(this.db, false).where('id', 'in', ids).execute()).map((row) =>
      toPost(row, storedArticle),
    );
  }
}

/** One post, a channel's posts or (empty scope) all. */
const inScope = (scope: PostScope) => (eb: ExpressionBuilder<DB, 'posts'>) =>
  'postId' in scope
    ? eb('posts.id', '=', scope.postId)
    : 'channelId' in scope
      ? eb('posts.channelId', '=', scope.channelId)
      : sql<boolean>`true`;

/**
 * JS mirror of `MERGED_TEXT` (verified differentially against Postgres in `test/db/`).
 * Keeps `existing` unless `incoming` strictly extends or lengthens it; album parts are joined.
 */
export function mergeText(existing: string, incoming: string, album: boolean): string {
  if (!incoming || existing.includes(incoming)) return existing;
  if (!existing || incoming.includes(existing)) return incoming;
  if (album) return `${existing}\n\n${incoming}`;
  // PostgreSQL's `length` counts code points, not UTF-16 units: an emoji is one character.
  return codePoints(incoming) > codePoints(existing) ? incoming : existing;
}

const codePoints = (text: string) => [...text].length;

/** A source item with an unparsable date is skipped rather than failing the whole page. */
function hasValidDate(post: FetchedPost): boolean {
  if (!Number.isNaN(post.publishedAt.getTime())) return true;
  logEvent('warn', 'posts.invalidDate');
  return false;
}

/** One row per external id (a single upsert cannot touch a row twice); media deduplicated. */
function mergeDuplicates(posts: FetchedPost[]): FetchedPost[] {
  const merged = new Map<string, FetchedPost>();
  for (const post of posts) {
    const existing = merged.get(post.externalId);
    if (!existing) {
      merged.set(post.externalId, { ...post, media: distinctMedia(post.media) });
      continue;
    }
    // Sources list newest first: a later part of the same album is the older one.
    const album = post.externalId.startsWith('album:');
    existing.text = album
      ? mergeText(post.text, existing.text, true)
      : mergeText(existing.text, post.text, false);
    existing.links = [...new Set([...existing.links, ...post.links])];
    existing.media = distinctMedia([...existing.media, ...post.media]);
  }
  return [...merged.values()];
}

/** The first item of every media identity, in order (`post_media_identity_key`). */
function distinctMedia(media: FetchedPost['media']): FetchedPost['media'] {
  const seen = new Set<string>();
  return media.filter((item) => {
    const key = mediaKey(item.source);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
