import type { MediaContentType } from '../domain/content-type.js';
import { type FetchedPost, type Post, type PostMedia, mediaKey } from '../domain/models.js';
import type { Sql } from './client.js';

type PostRow = Omit<Post, 'media'>;

interface MediaRow {
  id: number;
  postId: number;
  position: number;
  contentType: MediaContentType;
  url: string;
  thumbnailUrl: string | null;
  sourceKind: string;
  sourceUri: string;
  jobId: string | null;
  analysis: string | null;
  error: string | null;
}

export interface PostFilter {
  query?: string;
  category?: string;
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
  categories, error, analysis_run, attempts, analyzed_at`;

/** `mediaKey` in SQL: plain links compare without their (re-signed) query string. */
const MEDIA_KEY = (alias: string) =>
  `case when ${alias}.source_kind = 'http' then split_part(${alias}.source_uri, '?', 1)
    else ${alias}.source_uri end`;

export class PostsRepo {
  constructor(private readonly sql: Sql) {}

  /**
   * Stores posts. A post that already exists (an album split across pages, a self-thread that
   * grew) gains a longer text, new links and any media it is missing; only such real changes are
   * written, and they are reported so the post can be analyzed again.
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
          text = case when length(excluded.text) > length(posts.text)
            then excluded.text else posts.text end,
          links = posts.links || array(
            select link from unnest(excluded.links) as link where link <> all(posts.links))
        where length(excluded.text) > length(posts.text) or not excluded.links <@ posts.links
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
      const changedIds = new Set(
        [...written.filter((row) => !row.inserted), ...grown.map((row) => ({ id: row.postId }))]
          .map((row) => row.id)
          .filter((id) => !fresh.has(id)),
      );
      return { inserted: insertedIds, changed: [...changedIds] };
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
  async page(
    channelId: number,
    limit: number,
    before: PostPageCursor | null,
    filter: PostFilter = {},
  ): Promise<Post[]> {
    const sql = this.sql;
    const rows = await sql<PostRow[]>`
      select ${sql.unsafe(postColumns)} from posts
      where channel_id = ${channelId}
        ${before ? sql`and (published_at, id) < (${before.publishedAt}, ${before.id})` : sql``}
        ${filter.query ? sql`and search @@ websearch_to_tsquery('simple', ${filter.query})` : sql``}
        ${filter.category ? sql`and categories @> array[${filter.category}]::text[]` : sql``}
      order by published_at desc, id desc
      limit ${limit}`;
    return this.withMedia(rows);
  }

  /**
   * Marks a post for analysis. Redoing a finished analysis starts a new run, so Media Ingest
   * jobs are not replayed; retrying a failed one keeps the run and reuses completed jobs.
   */
  async enqueue(id: number): Promise<void> {
    await this.sql`
      update posts set status = 'queued', queued_at = now(), error = null, attempts = 0,
        retry_at = null, analysis_run = analysis_run + (status = 'done')::int
      where id = ${id} and status not in ('queued', 'running')`;
  }

  /**
   * Queues posts of auto-followed channels published since following: every one still `new`
   * (also those a failed sync or a crash left behind) plus the `changed` ones. Returns how many.
   */
  async queueFollowed(channelId: number | null = null, changed: number[] = []): Promise<number> {
    const rows = await this.sql`
      update posts p set status = 'queued', queued_at = now(), error = null, attempts = 0,
        retry_at = null
      from channels c
      where c.id = p.channel_id and c.auto_follow and p.published_at >= c.auto_follow_since
        ${channelId === null ? this.sql`` : this.sql`and p.channel_id = ${channelId}`}
        and (p.status = 'new'
          or (p.id = any(${changed}::int[]) and p.status not in ('queued', 'running')))
      returning p.id`;
    return rows.length;
  }

  /** Atomically takes the oldest queued post that is due and starts its lease; returns its id. */
  async claimNext(): Promise<number | null> {
    const [row] = await this.sql<{ id: number }[]>`
      update posts set status = 'running', claimed_at = now(), attempts = attempts + 1
      where id = (
        select id from posts
        where status = 'queued' and (retry_at is null or retry_at <= now())
        order by queued_at limit 1 for update skip locked
      )
      returning id`;
    return row?.id ?? null;
  }

  /** Renews the lease of a running analysis. */
  async heartbeat(id: number): Promise<void> {
    await this.sql`update posts set claimed_at = now() where id = ${id} and status = 'running'`;
  }

  /**
   * Returns runs whose lease expired (crashed or restarted worker; never one in `except`) to the
   * queue, or fails them after `maxAttempts` runs so a post that kills the process stops looping.
   */
  async requeueStale(leaseMs: number, except: number[], maxAttempts: number): Promise<number> {
    const rows = await this.sql`
      update posts set
        status = case when attempts >= ${maxAttempts} then 'failed' else 'queued' end,
        error = case when attempts >= ${maxAttempts}
          then 'Analysis was interrupted repeatedly' else error end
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
  async retryLater(id: number, error: string, delayMs: number): Promise<void> {
    await this.sql`
      update posts set status = 'queued', error = ${error},
        retry_at = now() + ${delayMs} * interval '1 millisecond'
      where id = ${id} and status = 'running'`;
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

  /** Results apply only while the post is still running (not requeued or redone meanwhile). */
  async complete(id: number, summary: string, categories: string[]): Promise<void> {
    await this.sql`
      update posts set status = 'done', summary = ${summary}, categories = ${categories},
        error = null, retry_at = null, analyzed_at = now()
      where id = ${id} and status = 'running'`;
  }

  async fail(id: number, error: string): Promise<void> {
    await this.sql`
      update posts set status = 'failed', error = ${error}, retry_at = null
      where id = ${id} and status = 'running'`;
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
    if (post.text.length > existing.text.length) existing.text = post.text;
    existing.links = [...new Set([...existing.links, ...post.links])];
    const known = new Set(existing.media.map((media) => mediaKey(media.source)));
    existing.media.push(...post.media.filter((media) => !known.has(mediaKey(media.source))));
  }
  return [...merged.values()];
}
