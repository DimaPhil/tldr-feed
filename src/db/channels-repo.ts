import { type ExpressionBuilder, sql, type UpdateObject } from 'kysely';
import type {
  TranscriptionId,
  WriterFallback,
  TranscriptionFallback,
} from '../media-ingest/media-providers.js';
import type { Channel, ChannelActivity, ChannelStats, FollowMode } from '../domain/models.js';
import { database, type Sql } from './client.js';
import type { DB } from './generated.js';
import { withdrawChannel } from './showcase-hooks.js';

export interface NewChannel {
  provider: string;
  externalId: string;
  handle: string;
  title: string;
  url: string;
  sectionId: number | null;
  /** A collection has no history to page through. */
  historyExhausted?: boolean;
}

export type ChannelWithStats = Channel & ChannelStats;

/**
 * Every `Channel` column, by name: the pooler's connections keep prepared statements across
 * deploys, so a `select *` would fail once a migration adds a column.
 */
const COLUMNS = [
  'channels.id',
  'channels.provider',
  'channels.externalId',
  'channels.handle',
  'channels.title',
  'channels.url',
  'channels.sectionId',
  'channels.autoFollow',
  'channels.autoFollowSince',
  'channels.historyCursor',
  'channels.historyExhausted',
  'channels.historyReach',
  'channels.lastCheckedAt',
  'channels.lastError',
  'channels.latestMarker',
  'channels.syncedAt',
  'channels.avatarUrl',
  'channels.reposts',
  'channels.mediaProvider',
  'channels.transcription',
  'channels.writerFallback',
  'channels.transcriptionFallback',
  'channels.createdAt',
] as const;

export interface ChannelsRepoOptions {
  /** How long `listFollowed` is served from memory; a safety net for writes by other instances. */
  followedTtlMs?: number;
  now?: () => number;
  /** Called after a deletion that gave the showcase publisher entries to withdraw. */
  onShowcaseWork?: () => void;
}

const FOLLOWED_TTL_MS = 30 * 60_000;

export class ChannelsRepo {
  /**
   * Followed channels, kept current by this repo's own writes so the monitor's ticks need no
   * query while nothing changes (Neon suspends only after 5 minutes without one).
   */
  private followed: { at: number; channels: Channel[] } | null = null;
  /** Bumped by every channel write, to spot one racing a reload. */
  private writes = 0;
  private readonly followedTtlMs: number;
  private readonly now: () => number;
  private readonly onShowcaseWork: () => void;

  private readonly db;

  constructor(client: Sql, options: ChannelsRepoOptions = {}) {
    this.db = database(client);
    this.followedTtlMs = options.followedTtlMs ?? FOLLOWED_TTL_MS;
    this.now = options.now ?? Date.now;
    this.onShowcaseWork = options.onShowcaseWork ?? (() => {});
  }

  listWithStats(): Promise<ChannelWithStats[]> {
    return this.db
      .selectFrom('channels')
      .leftJoin('posts', 'posts.channelId', 'channels.id')
      .select(COLUMNS)
      .select((eb) => {
        const count = eb.fn.count('posts.id');
        return [
          eb.cast<number>(count, 'integer').as('posts'),
          eb.cast<number>(count.filterWhere('posts.status', '=', 'done'), 'integer').as('analyzed'),
          eb.cast<number>(count.filterWhere('posts.status', '=', 'failed'), 'integer').as('failed'),
          ...activityCounts(eb),
        ];
      })
      .groupBy('channels.id')
      .orderBy('channels.title')
      .execute();
  }

  /** Every channel's running, queued and held-back posts, for the rows' live badges. */
  activityAll(): Promise<(ChannelActivity & { channelId: number })[]> {
    return this.db
      .selectFrom('channels')
      .leftJoin('posts', (join) =>
        join
          .onRef('posts.channelId', '=', 'channels.id')
          .on('posts.status', 'in', ['queued', 'running']),
      )
      .select((eb) => ['channels.id as channelId', ...activityCounts(eb)])
      .groupBy('channels.id')
      .execute();
  }

  list(): Promise<Channel[]> {
    return this.db.selectFrom('channels').select(COLUMNS).orderBy('title').orderBy('id').execute();
  }

