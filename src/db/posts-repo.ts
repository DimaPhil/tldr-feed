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
    const ids = await this.sql.begin(async (tx) => {
      const inserted: number[] = [];
      for (const post of posts) {
        const [row] = await tx<{ id: number; inserted: boolean }[]>`
          insert into posts (channel_id, external_id, published_at, text, url, links)
          values (${channelId}, ${post.externalId}, ${post.publishedAt}, ${post.text}, ${post.url},
                  ${post.links})
          on conflict (channel_id, external_id) do update set
            text = case when posts.text = '' then excluded.text else posts.text end
          returning id, (xmax = 0) as inserted`;
        if (row!.inserted) inserted.push(row!.id);
        for (const media of post.media) {
          await tx`
            insert into post_media (post_id, position, content_type, url, source_kind, source_uri)
            select ${row!.id},
              (select coalesce(max(position) + 1, 0) from post_media where post_id = ${row!.id}),
              ${media.contentType}, ${media.url}, ${media.source.kind}, ${media.source.uri}
            where not exists (
              select 1 from post_media where post_id = ${row!.id} and source_uri = ${media.source.uri}
            )`;
        }
      }
      return inserted;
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
