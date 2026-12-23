import type { ChannelTopic, MediaSource } from '../../domain/models.js';
import { CONTENT_TYPES } from '../../domain/content-type.js';
import { UserError } from '../../lib/errors.js';
import {
  AVATAR_TIMEOUT_MS,
  type Image,
  fetchImage,
  fetchJson,
  httpError,
  joinUrl,
} from '../../lib/http.js';
import { logEvent } from '../../lib/log.js';
import { RequestGate } from '../../lib/request-gate.js';
import { readEventStream } from '../../lib/sse.js';
import type { SettingsReader } from '../../settings/settings-store.js';
import type {
  ChannelRef,
  Picture,
  PostPage,
  ResolvedChannel,
  SourceProvider,
} from '../source-provider.js';
import { type TelegramMessage, telegramPosts } from './telegram-mapper.js';

interface Envelope<T> {
  data: T;
  meta: { total?: number; next_before_id?: number | null };
}

interface ChatLatest {
  chat_id: string;
  member: boolean;
  top_message_id: number | null;
}

interface TelegramMedia {
  media_id: string;
  mime_type: string | null;
  width: number | null;
  height: number | null;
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
  readonly videoArticles = true;
  readonly contentTypes = CONTENT_TYPES;
  readonly inputHint = '@channel or t.me/channel';

  /**
   * A flood wait is Telegram pausing the whole account; the proxy's own hourly budgets (joins,
   * username lookups) stop only their operation.
   */
  private readonly gate = new RequestGate(
    'Telegram',
    (error) => error.problem?.endsWith('/local-rate-limit') ?? false,
  );

  private readonly directories = new Map<
    string,
    { expires: number; topics: ChannelTopic[] | null }
  >();

  constructor(private readonly settings: SettingsReader) {}

