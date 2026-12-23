import { sql } from 'kysely';
import { postTitle } from '../article/article-markdown.js';
import { storedSegments } from '../article/article.js';
import type { TranscriptSegment } from '../article/transcript.js';
import {
  DIGEST_WINDOW_MS,
  type Digest,
  type DigestClaim,
  type DigestHead,
  type DigestImage,
  type DigestPost,
  type DigestSection,
  type DigestSettings,
  type DigestSource,
  type ImageCandidate,
} from '../domain/digest.js';
import { database, type Sql } from './client.js';

/** How long after its publication a post that missed its digest still makes the next one. */
const LATE_MS = 72 * 3_600_000;
/** First lines are enough to name a post without a title. */
const TITLE_CHARS = 300;

const now = sql<Date>`now()`;
const ago = (ms: number) => sql<Date>`now() - ${ms} * interval '1 millisecond'`;

const HEAD_COLUMNS = ['id', 'windowEnd', 'status', 'title', 'writtenAt', 'readAt'] as const;
const DIGEST_COLUMNS = [
  ...HEAD_COLUMNS,
  'sectionId',
  'content',
  'provider',
  'model',
  'error',
  'retryAt',
] as const;
const SETTINGS_COLUMNS = ['sectionId', 'times', 'timeZone', 'provider', 'model', 'prompt'] as const;

interface SourceRow extends Omit<DigestSource, 'title' | 'hasArticle'> {
  name: string | null;
  text: string;
  articleTitle: string | null;
}

function toSource({ name, text, articleTitle, ...row }: SourceRow): DigestSource {
  const article = articleTitle === null ? null : { title: articleTitle };
  return {
    ...row,
    title: postTitle({ id: row.id, title: name, text, article }),
    hasArticle: article !== null,
  };
}

/** Digests, their settings, and the posts they are written from. */
export class DigestsRepo {
  private readonly db;

  constructor(client: Sql) {
    this.db = database(client);
  }

  /** The settings of every section that has them. */
  settings(): Promise<DigestSettings[]> {
    return this.db
      .selectFrom('digestSettings')
      .select(SETTINGS_COLUMNS)
      .orderBy('sectionId')
      .execute();
  }

  /** The settings of a section with its name; null when it has none. */
  async settingsOf(sectionId: number): Promise<(DigestSettings & { section: string }) | null> {
    const row = await this.db
      .selectFrom('digestSettings')
      .innerJoin('sections', 'sections.id', 'digestSettings.sectionId')
      .select(SETTINGS_COLUMNS)
      .select('sections.name as section')
      .where('sectionId', '=', sectionId)
      .executeTakeFirst();
    return row ?? null;
  }

  /** The schedule starts now: times already past today wait for tomorrow. */
  async saveSettings(settings: DigestSettings): Promise<void> {
    const values = { ...settings, scheduledThrough: now };
    await this.db
      .insertInto('digestSettings')
      .values(values)
      .onConflict((conflict) => conflict.column('sectionId').doUpdateSet(values))
      .execute();
  }

  /** Turns a section's digests off; the written ones stay. */
  async removeSettings(sectionId: number): Promise<void> {
    await this.db.deleteFrom('digestSettings').where('sectionId', '=', sectionId).execute();
  }

  /** The sections with digests or settings for them, in their order. */
  async sections(): Promise<DigestSection[]> {
    const rows = await this.db
      .selectFrom('sections')
      .leftJoin('digestSettings', 'digestSettings.sectionId', 'sections.id')
      .select(['sections.id', 'sections.name', 'times', 'timeZone'])
      .select([
        sql<boolean>`exists (select 1 from digests where digests.section_id = sections.id
          and content is not null and read_at is null)`.as('unread'),
        sql<boolean>`exists (select 1 from digests where digests.section_id = sections.id
          and status in ('queued', 'running'))`.as('writing'),
      ])
      .where(
        sql<boolean>`digest_settings.section_id is not null
          or exists (select 1 from digests where digests.section_id = sections.id)`,
      )
      .orderBy('sections.position')
      .orderBy('sections.id')
      .execute();
    return rows.map(({ times, timeZone, ...section }) => ({
      ...section,
      settings: times && timeZone ? { times, timeZone } : null,
    }));
  }

  /** Queues the digests of scheduled times, each once; returns how many were not handled before. */
  async schedule(slots: { sectionId: number; at: Date }[]): Promise<number> {
    if (slots.length === 0) return 0;
    const rows = slots.map(({ sectionId, at }) => ({ section_id: sectionId, at }));
    const { rows: queued } = await sql`
      with due as (
        update digest_settings set scheduled_through = slot.at
        from jsonb_to_recordset(${JSON.stringify(rows)}::text::jsonb)
          as slot(section_id int, at timestamptz)
        where digest_settings.section_id = slot.section_id and scheduled_through < slot.at
        returning digest_settings.section_id, slot.at)
      insert into digests (section_id, window_end) select section_id, at from due
      returning id`.execute(this.db);
    return queued.length;
  }

