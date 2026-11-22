import type { MediaContentType } from '../domain/content-type.js';
import type { FetchedPost, Post, PostMedia } from '../domain/models.js';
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

const postColumns = `id, channel_id, external_id, published_at, text, url, links, status, summary,
  categories, error, analysis_run, analyzed_at`;

export class PostsRepo {
  constructor(private readonly sql: Sql) {}

  /**
   * Stores posts; returns only the newly inserted ones. A post that already exists (e.g. an
   * album split across pages) gains any media it is missing and a caption if it had none.
   */
  async insertMany(channelId: number, posts: FetchedPost[]): Promise<Post[]> {
    // Sources list newest first; inserting oldest first makes ids follow publication order, which
    // breaks ties between posts sharing a timestamp (Telegram dates have 1 s precision).
    const batch = mergeDuplicates(posts).toReversed();
    if (batch.length === 0) return [];
    // Two statements per batch regardless of size: round trips dominate on a remote database.
    const ids = await this.sql.begin(async (tx) => {
      const rows = batch.map((post) => ({
        external_id: post.externalId,
        published_at: post.publishedAt.toISOString(),
        text: post.text,
        url: post.url,
        links: post.links,
      }));
      const saved = await tx<{ id: number; externalId: string; inserted: boolean }[]>`
        insert into posts (channel_id, external_id, published_at, text, url, links)
        select ${channelId}, p.external_id, p.published_at, p.text, p.url, p.links
        from jsonb_to_recordset(${tx.json(rows)}) as p(
          external_id text, published_at timestamptz, text text, url text, links text[])
        on conflict (channel_id, external_id) do update set
          text = case when posts.text = '' then excluded.text else posts.text end
        returning id, external_id, (xmax = 0) as inserted`;
      const postIds = new Map(saved.map((row) => [row.externalId, row.id]));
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
      if (media.length > 0) {
        // New media is appended after a post's existing media; known sources are skipped.
        await tx`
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
            select 1 from post_media e where e.post_id = m.post_id and e.source_uri = m.source_uri)`;
      }
      return saved.filter((row) => row.inserted).map((row) => row.id);
    });
    return this.getMany(ids);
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
        ${filter.category ? sql`and ${filter.category} = any(categories)` : sql``}
      order by published_at desc, id desc
      limit ${limit}`;
    return this.withMedia(rows);
  }

  /** Marks a post for (re-)analysis. Each run gets a new number so upstream jobs are not reused. */
  async enqueue(id: number): Promise<void> {
    await this.sql`
      update posts set status = 'queued', queued_at = now(), error = null,
        analysis_run = analysis_run + 1
      where id = ${id} and status not in ('queued', 'running')`;
  }

  /** Atomically takes the oldest queued post and starts its lease. */
  async claimNext(): Promise<Post | null> {
    const [row] = await this.sql<{ id: number }[]>`
      update posts set status = 'running', claimed_at = now()
      where id = (
        select id from posts where status = 'queued'
        order by queued_at limit 1 for update skip locked
      )
      returning id`;
    return row ? this.get(row.id) : null;
  }

  /** Renews the lease of a running analysis. */
  async heartbeat(id: number): Promise<void> {
    await this.sql`update posts set claimed_at = now() where id = ${id} and status = 'running'`;
  }

  /** Returns runs whose lease expired (crashed or restarted worker) to the queue. */
  async requeueStale(leaseMs: number): Promise<number> {
    const rows = await this.sql`
      update posts set status = 'queued'
      where status = 'running'
        and (claimed_at is null or claimed_at < now() - ${leaseMs} * interval '1 millisecond')
      returning id`;
    return rows.length;
  }

  /** Time until the earliest lease of a running post (other than `except`) expires; null if none. */
  async msUntilLeaseExpiry(leaseMs: number, except: number[]): Promise<number | null> {
    const [row] = await this.sql<{ ms: number | null }[]>`
      select (extract(epoch from
        min(claimed_at) + ${leaseMs} * interval '1 millisecond' - now()) * 1000)::float8 as ms
      from posts where status = 'running' and not (id = any(${except}::int[]))`;
    return row?.ms ?? null;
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

  async complete(id: number, summary: string, categories: string[]): Promise<void> {
    await this.sql`
      update posts set status = 'done', summary = ${summary}, categories = ${categories},
        error = null, analyzed_at = now()
      where id = ${id}`;
  }

  async fail(id: number, error: string): Promise<void> {
    await this.sql`update posts set status = 'failed', error = ${error} where id = ${id}`;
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

/** One row per external id (a single upsert cannot touch a row twice); media deduplicated. */
function mergeDuplicates(posts: FetchedPost[]): FetchedPost[] {
  const merged = new Map<string, FetchedPost>();
  for (const post of posts) {
    const existing = merged.get(post.externalId);
    if (!existing) {
      merged.set(post.externalId, { ...post, media: [...post.media] });
      continue;
    }
    if (!existing.text) existing.text = post.text;
    const known = new Set(existing.media.map((media) => media.source.uri));
    existing.media.push(...post.media.filter((media) => !known.has(media.source.uri)));
  }
  return [...merged.values()];
}
