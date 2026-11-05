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
  chat_id: string;
  date: string | null;
  text: string | null;
  grouped_id: string | null;
  telegram_raw?: {
    media?: RawMedia | null;
    entities?: { _?: string; url?: string | null }[] | null;
  };
}

/** Groups album messages into posts (newest first) with their media and links. */
export function telegramPosts(messages: TelegramMessage[], channelUrl: string): FetchedPost[] {
  const groups = Map.groupBy(messages, (message) => message.grouped_id ?? `m${message.id}`);
  return [...groups.values()]
    .map((group) =>
      toPost(
        group.toSorted((a, b) => Number(a.id) - Number(b.id)),
        channelUrl,
      ),
    )
    .filter((post) => post.text || post.media.length > 0 || post.links.length > 0);
}

function toPost(messages: TelegramMessage[], channelUrl: string): FetchedPost {
  const first = messages[0]!;
  // Albums are keyed by their group so parts fetched on different pages merge into one post.
  const externalId = first.grouped_id ? `album:${first.grouped_id}` : first.id;
  const text = messages
    .map((message) => message.text?.trim())
    .filter(Boolean)
    .join('\n\n');
  return {
    externalId,
    publishedAt: new Date(first.date ?? Date.now()),
    text,
    url: `${channelUrl}/${first.id}`,
    links: uniqueStrings(messages.flatMap(messageLinks)),
    media: messages.flatMap((message) => messageMedia(message, channelUrl)),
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

function messageMedia(message: TelegramMessage, channelUrl: string): FetchedMedia[] {
  const contentType = mediaType(message.telegram_raw?.media);
  if (!contentType) return [];
  return [
    {
      contentType,
      url: `${channelUrl}/${message.id}`,
      source: { kind: 'telegram', uri: `tg://chat/${message.chat_id}/${message.id}` },
    },
  ];
}

function mediaType(media: RawMedia | null | undefined) {
  if (media?._ === 'MessageMediaPhoto') return 'image';
  if (media?._ === 'MessageMediaDocument') return mediaTypeFromMime(media.document?.mime_type);
  return null;
}
