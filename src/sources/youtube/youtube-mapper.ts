import type { FetchedPost } from '../../domain/models.js';
import { UserError } from '../../lib/errors.js';
import { extractUrls, uniqueStrings } from '../../lib/links.js';

export interface PlaylistItem {
  snippet: { title: string; description: string; publishedAt: string };
  contentDetails: { videoId: string; videoPublishedAt?: string };
  status?: { privacyStatus?: string };
}

const UNAVAILABLE = new Set(['private', 'privacyStatusUnspecified']);

export function youtubePosts(items: PlaylistItem[]): FetchedPost[] {
  return items
    .filter((item) => !UNAVAILABLE.has(item.status?.privacyStatus ?? 'public'))
    .map((item) => {
      const { videoId } = item.contentDetails;
      const url = `https://www.youtube.com/watch?v=${videoId}`;
      const { title, description } = item.snippet;
      return {
        externalId: videoId,
        publishedAt: new Date(item.contentDetails.videoPublishedAt ?? item.snippet.publishedAt),
        text: [title, description].filter(Boolean).join('\n\n'),
        url,
        links: uniqueStrings(extractUrls(description)),
        media: [
          {
            contentType: 'video',
            url,
            // Stable public URL; mqdefault (320×180) exists for every video.
            thumbnailUrl: `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`,
            source: { kind: 'youtube', uri: url },
          },
        ],
      };
    });
}

const CHANNEL_ID =
  /^(?:(?:https?:\/\/)?(?:www\.|m\.)?youtube\.com\/channel\/)?(UC[\w-]{22})(?:[/?#].*)?$/i;
const HANDLE = /^(?:(?:https?:\/\/)?(?:www\.|m\.)?youtube\.com\/)?@?([\w.-]{3,30})(?:[/?#].*)?$/i;

/** Accepts `@handle`, channel URLs (`/@handle`, `/channel/UC…`) and raw `UC…` ids. */
export function youtubeChannelQuery(input: string): { forHandle: string } | { id: string } {
  const value = input.trim();
  const id = CHANNEL_ID.exec(value)?.[1];
  if (id) return { id };
  // Only `/@handle` URLs carry a handle; `/c/…`, `/user/…` and video links do not.
  const isUrl = /youtube\.com\//i.test(value);
  const handle = HANDLE.exec(value)?.[1];
  if (!handle || (isUrl && !/youtube\.com\/@/i.test(value)))
    throw new UserError('Enter the channel @handle or its /channel/UC… URL');
  return { forHandle: `@${handle}` };
}

/** Newest video id in a channel's public Atom feed (entries are newest first). */
export function youtubeFeedLatest(xml: string): string | null {
  return /<yt:videoId>([\w-]+)<\/yt:videoId>/.exec(xml)?.[1] ?? null;
}