  async resolve(input: string): Promise<ResolvedChannel> {
    const { data } = await this.get<{ peer: Peer }>(
      `/resolve?value=${encodeURIComponent(peerValue(input))}`,
      'resolve',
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

  /** Null distinguishes a plain chat from a forum with no visible topics. */
  async topics(chatId: string): Promise<ChannelTopic[] | null> {
    const cached = this.directories.get(chatId);
    if (cached && cached.expires > Date.now()) return cached.topics;
    const path = `/chats/${encodeURIComponent(chatId)}`;
    const { data: chat } = await this.get<{ forum: boolean }>(path);
    if (typeof chat.forum !== 'boolean')
      throw new UserError('Update Telegram Proxy to a version with forum support');
    const topics = chat.forum ? await this.listTopics(path) : null;
    for (const [id, entry] of this.directories)
      if (entry.expires <= Date.now()) this.directories.delete(id);
    this.directories.set(chatId, { topics, expires: Date.now() + (topics ? 30_000 : 15 * 60_000) });
    return topics;
  }

  private async listTopics(path: string) {
    const topics = new Map<number, ChannelTopic>();
    const seen = new Set<number>();
    for (let page = 1; ; page++) {
      const { data, meta } = await this.get<{ id: string; title: string; hidden: boolean }[]>(
        `${path}/topics?page=${page}&page_size=20`,
      );
      for (const topic of data) {
        const id = Number(topic.id);
        if (!Number.isInteger(id) || id < 1 || id > 2147483647 || seen.has(id))
          throw new UserError('Invalid or repeated Telegram topic');
        seen.add(id);
        if (!topic.hidden) topics.set(id, { id, title: topic.title });
      }
      if (seen.size === meta.total) return [...topics.values()];
      if (meta.total === undefined || data.length < 20 || seen.size > meta.total)
        throw new UserError('Incomplete Telegram topic directory');
    }
  }

  async fetchPage(channel: ChannelRef, cursor: string | null, limit: number): Promise<PostPage> {
    const params = new URLSearchParams({ page_size: String(limit), include_raw: 'true' });
    if (cursor) params.set('before_id', cursor);
    const path = `/chats/${encodeURIComponent(channel.externalId)}/messages`;
    const { data, meta } = await this.get<TelegramMessage[]>(`${path}?${params}`);
    let nextCursor = data.length && meta.next_before_id ? String(meta.next_before_id) : null;
    // Telegram albums have at most ten items. Finish a split album before its
    // caption and attachments can be analyzed, leaving unrelated older posts for the next page.
    const album = data.at(-1)?.grouped_id;
    if (album && nextCursor) {
      const older = await this.get<TelegramMessage[]>(
        `${path}?page_size=10&include_raw=true&before_id=${nextCursor}`,
      );
      for (const message of older.data) {
        if (message.grouped_id !== album) break;
        data.push(message);
        nextCursor = message.id;
      }
      if (!older.meta.next_before_id && older.data.every((message) => message.grouped_id === album))
        nextCursor = null;
    }
    // A new topic can appear before the negative chat cache expires.
    const cached = this.directories.get(channel.externalId);
    if (cached?.topics === null && data.some((m) => m.telegram_raw?.reply_to?.forum_topic))
      this.directories.delete(channel.externalId);
    const topics = await this.topics(channel.externalId);
    return {
      topics: topics ?? [],
      posts: telegramPosts(data, {
        chatId: channel.externalId,
        url: channel.url,
        forum: topics !== null,
      }),
      nextCursor,
    };
  }

  /** The proxy is private, so the browser never gets a link to it. */
  async avatarImage(channel: ChannelRef): Promise<Image | null> {
    const { url, headers } = await this.request(
      `/chats/${encodeURIComponent(channel.externalId)}/photo`,
    );
    return this.gate.run(
      () => fetchImage(url, { service: this.id, headers, timeoutMs: AVATAR_TIMEOUT_MS }),
      'read',
    );
  }

  async postPicture(source: MediaSource): Promise<Picture | null> {
    const match = /^tg:\/\/chat\/(-?\d+)\/(\d+)$/.exec(source.uri);
    if (!match) return null;
    const path = `/chats/${match[1]}/messages/${match[2]}/media`;
    const { data } = await this.get<TelegramMedia[]>(path);
    const photo = data.find((item) => item.mime_type === 'image/jpeg' && item.width && item.height);
    if (!photo) return null;
    const { url, headers } = await this.request(`${path}/${encodeURIComponent(photo.media_id)}`);
    const image = await this.gate.run(() => fetchImage(url, { service: this.id, headers }), 'read');
    return image && { ...image, width: photo.width!, height: photo.height! };
  }

  /** One proxy call per 100 channels; only joined channels report their newest message. */
  async latestMarkers(channels: ChannelRef[]): Promise<Map<string, string | null>> {
    const ids = channels.map((channel) => channel.externalId);
    const markers = new Map<string, string | null>(ids.map((id) => [id, null]));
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
    const join = () => fetchJson(url, { service: this.id, method: 'POST', headers });
    await this.gate.run(join, 'join');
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
    const response = await this.gate.run(async () => {
      const opened = await fetch(url, {
        headers: { ...headers, accept: 'text/event-stream' },
        signal,
      });
      if (!opened.ok) throw await httpError(opened);
      return opened;
    }, 'stream');
    await readEventStream(response, idleMs, ({ event, data }) => {
      // The proxy names why it ended a stream (overflow, telegram-disconnected, …); the caller
      // reconnects and the next tick's batched check re-syncs whatever was missed.
      if (event === 'closed') logEvent('info', 'telegram.stream_closed');
      if (event !== 'message') return;
      let message: { chat_id?: unknown; message_id?: unknown };
      try {
        message = JSON.parse(data) as typeof message;
      } catch {
        logEvent('warn', 'telegram.malformed_push');
        return;
      }
      if (typeof message.chat_id !== 'string') return;
      onPost(
        message.chat_id,
        typeof message.message_id === 'number' ? String(message.message_id) : null,
      );
    });
  }

  private async get<T>(path: string, operation = 'read'): Promise<Envelope<T>> {
    const { url, headers } = await this.request(path);
    return this.gate.run(
      () => fetchJson<Envelope<T>>(url, { service: this.id, headers }),
      operation,
    );
  }

  private async request(path: string) {
    const base = await this.settings.require('telegram_proxy_url', 'Telegram proxy URL');
    const token = await this.settings.get('telegram_proxy_token');
    const headers: Record<string, string> = token ? { authorization: `Bearer ${token}` } : {};
    return { url: joinUrl(base, path), headers };
  }
}

const USERNAME = /^@?([a-z]\w{3,31})$/i;
const PUBLIC_LINK =
  /^(?:https?:\/\/)?(?:t|telegram)\.me\/(?:s\/)?([a-z]\w{3,31})(?:\/\d+){0,2}\/?$/i;
const PRIVATE_LINK = /^(?:https?:\/\/)?(?:t|telegram)\.me\/c\/(\d+)(?:\/\d+){0,2}\/?$/i;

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
