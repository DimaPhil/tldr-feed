import type { Channel, ChannelStats } from '../domain/models.js';
import type { Image } from '../lib/http.js';
import type { Sql } from './client.js';

export interface NewChannel {
  provider: string;
  externalId: string;
  handle: string;
  title: string;
  url: string;
  historyCursor: string | null;
  sectionId: number | null;
}

export type ChannelWithStats = Channel & ChannelStats;

export class ChannelsRepo {
  constructor(private readonly sql: Sql) {}

  listWithStats(): Promise<ChannelWithStats[]> {
    return this.sql<ChannelWithStats[]>`
      select c.*,
        (select count(*)::int from posts p where p.channel_id = c.id) as posts,
        (select count(*)::int from posts p where p.channel_id = c.id and p.status = 'done') as analyzed
      from channels c order by c.title`;
  }

  listFollowed(): Promise<Channel[]> {
    return this.sql<Channel[]>`select * from channels where auto_follow order by id`;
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

  async create(channel: NewChannel): Promise<Channel> {
    const [row] = await this.sql<Channel[]>`
      insert into channels (
        provider, external_id, handle, title, url, history_cursor, history_exhausted, section_id)
      values (${channel.provider}, ${channel.externalId}, ${channel.handle}, ${channel.title},
              ${channel.url}, ${channel.historyCursor}, ${channel.historyCursor === null},
              ${channel.sectionId})
      returning *`;
    return row!;
  }

  async setAutoFollow(id: number, enabled: boolean): Promise<Channel | null> {
    const [row] = await this.sql<Channel[]>`
      update channels set auto_follow = ${enabled},
        auto_follow_since = case when ${enabled} then coalesce(auto_follow_since, now()) else null end
      where id = ${id} returning *`;
    return row ?? null;
  }

  async setSection(id: number, sectionId: number | null): Promise<Channel | null> {
    const [row] = await this.sql<Channel[]>`
      update channels set section_id = ${sectionId} where id = ${id} returning *`;
    return row ?? null;
  }

  /** Sets one option, keeping the others (including ones the code no longer declares). */
  async setOption(id: number, key: string, value: boolean): Promise<Channel | null> {
    const [row] = await this.sql<Channel[]>`
      update channels set options = options || jsonb_build_object(${key}::text, ${value}::boolean)
      where id = ${id} returning *`;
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
  }

  async markChecked(id: number, error: string | null): Promise<void> {
    await this.sql`update channels set last_checked_at = now(), last_error = ${error} where id = ${id}`;
  }

  /** A full sync succeeded; a `null` marker keeps the previous one. */
  async markSynced(id: number, marker: string | null): Promise<void> {
    await this.sql`
      update channels set last_checked_at = now(), last_error = null, synced_at = now(),
        latest_marker = coalesce(${marker}, latest_marker)
      where id = ${id}`;
  }

  /** Cheap checks found nothing new for these channels. */
  async markCheckedMany(ids: number[]): Promise<void> {
    if (ids.length === 0) return;
    await this.sql`
      update channels set last_checked_at = now(), last_error = null where id = any(${ids})`;
  }

  async delete(id: number): Promise<void> {
    await this.sql`delete from channels where id = ${id}`;
  }
}
