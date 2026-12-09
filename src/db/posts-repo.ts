import type { Article, PostFrame } from '../article/article.js';
import type { PostTranscript, TranscriptSegment } from '../article/transcript.js';
import type { MediaContentType } from '../domain/content-type.js';
import {
  type FetchedPost,
  type MediaSourceKind,
  type Post,
  type PostMedia,
  type PostStatus,
  mediaKey,
} from '../domain/models.js';
import type { Sql } from './client.js';

type PostRow = Omit<Post, 'media'>;

interface MediaRow {
  id: number;
  postId: number;
  position: number;
  contentType: MediaContentType;
  url: string;
  thumbnailUrl: string | null;
  sourceKind: MediaSourceKind;
  sourceUri: string;
  jobId: string | null;
  analysis: string | null;
  error: string | null;
}

/** Claimed post handle carrying the monotonic fencing token that authorizes its writes. */
export interface PostClaim {
  id: number;
  claimToken: number;
}

/** An article and the stored frames its figures show. */
export interface PostArticle {
  article: Article;
  frames: PostFrame[];
  /** The transcript it was written from; null when the result carried no speech. */
  transcript?: PostTranscript | null;
}

export interface PostFilter {
  query?: string;
  category?: string;
}

/** Filters across channels, as the read API takes them. */
export interface PostListFilter extends PostFilter {
  channelId?: number;
  status?: PostStatus;
  /** Published at or after this time. */
  since?: Date;
}

export interface PostPageCursor {
  publishedAt: Date;
  id: number;
}

export interface InsertResult {
  /** Posts stored for the first time. */
  inserted: Post[];
  /** Ids of known posts that gained text, links or media. */
  changed: number[];
}

const postColumns = `id, channel_id, external_id, published_at, text, url, links, status, summary,
  categories, error, analysis_run, claim_token, attempts, force_fresh, analyzed_at, article,
  (select coalesce(jsonb_agg(jsonb_build_object('frameId', f.frame_id, 'atMs', f.at_ms,
      'width', f.width, 'height', f.height) order by f.position), '[]'::jsonb)
    from post_frames f where f.post_id = posts.id) as frames,
  (select jsonb_build_object('durationMs', t.duration_ms, 'language', t.language,
      'writer', t.writer, 'writerModel', t.writer_model, 'engine', t.engine)
    from post_transcripts t where t.post_id = posts.id) as transcript`;

/**
 * The text a known post keeps when fetched again (`mergeText` in SQL): the fuller version wins;
 * album parts fetched separately (each with its own caption) are joined.
 */
const MERGED_TEXT = `case
    when excluded.text = '' or strpos(posts.text, excluded.text) > 0 then posts.text
    when posts.text = '' or strpos(excluded.text, posts.text) > 0 then excluded.text
    when posts.external_id like 'album:%' then posts.text || E'\\n\\n' || excluded.text
    when length(excluded.text) > length(posts.text) then excluded.text
    else posts.text end`;

/** `mediaKey` in SQL: plain links compare without their (re-signed) query string. */
const MEDIA_KEY = (alias: string) =>
  `case when ${alias}.source_kind = 'http' then split_part(${alias}.source_uri, '?', 1)
    else ${alias}.source_uri end`;

export class PostsRepo {
  constructor(private readonly sql: Sql) {}