  async listFollowed(): Promise<Channel[]> {
    if (!this.followed || this.now() - this.followed.at >= this.followedTtlMs) {
      const writes = this.writes;
      const channels = await this.db
        .selectFrom('channels')
        .select(COLUMNS)
        .where('autoFollow', '=', true)
        .orderBy('id')
        .execute();
      // A write during the query may be missing from its result: reload on the next call.
      this.followed = { at: writes === this.writes ? this.now() : -Infinity, channels };
    }
    return [...this.followed.channels];
  }

  async get(id: number): Promise<Channel | null> {
    const row = await this.db
      .selectFrom('channels')
      .select(COLUMNS)
      .where('id', '=', id)
      .executeTakeFirst();
    return row ?? null;
  }

  async findByExternalId(provider: string, externalId: string): Promise<Channel | null> {
    const row = await this.db
      .selectFrom('channels')
      .select(COLUMNS)
      .where('provider', '=', provider)
      .where('externalId', '=', externalId)
      .executeTakeFirst();
    return row ?? null;
  }

  /** History paging starts at the newest page until `setHistoryCursor` moves it on. */
  async create(channel: NewChannel): Promise<Channel> {
    const row = await this.db
      .insertInto('channels')
      .values(channel)
      .returning(COLUMNS)
      .executeTakeFirstOrThrow();
    this.replaceFollowed(row.id, row);
    return row;
  }

  private async update(id: number, values: UpdateObject<DB, 'channels'>): Promise<Channel | null> {
    const row = await this.db
      .updateTable('channels')
      .set(values)
      .where('id', '=', id)
      .returning(COLUMNS)
      .executeTakeFirst();
    this.replaceFollowed(id, row ?? null);
    return row ?? null;
  }

  /** The source reports the channel under a new name (e.g. a renamed X account). */
  setIdentity(
    id: number,
    identity: { handle: string; title: string; url: string },
  ): Promise<Channel | null> {
    const { handle, title, url } = identity;
    return this.update(id, { handle, title, url });
  }

  /** Analysis starts with posts published from now on; choosing it again keeps its start. */
  setFollowMode(id: number, mode: FollowMode): Promise<Channel | null> {
    return this.update(id, {
      autoFollow: mode !== 'off',
      autoFollowSince:
        mode === 'analyze' ? (eb) => eb.fn.coalesce('autoFollowSince', sql<Date>`now()`) : null,
    });
  }

  setSection(id: number, sectionId: number | null): Promise<Channel | null> {
    return this.update(id, { sectionId });
  }

  setOption(id: number, key: 'reposts', value: boolean): Promise<Channel | null> {
    return this.update(id, { [key]: value });
  }

  /** Null follows the global media provider. */
  setMediaProvider(id: number, provider: string | null): Promise<Channel | null> {
    return this.update(id, { mediaProvider: provider });
  }

  setWriterFallback(id: number, writerFallback: WriterFallback | null): Promise<Channel | null> {
    return this.update(id, { writerFallback });
  }

  setTranscriptionFallback(
    id: number,
    transcriptionFallback: TranscriptionFallback | null,
  ): Promise<Channel | null> {
    return this.update(id, { transcriptionFallback });
  }

  setTranscription(id: number, transcription: TranscriptionId | null): Promise<Channel | null> {
    return this.update(id, { transcription });
  }

  async listWithoutAvatar(providers: string[]): Promise<Channel[]> {
    if (!providers.length) return [];
    return this.db
      .selectFrom('channels')
      .select(COLUMNS)
      .where('avatarUrl', 'is', null)
      .where('provider', 'in', providers)
      .orderBy('id')
      .execute();
  }

  async saveAvatars(avatars: { id: number; url: string }[]): Promise<void> {
    if (!avatars.length) return;
    const urls = new Map(avatars.map(({ id, url }) => [id, url]));
    const ids = [...urls.keys()];
    const entries = ids.map((id) => sql`when ${id}::int then ${urls.get(id)}::text`);
    await this.db
      .updateTable('channels')
      .set({ avatarUrl: sql<string>`case id ${sql.join(entries, sql` `)} end` })
      .where('id', 'in', ids)
      .execute();
    this.patchFollowed(ids, (channel) => ({ avatarUrl: urls.get(channel.id)! }));
  }

