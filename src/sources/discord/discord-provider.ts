import { CONTENT_TYPES } from '../../domain/content-type.js';
import { type MediaSource, type Post, mediaKey } from '../../domain/models.js';
import { UserError } from '../../lib/errors.js';
import { fetchJson } from '../../lib/http.js';
import { RequestGate } from '../../lib/request-gate.js';
import type { SettingsReader } from '../../settings/settings-store.js';
import type { ChannelRef, PostPage, ResolvedChannel, SourceProvider } from '../source-provider.js';
import {
  type DiscordMessage,
  discordChannelId,
  discordMedia,
  discordPosts,
} from './discord-mapper.js';

const API = 'https://discord.com/api/v10';

interface DiscordChannel {
  id: string;
  name?: string;
  guild_id?: string;
  last_message_id?: string | null;
}

/** Server id from a stored link: discord.com/channels/<guild>/<channel>. */
function guildOf(channel: ChannelRef): string | null {
  return /\/channels\/(\d+)\//.exec(channel.url)?.[1] ?? null;
}

/** Text channels readable by a bot token. */
export class DiscordProvider implements SourceProvider {
  readonly id = 'discord';
  readonly label = 'Discord';
  readonly contentTypes = CONTENT_TYPES;
  readonly inputHint = 'discord.com/channels/… link or channel id';
  private readonly gate = new RequestGate('Discord');

  constructor(
    private readonly settings: SettingsReader,
    private readonly api = API,
  ) {}

  async resolve(input: string): Promise<ResolvedChannel> {
    const id = discordChannelId(input);
    if (!id) throw new UserError('Paste a channel link or id');
    const channel = await this.get<DiscordChannel>(`/channels/${id}`);
    return {
      externalId: channel.id,
      handle: channel.id,
      title: channel.name ? `#${channel.name}` : channel.id,
      url: `https://discord.com/channels/${channel.guild_id ?? '@me'}/${channel.id}`,
    };
  }

  async fetchPage(channel: ChannelRef, cursor: string | null, limit: number): Promise<PostPage> {
    const size = Math.min(limit, 100);
    const params = new URLSearchParams({ limit: String(size) });
    if (cursor) params.set('before', cursor);
    const messages = await this.get<DiscordMessage[]>(
      `/channels/${channel.externalId}/messages?${params}`,
    );
    return {
      posts: discordPosts(messages, channel.url),
      nextCursor: messages.length === size ? (messages.at(-1)?.id ?? null) : null,
    };
  }

  /** Discord CDN links are signed and expire, so they are re-read before analysis. */
  async refreshMedia(channel: ChannelRef, post: Post): Promise<Map<string, MediaSource>> {
    const message = await this.get<DiscordMessage>(
      `/channels/${channel.externalId}/messages/${post.externalId}`,
    );
    return new Map(discordMedia(message).map(({ source }) => [mediaKey(source), source]));
  }

  /** Channels have no picture of their own; the server icon identifies them. */
  async avatarUrl(channel: ChannelRef): Promise<string | null> {
    const guildId = guildOf(channel);
    if (!guildId) return null;
    const guild = await this.get<{ icon: string | null }>(`/guilds/${guildId}`);
    return guild.icon
      ? `https://cdn.discordapp.com/icons/${guildId}/${guild.icon}.png?size=64`
      : null;
  }

  /**
   * One call per server: its channel list carries every channel's newest message id. Channels of a
   * server whose call failed are left out.
   */
  async latestMarkers(channels: ChannelRef[]): Promise<Map<string, string | null>> {
    const markers = new Map<string, string | null>();
    const byGuild = Map.groupBy(channels, (channel) => guildOf(channel));
    for (const [guildId, members] of byGuild) {
      if (!guildId) continue;
      const listed = await this.get<DiscordChannel[]>(`/guilds/${guildId}/channels`).catch(
        () => null,
      );
      if (!listed) continue;
      const latest = new Map(listed.map((channel) => [channel.id, channel.last_message_id]));
      for (const { externalId } of members) markers.set(externalId, latest.get(externalId) ?? null);
    }
    return markers;
  }

  private async get<T>(path: string): Promise<T> {
    const token = await this.settings.require('discord_bot_token', 'Discord bot token');
    const headers = { authorization: `Bot ${token}` };
    return this.gate.run(() => fetchJson<T>(`${this.api}${path}`, { service: this.id, headers }));
  }
}