  /**
   * Stores posts. A post that already exists (an album split across pages, a self-thread that
   * grew) gains new text with its links, and any media it is missing; only such real changes
   * are written. They are reported and flagged (`content_changed`) in the same transaction, so
   * the post is analyzed again even if the process stops right after.
   */
  async insertMany(channelId: number, posts: FetchedPost[]): Promise<InsertResult> {
    // Sources list newest first; inserting oldest first makes ids follow publication order, which
    // breaks ties between posts sharing a timestamp (Telegram dates have 1 s precision).
    const batch = mergeDuplicates(posts.filter(hasValidDate)).toReversed();
    if (batch.length === 0) return { inserted: [], changed: [] };
    // A fixed number of statements per batch regardless of size: round trips dominate on Neon.
    const { inserted, changed } = await this.sql.begin(async (tx) => {
      const rows = batch.map((post) => ({
        external_id: post.externalId,
        published_at: post.publishedAt.toISOString(),
        text: post.text,
        url: post.url,
        links: post.links,
      }));
      const written = await tx<{ id: number; inserted: boolean }[]>`
        insert into posts (channel_id, external_id, published_at, text, url, links)
        select ${channelId}, p.external_id, p.published_at, p.text, p.url, p.links
        from jsonb_to_recordset(${tx.json(rows)}) as p(
          external_id text, published_at timestamptz, text text, url text, links text[])
        on conflict (channel_id, external_id) do update set
          text = ${tx.unsafe(MERGED_TEXT)},
          links = posts.links || array(
            select link from unnest(excluded.links) as link where link <> all(posts.links)),
          content_changed = true
        -- Only new text is a change: links alone are not (signed CDN links in Discord messages
        -- change on every re-sign); new links arrive with the text that holds them.
        where ${tx.unsafe(MERGED_TEXT)} <> posts.text
        returning id, (xmax = 0) as inserted`;
      const ids = await tx<{ id: number; externalId: string }[]>`
        select id, external_id from posts
        where channel_id = ${channelId} and external_id in ${tx(batch.map((p) => p.externalId))}`;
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
            await tx<{ postId: number }[]>`
              insert into post_media (
                post_id, position, content_type, url, thumbnail_url, source_kind, source_uri)
              select m.post_id,
                coalesce((select max(e.position) + 1 from post_media e where e.post_id = m.post_id), 0)
                  + row_number() over (partition by m.post_id order by m.ord) - 1,
                m.content_type, m.url, m.thumbnail_url, m.source_kind, m.source_uri
              from jsonb_to_recordset(${tx.json(media)}) as m(
                post_id int, ord int, content_type text, url text, thumbnail_url text,
                source_kind text, source_uri text)
              where not exists (
                select 1 from post_media e
                where e.post_id = m.post_id
                  and ${tx.unsafe(MEDIA_KEY('e'))} = ${tx.unsafe(MEDIA_KEY('m'))})
              returning post_id`;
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
        await tx`update posts set content_changed = true where id = any(${changedIds}::int[])`;
      return { inserted: insertedIds, changed: changedIds };
    });
    return { inserted: await this.getMany(inserted), changed };
  }

  /** Whether a post with this external id is stored for the channel. */
  async has(channelId: number, externalId: string): Promise<boolean> {
    const [row] = await this.sql`
      select 1 from posts where channel_id = ${channelId} and external_id = ${externalId}`;
    return row !== undefined;
  }

  async get(id: number): Promise<Post | null> {
    const [post] = await this.getMany([id]);
    return post ?? null;
  }

  /** Newest-first page of a channel's stored posts, optionally filtered. */
  page(
    channelId: number,
    limit: number,
    before: PostPageCursor | null,
    filter: PostFilter = {},
  ): Promise<Post[]> {
    return this.list(limit, before, { ...filter, channelId });
  }

  /** Newest-first page of stored posts of every channel, or one, optionally filtered. */
  async list(
    limit: number,
    before: PostPageCursor | null,
    filter: PostListFilter = {},
  ): Promise<Post[]> {
    const sql = this.sql;
    const rows = await sql<PostRow[]>`
      select ${sql.unsafe(postColumns)} from posts
      where true
        ${filter.channelId === undefined ? sql`` : sql`and channel_id = ${filter.channelId}`}
        ${before ? sql`and (published_at, id) < (${before.publishedAt}, ${before.id})` : sql``}
        ${filter.query ? sql`and search @@ websearch_to_tsquery('simple', ${filter.query})` : sql``}
        ${filter.category ? sql`and categories @> array[${filter.category}]::text[]` : sql``}
        ${filter.status ? sql`and status = ${filter.status}` : sql``}
        ${filter.since ? sql`and published_at >= ${filter.since}` : sql``}
      order by published_at desc, id desc
      limit ${limit}`;
    return this.withMedia(rows);
  }

  /**
   * Marks a post for analysis by hand, also one held back for an automatic retry (now). Analyzing
   * a finished or failed post again starts a new run: new Media Ingest jobs, so a job that can't
   * be retried as it is (changed source) is not replayed. Media Ingest still reuses its retained
   * results for media that completed, except when a finished analysis is redone (`force_fresh`).
   */
  async enqueue(id: number): Promise<void> {
    await this.sql`
      update posts set status = 'queued', queued_at = now(), error = null, attempts = 0,
        retry_at = null, force_fresh = (status = 'done'),
        analysis_run = analysis_run + (status in ('done', 'failed'))::int
      where id = ${id}
        and (status not in ('queued', 'running') or (status = 'queued' and retry_at > now()))`;
  }

