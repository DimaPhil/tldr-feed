import { CONTENT_TYPES } from '../../domain/content-type.js';
import { UserError } from '../../lib/errors.js';
import { HttpError, type Image, fetchImage, fetchJson, joinUrl } from '../../lib/http.js';
import { readEventStream } from '../../lib/sse.js';
import type { SettingsReader } from '../../settings/settings-store.js';
import type { ChannelRef, PostPage, ResolvedChannel, SourceProvider } from '../source-provider.js';
import { type TelegramMessage, telegramPosts } from './telegram-mapper.js';

interface Envelope<T> {
  data: T;
  meta: { next_before_id?: number | null };
}

interface ChatLatest {
  chat_id: string;
  member: boolean;
  top_message_id: number | null;
}

/** `chats_latest` answers up to this many chats in one call. */
const LATEST_BATCH = 100;

interface Peer {
  id: string;
  display_name: string;
  username: string | null;
}

/** Reads public/joined channels through the Telegram Proxy API. */
export class TelegramProvider implements SourceProvider {
  readonly id = 'telegram';
  readonly label = 'Telegram';
  readonly contentTypes = CONTENT_TYPES;
  readonly inputHint = '@channel or t.me/channel';

  constructor(private readonly settings: SettingsReader) {}

  async resolve(input: string): Promise<ResolvedChannel> {
    const { data } = await this.get<{ peer: Peer }>(
      `/resolve?value=${encodeURIComponent(peerValue(input))}`,
    );
    const peer = data.peer;
    return {
      externalId: peer.id,
      handle: peer.username ? `@${peer.username}` : peer.id,
      title: peer.display_name || peer.username || peer.id,
      url: peer.username
        ? `https://t.me/${peer.username}`
        : `https://t.me/c/${peer.id.replace(/^-100/, '')}`,
    };
  }

  async fetchPage(channel: ChannelRef, cursor: string | null, limit: number): Promise<PostPage> {
    const params = new URLSearchParams({ page_size: String(limit), include_raw: 'true' });
    if (cursor) params.set('before_id', cursor);
    const { data, meta } = await this.get<TelegramMessage[]>(
      `/chats/${encodeURIComponent(channel.externalId)}/messages?${params}`,
    );
    return {
      posts: telegramPosts(data, { chatId: channel.externalId, url: channel.url }),
      nextCursor: data.length > 0 && meta.next_before_id ? String(meta.next_before_id) : null,
    };
  }

  async avatar(channel: ChannelRef): Promise<Image | null> {
    const { url, headers } = await this.request(
      `/chats/${encodeURIComponent(channel.externalId)}/photo`,
    );
    return fetchImage(url, { headers });
  }

  /** One proxy call per 100 channels; only joined channels report their newest message. */
  async latestMarkers(channels: ChannelRef[]): Promise<Map<string, string | null>> {
    const markers = new Map<string, string | null>();
    const ids = channels.map((channel) => channel.externalId);
    for (let i = 0; i < ids.length; i += LATEST_BATCH) {
      const batch = ids.slice(i, i + LATEST_BATCH);
      const { data } = await this.get<ChatLatest[]>(
        `/chats/latest?chat_ids=${encodeURIComponent(batch.join(','))}`,
      );
      for (const chat of data)
        markers.set(
          chat.chat_id,
          chat.member && chat.top_message_id !== null ? String(chat.top_message_id) : null,
        );
    }
    return markers;
  }

  /** Joins (muted, archived) so the channel shows up in batched checks and pushes updates. */
  async subscribe(channel: ChannelRef): Promise<void> {
    const { url, headers } = await this.request(
      `/chats/${encodeURIComponent(channel.externalId)}/join`,
    );
    await fetchJson(url, { method: 'POST', headers });
  }

  /** New-message notifications for joined channels, streamed by the proxy. */
  async watch(
    channels: ChannelRef[],
    onPost: (externalId: string, marker: string | null) => void,
    signal: AbortSignal,
    idleMs: number,
  ): Promise<void> {
    const ids = channels.map((channel) => channel.externalId).join(',');
    const { url, headers } = await this.request(
      `/updates/stream?chat_ids=${encodeURIComponent(ids)}`,
    );
    const response = await fetch(url, {
      headers: { ...headers, accept: 'text/event-stream' },
      signal,
    });
    if (!response.ok)
      throw new HttpError(response.status, `${response.status} ${response.statusText}`);
    await readEventStream(response, idleMs, ({ event, data }) => {
      // The proxy names why it ended a stream (overflow, telegram-disconnected, …); the caller
      // reconnects and the next tick's batched check re-syncs whatever was missed.
      if (event === 'closed') console.info(`telegram: push stream closed: ${data.slice(0, 200)}`);
      if (event !== 'message') return;
      let message: { chat_id?: unknown; message_id?: unknown };
      try {
        message = JSON.parse(data) as typeof message;
      } catch {
        console.warn(`telegram: ignored malformed push: ${data.slice(0, 200)}`);
        return;
      }
      if (typeof message.chat_id !== 'string') return;
      onPost(
        message.chat_id,
        typeof message.message_id === 'number' ? String(message.message_id) : null,
      );
    });
  }

  private async get<T>(path: string): Promise<Envelope<T>> {
    const { url, headers } = await this.request(path);
    return fetchJson(url, { headers });
  }

  private async request(path: string) {
    const base = await this.settings.require('telegram_proxy_url', 'Telegram proxy URL');
    const token = await this.settings.get('telegram_proxy_token');
    const headers: Record<string, string> = token ? { authorization: `Bearer ${token}` } : {};
    return { url: joinUrl(base, path), headers };
  }
}

const USERNAME = /^@?([a-z]\w{3,31})$/i;
const PUBLIC_LINK = /^(?:https?:\/\/)?(?:t|telegram)\.me\/(?:s\/)?([a-z]\w{3,31})(?:\/\d+)?\/?$/i;
const PRIVATE_LINK = /^(?:https?:\/\/)?(?:t|telegram)\.me\/c\/(\d+)(?:\/\d+)?\/?$/i;

/** Accepts `@name`, `name`, `t.me/name`, `t.me/s/name`, `t.me/c/<id>`, post links and numeric ids. */
export function peerValue(input: string): string {
  const value = input.trim();
  if (/^-?\d+$/.test(value)) return value;
  const privateId = PRIVATE_LINK.exec(value)?.[1];
  if (privateId) return `-100${privateId}`;
  const name = PUBLIC_LINK.exec(value)?.[1] ?? USERNAME.exec(value)?.[1];
  if (!name) throw new UserError('Enter @username, a t.me link or a chat id');
  return `@${name}`;
}
