import type { Channel, ChannelStats } from '../domain/models.js';
import type { Image } from '../lib/http.js';
import type { Sql } from './client.js';

export interface NewChannel {
  provider: string;
  externalId: string;
  handle: string;
  title: string;
  url: string;
  sectionId: number | null;
}

export type ChannelWithStats = Channel & ChannelStats;

export interface ChannelsRepoOptions {
  /** How long `listFollowed` is served from memory; a safety net for writes by other instances. */
  followedTtlMs?: number;
  now?: () => number;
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

  constructor(
    private readonly sql: Sql,
    options: ChannelsRepoOptions = {},
  ) {
    this.followedTtlMs = options.followedTtlMs ?? FOLLOWED_TTL_MS;
    this.now = options.now ?? Date.now;
  }

  listWithStats(): Promise<ChannelWithStats[]> {
    return this.sql<ChannelWithStats[]>`
      select c.*, coalesce(s.posts, 0) as posts, coalesce(s.analyzed, 0) as analyzed,
        coalesce(s.failed, 0) as failed
      from channels c
      left join (
        select channel_id, count(*)::int as posts,
          (count(*) filter (where status = 'done'))::int as analyzed,
          (count(*) filter (where status = 'failed'))::int as failed
        from posts group by channel_id
      ) s on s.channel_id = c.id
      order by c.title`;
  }

  list(): Promise<Channel[]> {
    return this.sql<Channel[]>`select * from channels order by title, id`;
  }

  async listFollowed(): Promise<Channel[]> {
    if (!this.followed || this.now() - this.followed.at >= this.followedTtlMs) {
      const writes = this.writes;
      const channels = await this.sql<Channel[]>`
        select * from channels where auto_follow order by id`;
      // A write during the query may be missing from its result: reload on the next call.
      this.followed = { at: writes === this.writes ? this.now() : -Infinity, channels };
    }
    return [...this.followed.channels];
  }

  async get(id: number): Promise<Channel | null> {
    const [row] = await this.sql<Channel[]>`select * from channels where id = ${id}`;
    return row ?? null;
  }

  async findByExternalId(provider: string, externalId: string): Promise<Channel | null> {
    const [row] = await this.sql<Channel[]>`
      select * from channels where provider = ${provider} and external_id = ${externalId}`;
    return row ?? null;
  }

  /** History paging starts at the newest page until `setHistoryCursor` moves it on. */
  async create(channel: NewChannel): Promise<Channel> {
    const [row] = await this.sql<Channel[]>`
      insert into channels (provider, external_id, handle, title, url, section_id)
      values (${channel.provider}, ${channel.externalId}, ${channel.handle}, ${channel.title},
              ${channel.url}, ${channel.sectionId})
      returning *`;
    this.replaceFollowed(row!.id, row!);
    return row!;
  }

  /** The source reports the channel under a new name (e.g. a renamed X account). */
  async setIdentity(
    id: number,
    identity: { handle: string; title: string; url: string },
  ): Promise<Channel | null> {
    const [row] = await this.sql<Channel[]>`
      update channels set handle = ${identity.handle}, title = ${identity.title},
        url = ${identity.url}
      where id = ${id} returning *`;
    this.replaceFollowed(id, row ?? null);
    return row ?? null;
  }

  async setAutoFollow(id: number, enabled: boolean): Promise<Channel | null> {
    const [row] = await this.sql<Channel[]>`
      update channels set auto_follow = ${enabled},
        auto_follow_since = case when ${enabled} then coalesce(auto_follow_since, now()) else null end
      where id = ${id} returning *`;
    this.replaceFollowed(id, row ?? null);
    return row ?? null;
  }

  async setSection(id: number, sectionId: number | null): Promise<Channel | null> {
    const [row] = await this.sql<Channel[]>`
      update channels set section_id = ${sectionId} where id = ${id} returning *`;
    this.replaceFollowed(id, row ?? null);
    return row ?? null;
  }

  /** Sets one option, keeping the others (including ones the code no longer declares). */
  async setOption(id: number, key: string, value: boolean): Promise<Channel | null> {
    const [row] = await this.sql<Channel[]>`
      update channels set options = options || jsonb_build_object(${key}::text, ${value}::boolean)
      where id = ${id} returning *`;
    this.replaceFollowed(id, row ?? null);
    return row ?? null;
  }

  /** Null follows the global media provider. */
  async setMediaProvider(id: number, provider: string | null): Promise<Channel | null> {
    const [row] = await this.sql<Channel[]>`
      update channels set media_provider = ${provider} where id = ${id} returning *`;
    this.replaceFollowed(id, row ?? null);
    return row ?? null;
  }

  listWithoutAvatar(): Promise<Channel[]> {
    return this.sql<Channel[]>`select * from channels where avatar_updated_at is null order by id`;
  }

  async saveAvatar(id: number, avatar: Image): Promise<void> {
    await this.sql.begin(async (tx) => {
      await tx`
        insert into channel_avatars (channel_id, content_type, data)
        values (${id}, ${avatar.contentType}, ${Buffer.from(avatar.data)})
        on conflict (channel_id) do update
          set content_type = excluded.content_type, data = excluded.data`;
      await tx`update channels set avatar_updated_at = now() where id = ${id}`;
    });
    this.patchFollowed([id], { avatarUpdatedAt: new Date(this.now()) });
  }

  async getAvatar(id: number): Promise<Image | null> {
    const [row] = await this.sql<{ contentType: string; data: Buffer }[]>`
      select content_type, data from channel_avatars where channel_id = ${id}`;
    return row ? { contentType: row.contentType, data: new Uint8Array(row.data) } : null;
  }

  async setHistoryCursor(id: number, cursor: string | null): Promise<void> {
    await this.sql`
      update channels set history_cursor = ${cursor}, history_exhausted = ${cursor === null}
      where id = ${id}`;
    this.patchFollowed([id], { historyCursor: cursor, historyExhausted: cursor === null });
  }

  async markChecked(id: number, error: string | null): Promise<void> {
    await this.sql`update channels set last_checked_at = now(), last_error = ${error} where id = ${id}`;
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
    await this.sql`
      update channels set last_checked_at = now(), last_error = ${warning}, synced_at = now(),
        latest_marker = coalesce(${marker}, latest_marker)
      where id = ${id}`;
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
    await this.sql`update channels set last_checked_at = now() where id = any(${ids})`;
    this.patchFollowed(ids, { lastCheckedAt: new Date(this.now()) });
  }

  async delete(id: number): Promise<void> {
    await this.sql`delete from channels where id = ${id}`;
    this.replaceFollowed(id, null);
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