  /**
   * Queues posts of auto-followed channels published since following: every one still `new`
   * (also those a failed sync or a crash left behind) and every one whose content changed since
   * its analysis. Returns how many.
   */
  async queueFollowed(channelId: number | null = null): Promise<number> {
    const rows = await this.sql`
      update posts p set status = 'queued', queued_at = now(), error = null, attempts = 0,
        retry_at = null, force_fresh = false
      from channels c
      where c.id = p.channel_id and c.auto_follow and p.published_at >= c.auto_follow_since
        ${channelId === null ? this.sql`` : this.sql`and p.channel_id = ${channelId}`}
        and (p.status = 'new'
          or (p.content_changed and p.status not in ('queued', 'running')))
      returning p.id`;
    return rows.length;
  }

  /**
   * Atomically takes the oldest queued post that is due and starts its lease with a new monotonic
   * fencing token. The run reads the post afterwards, so earlier content changes are covered by it.
   */
  async claimNext(): Promise<PostClaim | null> {
    const [row] = await this.sql<PostClaim[]>`
      update posts set status = 'running', claimed_at = now(), attempts = attempts + 1,
        claim_token = claim_token + 1, content_changed = false
      where id = (
        select id from posts
        where status = 'queued' and (retry_at is null or retry_at <= now())
        order by queued_at limit 1 for update skip locked
      )
      returning id, claim_token`;
    return row ?? null;
  }

  /** Renews the lease of a running analysis, fenced on its claim token. */
  async heartbeat(id: number, claimToken: number): Promise<void> {
    await this.sql`
      update posts set claimed_at = now()
      where id = ${id} and status = 'running' and claim_token = ${claimToken}`;
  }

  /**
   * Returns runs whose lease expired (crashed or restarted worker; never one in `except`) to the
   * queue, or fails them once `maxAttempts` runs are used, so a post that kills the process stops
   * looping. Interruptions and transient retries share that budget.
   */
  async requeueStale(leaseMs: number, except: number[], maxAttempts: number): Promise<number> {
    const rows = await this.sql`
      update posts set
        status = case when attempts >= ${maxAttempts} then 'failed' else 'queued' end,
        error = case when attempts >= ${maxAttempts}
          then 'Analysis did not finish after ' || attempts || ' runs (last one interrupted)'
          else error end
      where status = 'running' and not (id = any(${except}::int[]))
        and (claimed_at is null or claimed_at < now() - ${leaseMs} * interval '1 millisecond')
      returning id`;
    return rows.length;
  }

  /**
   * Time until there may be work: the earliest lease of a running post (other than `except`)
   * expires or a held-back retry is due; null if neither exists.
   */
  async msUntilNextWork(leaseMs: number, except: number[]): Promise<number | null> {
    const [row] = await this.sql<{ ms: number | null }[]>`
      select (extract(epoch from least(
        (select min(claimed_at) from posts
          where status = 'running' and not (id = any(${except}::int[])))
          + ${leaseMs} * interval '1 millisecond',
        (select min(retry_at) from posts where status = 'queued')
      ) - now()) * 1000)::float8 as ms`;
    return row?.ms ?? null;
  }

  /** Puts a running post back in the queue, held back for `delayMs`, keeping the error. */
  async retryLater(id: number, error: string, delayMs: number, claimToken: number): Promise<void> {
    await this.sql`
      update posts set status = 'queued', error = ${error},
        retry_at = now() + ${delayMs} * interval '1 millisecond'
      where id = ${id} and status = 'running' and claim_token = ${claimToken}`;
  }

  async saveMediaResult(
    mediaId: number,
    result: { jobId?: string | null; analysis?: string | null; error?: string | null },
  ): Promise<void> {
    await this.sql`
      update post_media set
        job_id = coalesce(${result.jobId ?? null}, job_id),
        analysis = ${result.analysis ?? null},
        error = ${result.error ?? null}
      where id = ${mediaId}`;
  }