  async setHistoryCursor(
    id: number,
    cursor: string | null,
    reach: Date | null = null,
  ): Promise<void> {
    const values = {
      historyCursor: cursor,
      historyExhausted: cursor === null,
      historyReach: reach,
    };
    await this.db.updateTable('channels').set(values).where('id', '=', id).execute();
    this.patchFollowed([id], values);
  }

  async markChecked(id: number, error: string | null): Promise<void> {
    await this.db
      .updateTable('channels')
      .set({ lastCheckedAt: sql<Date>`now()`, lastError: error })
      .where('id', '=', id)
      .execute();
    this.patchFollowed([id], { lastCheckedAt: new Date(this.now()), lastError: error });
  }

  /**
   * A full sync succeeded; a `null` marker keeps the previous one. `warning` (e.g. posts had to
   * be skipped) is shown like an error until the next sync.
   */
  async markSynced(
    id: number,
    marker: string | null,
    warning: string | null = null,
  ): Promise<void> {
    await this.db
      .updateTable('channels')
      .set({
        lastCheckedAt: sql<Date>`now()`,
        lastError: warning,
        syncedAt: sql<Date>`now()`,
        latestMarker: marker ?? undefined,
      })
      .where('id', '=', id)
      .execute();
    const now = new Date(this.now());
    this.patchFollowed([id], (channel) => ({
      lastCheckedAt: now,
      lastError: warning,
      syncedAt: now,
      latestMarker: marker ?? channel.latestMarker,
    }));
  }

  /**
   * Cheap checks found nothing new for these channels. A recorded error stays: only a sync that
   * actually succeeds clears it.
   */
  async markCheckedMany(ids: number[]): Promise<void> {
    if (ids.length === 0) return;
    await this.db
      .updateTable('channels')
      .set({ lastCheckedAt: sql<Date>`now()` })
      .where('id', 'in', ids)
      .execute();
    this.patchFollowed(ids, { lastCheckedAt: new Date(this.now()) });
  }

  /**
   * Deletes a channel with its posts. What its posts published on showcases is withdrawn: the
   * entries are marked before the posts go (see `withdrawChannel`), and the publisher takes them
   * down from the public app. The posts are locked first, lowest id first: a finished analysis
   * and a category change lock a post before its entries, and the other way round deadlocks.
   */
  async delete(id: number): Promise<void> {
    const marked = await this.db.transaction().execute(async (tx) => {
      await sql`select id from posts where channel_id = ${id} order by id for update`.execute(tx);
      const entries = await withdrawChannel(tx, id);
      await tx.deleteFrom('channels').where('id', '=', id).execute();
      return entries;
    });
    this.replaceFollowed(id, null);
    if (marked > 0) this.onShowcaseWork();
  }

  /** Puts a written row into the followed cache, or drops it when deleted or no longer followed. */
  private replaceFollowed(id: number, row: Channel | null): void {
    this.writes++;
    if (!this.followed) return;
    const channels = this.followed.channels.filter((channel) => channel.id !== id);
    if (row?.autoFollow) channels.push(row);
    this.followed.channels = channels.toSorted((a, b) => a.id - b.id);
  }

  /** Mirrors a column update on cached followed channels (database `now()` ≈ local clock). */
  private patchFollowed(
    ids: number[],
    patch: Partial<Channel> | ((channel: Channel) => Partial<Channel>),
  ): void {
    this.writes++;
    if (!this.followed) return;
    const wanted = new Set(ids);
    this.followed.channels = this.followed.channels.map((channel) =>
      wanted.has(channel.id)
        ? { ...channel, ...(typeof patch === 'function' ? patch(channel) : patch) }
        : channel,
    );
  }
}

/** Counts of running, queued and held-back (`retry_at` set) posts among the joined `posts`. */
function activityCounts(eb: ExpressionBuilder<DB, 'posts'>) {
  const count = eb.fn.count('posts.id');
  return [
    eb.cast<number>(count.filterWhere('posts.status', '=', 'running'), 'integer').as('running'),
    eb.cast<number>(count.filterWhere('posts.status', '=', 'queued'), 'integer').as('queued'),
    eb
      .cast<number>(
        count.filterWhere((inner) =>
          inner.and([inner('posts.status', '=', 'queued'), inner('posts.retryAt', 'is not', null)]),
        ),
        'integer',
      )
      .as('retrying'),
  ] as const;
}
