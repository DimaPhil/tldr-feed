import { mediaTypeFromMime } from '../../domain/content-type.js';
import type { FetchedMedia, FetchedPost } from '../../domain/models.js';
import { extractUrls, uniqueStrings } from '../../lib/links.js';

interface RawMedia {
  _?: string;
  document?: { mime_type?: string | null } | null;
  webpage?: { url?: string | null } | null;
}

export interface TelegramMessage {
  id: string;
  date: string | null;
  text: string | null;
  grouped_id: string | null;
  telegram_raw?: {
    reply_to?: {
      forum_topic?: boolean;
      reply_to_top_id?: number | null;
      reply_to_msg_id?: number | null;
    } | null;
    media?: RawMedia | null;
    entities?: { _?: string; url?: string | null }[] | null;
  };
}

/** Where a page of messages came from: the marked chat id (`-100…`) and its public link. */
export interface TelegramChat {
  forum?: boolean;
  chatId: string;
  url: string;
}

/** Groups album messages into posts (newest first) with their media and links. */
export function telegramPosts(messages: TelegramMessage[], chat: TelegramChat): FetchedPost[] {
  const groups = Map.groupBy(messages, (message) => message.grouped_id ?? `m${message.id}`);
  return [...groups.values()]
    .map((group) =>
      toPost(
        group.toSorted((a, b) => Number(a.id) - Number(b.id)),
        chat,
      ),
    )
    .filter((post) => post.text || post.media.length > 0 || post.links.length > 0);
}

function toPost(messages: TelegramMessage[], chat: TelegramChat): FetchedPost {
  const channelUrl = chat.url;
  const first = messages[0]!;
  // Albums are keyed by their group so parts fetched on different pages merge into one post.
  const externalId = first.grouped_id ? `album:${first.grouped_id}` : first.id;
  const text = messages
    .map((message) => message.text?.trim())
    .filter(Boolean)
    .join('\n\n');
  // Only a forum reply header identifies a topic. Ordinary replies in General
  // point at another message, not a topic root.
  const reply = messages.map((m) => m.telegram_raw?.reply_to).find((r) => r?.forum_topic);
  const topicId = reply?.reply_to_top_id ?? reply?.reply_to_msg_id ?? 1;
  return {
    ...(chat.forum || reply ? { topicId } : {}),
    externalId,
    publishedAt: new Date(first.date ?? Date.now()),
    text,
    url: `${channelUrl}/${first.id}`,
    links: uniqueStrings(messages.flatMap(messageLinks)),
    media: messages.flatMap((message) => messageMedia(message, chat)),
  };
}

function messageLinks(message: TelegramMessage): string[] {
  const raw = message.telegram_raw;
  return [
    ...extractUrls(message.text ?? ''),
    ...(raw?.entities ?? []).map((entity) => entity.url ?? ''),
    raw?.media?.webpage?.url ?? '',
  ].filter(Boolean);
}

/**
 * Media Ingest reads `tg://chat/<marked chat id>/<message id>` through the proxy. The chat is
 * the one the page was read from, not `message.chat_id`, whose format the proxy has changed
 * before (bare ids until telegram-proxy-api#9).
 */
function messageMedia(message: TelegramMessage, chat: TelegramChat): FetchedMedia[] {
  const contentType = mediaType(message.telegram_raw?.media);
  if (!contentType) return [];
  return [
    {
      contentType,
      url: `${chat.url}/${message.id}`,
      source: { kind: 'telegram', uri: `tg://chat/${chat.chatId}/${message.id}` },
    },
  ];
}

function mediaType(media: RawMedia | null | undefined) {
  if (media?._ === 'MessageMediaPhoto') return 'image';
  if (media?._ === 'MessageMediaDocument') return mediaTypeFromMime(media.document?.mime_type);
  return null;
}