  /**
   * Stores a run's result. Applies only while the same claim still owns the post (fenced by
   * `claimToken`, so a stalled worker whose lease expired cannot overwrite a newer run). When its
   * content changed during the run (a sync added text or media), the result is kept and the post
   * is queued again with a fresh retry budget, so the newer content is analyzed too. The article
   * and its frame rows and transcript are replaced with the result's (none: removed); frame files
   * are not deleted.
   */
  async complete(
    id: number,
    summary: string,
    categories: string[],
    article: PostArticle | null = null,
    claimToken?: number,
  ): Promise<void> {
    await this.sql.begin(async (tx) => {
      const stored = await tx`
        update posts set summary = ${summary}, categories = ${categories}, error = null,
          article = ${article ? tx.json(article.article) : null},
          retry_at = null, analyzed_at = now(),
          status = case when content_changed then 'queued' else 'done' end,
          queued_at = case when content_changed then now() else queued_at end,
          attempts = case when content_changed then 0 else attempts end,
          force_fresh = case when content_changed then false else force_fresh end
        where id = ${id} and status = 'running'
          ${claimToken === undefined ? tx`` : tx`and claim_token = ${claimToken}`}
        returning id`;
      if (stored.length === 0) return;
      await tx`delete from post_frames where post_id = ${id}`;
      const frames = (article?.frames ?? []).map((frame, position) => ({
        post_id: id,
        position,
        frame_id: frame.frameId,
        at_ms: frame.atMs,
        width: frame.width,
        height: frame.height,
      }));
      if (frames.length > 0) await tx`insert into post_frames ${tx(frames)}`;
      await tx`delete from post_transcripts where post_id = ${id}`;
      const transcript = article?.transcript;
      if (transcript)
        await tx`
          insert into post_transcripts
            (post_id, segments, duration_ms, language, writer, writer_model, engine)
          values (${id}, ${tx.json(transcript.segments as never)}, ${transcript.durationMs},
            ${transcript.language}, ${transcript.writer}, ${transcript.writerModel},
            ${transcript.engine})`;
    });
  }

  /** The timed transcript of a post's video; null when none is stored. */
  async transcript(post: Pick<Post, 'id' | 'transcript'>): Promise<PostTranscript | null> {
    if (!post.transcript) return null;
    const [row] = await this.sql<{ segments: TranscriptSegment[] }[]>`
      select segments from post_transcripts where post_id = ${post.id}`;
    return row ? { ...post.transcript, segments: row.segments } : null;
  }

  async fail(id: number, error: string, claimToken: number): Promise<void> {
    await this.sql`
      update posts set status = 'failed', error = ${error}, retry_at = null
      where id = ${id} and status = 'running' and claim_token = ${claimToken}`;
  }

  private async getMany(ids: number[]): Promise<Post[]> {
    if (ids.length === 0) return [];
    const rows = await this.sql<PostRow[]>`
      select ${this.sql.unsafe(postColumns)} from posts where id in ${this.sql(ids)}
      order by published_at desc, id desc`;
    return this.withMedia(rows);
  }

  private async withMedia(rows: PostRow[]): Promise<Post[]> {
    if (rows.length === 0) return [];
    const media = await this.sql<MediaRow[]>`
      select * from post_media where post_id in ${this.sql(rows.map((row) => row.id))}
      order by post_id, position`;
    const byPost = Map.groupBy(media.map(toPostMedia), (item) => item.postId);
    return rows.map((row) => ({ ...row, media: byPost.get(row.id) ?? [] }));
  }
}

function toPostMedia(row: MediaRow): PostMedia & { postId: number } {
  const { sourceKind, sourceUri, ...rest } = row;
  return { ...rest, source: { kind: sourceKind, uri: sourceUri } };
}

/**
 * JS mirror of `MERGED_TEXT` (verified differentially against Postgres in `test/db/`).
 * Keeps `existing` unless `incoming` strictly extends or lengthens it; album parts are joined.
 */
export function mergeText(existing: string, incoming: string, album: boolean): string {
  if (!incoming || existing.includes(incoming)) return existing;
  if (!existing || incoming.includes(existing)) return incoming;
  if (album) return `${existing}\n\n${incoming}`;
  return incoming.length > existing.length ? incoming : existing;
}

/** A source item with an unparsable date is skipped rather than failing the whole page. */
function hasValidDate(post: FetchedPost): boolean {
  if (!Number.isNaN(post.publishedAt.getTime())) return true;
  console.warn(`posts: skipped ${post.externalId}: invalid date`);
  return false;
}

/** One row per external id (a single upsert cannot touch a row twice); media deduplicated. */
function mergeDuplicates(posts: FetchedPost[]): FetchedPost[] {
  const merged = new Map<string, FetchedPost>();
  for (const post of posts) {
    const existing = merged.get(post.externalId);
    if (!existing) {
      merged.set(post.externalId, { ...post, media: [...post.media] });
      continue;
    }
    // Sources list newest first: a later part of the same album is the older one.
    const album = post.externalId.startsWith('album:');
    existing.text = album
      ? mergeText(post.text, existing.text, true)
      : mergeText(existing.text, post.text, false);
    existing.links = [...new Set([...existing.links, ...post.links])];
    const known = new Set(existing.media.map((media) => mediaKey(media.source)));
    existing.media.push(...post.media.filter((media) => !known.has(mediaKey(media.source))));
  }
  return [...merged.values()];
}