  /** Queues a digest of a section's last 24 hours; returns its id. */
  async create(sectionId: number): Promise<number> {
    const { id } = await this.db
      .insertInto('digests')
      .values({ sectionId, windowEnd: now })
      .returning('id')
      .executeTakeFirstOrThrow();
    return id;
  }

  /** Queues a finished digest, or one held back for a retry, to be written now. */
  async requeue(id: number): Promise<void> {
    await this.db
      .updateTable('digests')
      .set({ status: 'queued', error: null, attempts: 0, retryAt: null })
      .where('id', '=', id)
      .where('status', '<>', 'running')
      .execute();
  }

  async delete(id: number): Promise<void> {
    await this.db.deleteFrom('digests').where('id', '=', id).execute();
  }

  /** Claims the next digest to write; a run whose lease expired was cut short and starts over. */
  async claimNext(leaseMs: number): Promise<DigestClaim | null> {
    const next = this.db
      .selectFrom('digests')
      .select('id')
      .where((eb) =>
        eb.or([
          eb.and([
            eb('status', '=', 'queued'),
            eb.or([eb('retryAt', 'is', null), eb('retryAt', '<=', now)]),
          ]),
          eb.and([eb('status', '=', 'running'), eb('claimedAt', '<', ago(leaseMs))]),
        ]),
      )
      .orderBy('windowEnd')
      .orderBy('id')
      .limit(1)
      .forUpdate()
      .skipLocked();
    const row = await this.db
      .updateTable('digests')
      .set((eb) => ({
        status: 'running',
        claimedAt: now,
        retryAt: null,
        attempts: eb('attempts', '+', 1),
        claimToken: eb('claimToken', '+', 1),
      }))
      .where('id', '=', next)
      .returning(['id', 'sectionId', 'windowEnd', 'claimToken', 'attempts'])
      .executeTakeFirst();
    return row ?? null;
  }

  /** Time until `claimNext` may find something; null when nothing is queued or running. */
  async msUntilNext(leaseMs: number): Promise<number | null> {
    const { ms } = await this.db
      .selectFrom('digests')
      .select(
        sql<number | null>`(extract(epoch from min(case when status = 'queued'
          then coalesce(retry_at, now())
          else claimed_at + ${leaseMs} * interval '1 millisecond' end) - now()) * 1000)::float8`.as(
          'ms',
        ),
      )
      .where('status', 'in', ['queued', 'running'])
      .executeTakeFirstOrThrow();
    return ms;
  }

  /** Stores what a run wrote, its images and the posts it was given; false: its claim was lost. */
  async complete(
    claim: DigestClaim,
    result: Pick<Digest, 'title' | 'provider' | 'model'> & {
      content: string;
      postIds: number[];
      images: DigestImage[];
    },
  ): Promise<boolean> {
    const { postIds, images, ...written } = result;
    return this.db.transaction().execute(async (tx) => {
      const row = await this.running(claim, tx)
        .set({
          ...written,
          status: 'done',
          writtenAt: now,
          readAt: null,
          claimedAt: null,
          error: null,
        })
        .returning('id')
        .executeTakeFirst();
      if (!row) return false;
      await tx.deleteFrom('digestPosts').where('digestId', '=', claim.id).execute();
      await tx.deleteFrom('digestImages').where('digestId', '=', claim.id).execute();
      // A post deleted meanwhile is left out, with its images.
      const { rows: kept } = await sql<{ postId: number }>`
        insert into digest_posts (digest_id, post_id)
        select ${claim.id}, id from posts where id = any(${postIds}::int[])
        returning post_id`.execute(tx);
      const posts = new Set(kept.map((post) => post.postId));
      const shown = images.filter((image) => posts.has(image.postId));
      if (shown.length > 0)
        await tx
          .insertInto('digestImages')
          .values(shown.map((image) => ({ digestId: claim.id, ...image })))
          .execute();
      return true;
    });
  }

  async fail(claim: DigestClaim, error: string): Promise<void> {
    await this.running(claim).set({ status: 'failed', error, claimedAt: null }).execute();
  }

