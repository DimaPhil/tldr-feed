import type { Channel, ChannelStats } from '../domain/models.js';
import type { Sql } from './client.js';

export interface NewChannel {
  provider: string;
  externalId: string;
  handle: string;
  title: string;
  url: string;
  historyCursor: string | null;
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
      insert into channels (provider, external_id, handle, title, url, history_cursor, history_exhausted)
      values (${channel.provider}, ${channel.externalId}, ${channel.handle}, ${channel.title},
              ${channel.url}, ${channel.historyCursor}, ${channel.historyCursor === null})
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

  async setHistoryCursor(id: number, cursor: string | null): Promise<void> {
    await this.sql`
      update channels set history_cursor = ${cursor}, history_exhausted = ${cursor === null}
      where id = ${id}`;
  }

  async markChecked(id: number, error: string | null): Promise<void> {
    await this.sql`update channels set last_checked_at = now(), last_error = ${error} where id = ${id}`;
  }

  async delete(id: number): Promise<void> {
    await this.sql`delete from channels where id = ${id}`;
  }
}
