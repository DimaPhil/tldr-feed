import { mediaTypeFromMime } from '../../domain/content-type.js';
import type { FetchedMedia, FetchedPost } from '../../domain/models.js';
import { extractUrls, uniqueStrings } from '../../lib/links.js';

export interface DiscordMessage {
  id: string;
  content: string;
  timestamp: string;
  attachments?: { url: string; content_type?: string }[];
  embeds?: { url?: string; title?: string; description?: string }[];
}

export function discordMedia(message: DiscordMessage): FetchedMedia[] {
  return (message.attachments ?? []).flatMap((attachment) => {
    const contentType = mediaTypeFromMime(attachment.content_type);
    return contentType
      ? [{ contentType, url: attachment.url, source: { kind: 'http', uri: attachment.url } }]
      : [];
  });
}

export function discordPosts(messages: DiscordMessage[], channelUrl: string): FetchedPost[] {
  return messages
    .map((message) => ({
      externalId: message.id,
      publishedAt: new Date(message.timestamp),
      // Bots and webhooks often post everything in embeds.
      text: [message.content, ...(message.embeds ?? []).map(embedText)]
        .map((part) => part.trim())
        .filter(Boolean)
        .join('\n\n'),
      url: `${channelUrl}/${message.id}`,
      links: uniqueStrings([
        ...extractUrls(message.content),
        ...(message.embeds ?? []).map((embed) => embed.url),
      ]),
      media: discordMedia(message),
    }))
    .filter((post) => post.text || post.media.length > 0);
}

function embedText(embed: NonNullable<DiscordMessage['embeds']>[number]): string {
  return [embed.title, embed.description].filter(Boolean).join('\n');
}

/** Accepts `https://discord.com/channels/<guild>/<channel>` or a raw channel id. */
export function discordChannelId(input: string): string | null {
  const value = input.trim();
  return /channels\/(?:\d+|@me)\/(\d+)/.exec(value)?.[1] ?? (/^\d+$/.test(value) ? value : null);
}