  /** Puts a digest back in the queue, held back for `delayMs`. */
  async retryLater(claim: DigestClaim, error: string | null, delayMs: number): Promise<void> {
    await this.running(claim)
      .set({
        status: 'queued',
        error,
        claimedAt: null,
        retryAt: sql<Date>`now() + ${delayMs} * interval '1 millisecond'`,
      })
      .execute();
  }

  private running(claim: DigestClaim, db: Pick<typeof this.db, 'updateTable'> = this.db) {
    return db
      .updateTable('digests')
      .where('id', '=', claim.id)
      .where('status', '=', 'running')
      .where('claimToken', '=', claim.claimToken);
  }

  async get(id: number): Promise<Digest | null> {
    const row = await this.db
      .selectFrom('digests')
      .select(DIGEST_COLUMNS)
      .where('id', '=', id)
      .executeTakeFirst();
    return row ?? null;
  }

  /** A section's newest digest, whatever its state. */
  async latest(sectionId: number): Promise<Digest | null> {
    const row = await this.db
      .selectFrom('digests')
      .select(DIGEST_COLUMNS)
      .where('sectionId', '=', sectionId)
      .orderBy('windowEnd', 'desc')
      .orderBy('id', 'desc')
      .limit(1)
      .executeTakeFirst();
    return row ?? null;
  }

  /** Every section's newest written digest. */
  latestWritten(): Promise<Digest[]> {
    return this.db
      .selectFrom('digests')
      .distinctOn('sectionId')
      .select(DIGEST_COLUMNS)
      .where('content', 'is not', null)
      .orderBy('sectionId')
      .orderBy('windowEnd', 'desc')
      .orderBy('id', 'desc')
      .execute();
  }

  async markRead(id: number): Promise<void> {
    await this.db
      .updateTable('digests')
      .set({ readAt: now })
      .where('id', '=', id)
      .where('content', 'is not', null)
      .where('readAt', 'is', null)
      .execute();
  }

  /**
   * The section's digests from the newest one down to `limit`, or to ten past the given one when
   * that is older, so its neighbors and the digests it cites are always among them.
   */
  history(digest: Pick<Digest, 'sectionId' | 'windowEnd'>, limit: number): Promise<DigestHead[]> {
    const ranked = this.db
      .selectFrom('digests')
      .select(HEAD_COLUMNS)
      .select(sql<number>`row_number() over (order by window_end desc, id desc)`.as('position'))
      .select(
        sql<number>`count(*) filter (where window_end >= ${digest.windowEnd}) over ()`.as('newer'),
      )
      .where('sectionId', '=', digest.sectionId);
    return this.db
      .selectFrom(ranked.as('ranked'))
      .select(HEAD_COLUMNS)
      .where(sql<boolean>`position <= greatest(${limit}::int, newer + 10)`)
      .orderBy('position')
      .execute();
  }

  /** The section's written digests before this one, oldest first. */
  async previous(claim: Pick<DigestClaim, 'sectionId' | 'windowEnd'>, limit: number) {
    const rows = await this.db
      .selectFrom('digests')
      .select(['id', 'windowEnd', 'title', 'content'])
      .where('sectionId', '=', claim.sectionId)
      .where('windowEnd', '<', claim.windowEnd)
      .where('provider', 'is not', null)
      .orderBy('windowEnd', 'desc')
      .orderBy('id', 'desc')
      .limit(limit)
      .execute();
    return rows.toReversed();
  }

  /** The images these digests show. */
  images(digestIds: number[]): Promise<(DigestImage & { digestId: number })[]> {
    if (digestIds.length === 0) return Promise.resolve([]);
    return this.db
      .selectFrom('digestImages')
      .select(['digestId', 'ref', 'postId', 'path', 'width', 'height', 'atMs'])
      .where('digestId', 'in', digestIds)
      .orderBy('digestId')
      .orderBy('ref')
      .execute();
  }

  /** The posts these digests were written from, in order of publication. */
  async sources(digestIds: number[]): Promise<DigestSource[]> {
    if (digestIds.length === 0) return [];
    const rows = await this.selectSources()
      .select(sql<string>`left(posts.text, ${TITLE_CHARS})`.as('text'))
      .where('posts.id', 'in', (eb) =>
        eb.selectFrom('digestPosts').select('postId').where('digestId', 'in', digestIds),
      )
      .execute();
    return rows.map(toSource);
  }

  /**
   * The analyzed posts for a section's digest: those published in its 24 hours, and those of an
   * earlier digest's 24 hours that no digest was given, because their analysis (or the post
   * itself) came later. A post being analyzed again still has its last analysis.
   */
  async posts(claim: Pick<DigestClaim, 'id' | 'sectionId' | 'windowEnd'>): Promise<DigestPost[]> {
    const { id, sectionId, windowEnd } = claim;
    const since = (ms: number) => new Date(windowEnd.getTime() - ms);
    const day = sql`${DIGEST_WINDOW_MS} * interval '1 millisecond'`;
    const earlier = sql`earlier.section_id = ${sectionId} and earlier.id <> ${id}
      and earlier.window_end < ${windowEnd}`;
    const given = sql`select earlier.id from digest_posts
      join digests earlier on earlier.id = digest_posts.digest_id
      where digest_posts.post_id = posts.id and ${earlier}
      order by earlier.window_end desc limit 1`;
    const rows = await this.selectSources()
      .select(['posts.text', 'posts.summary as analysis'])
      .select(sql<number | null>`(${given})`.as('coveredIn'))
      .where('channels.sectionId', '=', sectionId)
      .where('posts.summary', 'is not', null)
      .where('posts.publishedAt', '<=', windowEnd)
      .where('posts.publishedAt', '>', since(LATE_MS))
      .where((eb) =>
        eb.or([
          eb('posts.publishedAt', '>', since(DIGEST_WINDOW_MS)),
          sql<boolean>`not exists (${given}) and exists (
            select 1 from digests earlier
            where ${earlier} and earlier.content is not null
              and posts.published_at <= earlier.window_end
              and posts.published_at > earlier.window_end - ${day})`,
        ]),
      )
      .execute();
    return rows.map(({ analysis, coveredIn, ...row }) => ({
      ...toSource(row),
      text: row.text,
      analysis: analysis!,
      coveredIn,
    }));
  }

  /** The frames in these posts' articles, and the analyzed pictures of Telegram posts. */
  async imageCandidates(postIds: number[]): Promise<ImageCandidate[]> {
    if (postIds.length === 0) return [];
    const [frames, pictures] = await Promise.all([
      this.db
        .selectFrom('postArticleSections as section')
        .innerJoin('postFrames as frame', (join) =>
          join
            .onRef('frame.postId', '=', 'section.postId')
            .onRef('frame.frameId', '=', 'section.frameId'),
        )
        .select(['section.postId', 'frame.frameId', 'width', 'height', 'frame.atMs'])
        .select(['caption', 'alt'])
        .where('section.postId', 'in', postIds)
        .orderBy('section.postId')
        .orderBy('section.position')
        .execute(),
      this.db
        .selectFrom('postMedia')
        .select(['postId', 'sourceKind', 'sourceUri', 'analysis'])
        .where('postId', 'in', postIds)
        .where('contentType', '=', 'image')
        .where('sourceKind', '=', 'telegram')
        .where('analysis', 'is not', null)
        .orderBy('postId')
        .orderBy('position')
        .execute(),
    ]);
    return [
      ...frames.map(({ postId, frameId, width, height, atMs, caption, alt }) => ({
        kind: 'frame' as const,
        postId,
        path: `/frames/${frameId}.webp`,
        width,
        height,
        atMs,
        description: [caption, alt].filter(Boolean).join(' — '),
      })),
      ...pictures.map(({ postId, sourceKind, sourceUri, analysis }) => ({
        kind: 'picture' as const,
        postId,
        source: { kind: sourceKind, uri: sourceUri },
        description: analysis!,
      })),
    ];
  }

  /** What is said in the videos of these posts. */
  async transcripts(postIds: number[]): Promise<Map<number, TranscriptSegment[]>> {
    if (postIds.length === 0) return new Map();
    const rows = await this.db
      .selectFrom('postTranscriptSegments')
      .select(['postId', 'startMs', 'endMs', 'text', 'speaker', 'videoNumber'])
      .where('postId', 'in', postIds)
      .orderBy('postId')
      .orderBy('position')
      .execute();
    return new Map(
      [...Map.groupBy(rows, (row) => row.postId)].map(([postId, segments]) => [
        postId,
        storedSegments.parse(
          segments.map(({ startMs, endMs, text, speaker, videoNumber }) => ({
            startMs,
            endMs,
            text,
            ...(speaker === null ? {} : { speaker }),
            ...(videoNumber === null ? {} : { videoNumber }),
          })),
        ),
      ]),
    );
  }

  private selectSources() {
    return this.db
      .selectFrom('posts')
      .innerJoin('channels', 'channels.id', 'posts.channelId')
      .leftJoin('postArticles', 'postArticles.postId', 'posts.id')
      .select([
        'posts.id',
        'posts.url',
        'posts.publishedAt',
        'posts.title as name',
        'channels.title as channel',
        'channels.provider',
        'postArticles.title as articleTitle',
      ])
      .orderBy('posts.publishedAt')
      .orderBy('posts.id');
  }
}
