import type { FetchedPost } from '../../domain/models.js';
import { UserError } from '../../lib/errors.js';
import { extractUrls, uniqueStrings } from '../../lib/links.js';
import type { MediaHold } from '../source-provider.js';

export interface PlaylistItem {
  snippet: { title: string; description: string; publishedAt: string };
  contentDetails: { videoId: string; videoPublishedAt?: string };
  status?: { privacyStatus?: string };
}

/** A video as `/videos` describes it, with what tells a stream's phase. */
export interface VideoState {
  snippet: { publishedAt: string; liveBroadcastContent?: string };
  status?: { uploadStatus?: string };
  /** Only streams and premieres, also finished ones. */
  liveStreamingDetails?: {
    scheduledStartTime?: string;
    actualStartTime?: string;
    actualEndTime?: string;
  };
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

const MIN_HOLD_MS = 10 * 60_000;
const MAX_HOLD_MS = 6 * 60 * 60_000;
/**
 * A recording downloads too slowly to finish at first (yt-dlp's `post_live`), which the API doesn't
 * tell: it reports `processed` within minutes. Most are past it an hour after the stream.
 */
const SETTLE_MS = 60 * 60_000;
/** A recording still not processed this long after that is tried as it is. */
const PROCESSING_LIMIT_MS = 24 * 60 * 60_000;

/**
 * Holds a stream or premiere back until its recording is ready. The wait grows with how long the
 * current phase has lasted (an eighth of it), so a stream that never starts or never ends costs
 * four checks a day.
 */
export function youtubeHold(video: VideoState | undefined, now: number): MediaHold | null {
  const stream = video?.liveStreamingDetails;
  if (!video || !stream) return null;
  const hold = (reason: string, since: number) => {
    const elapsed = now - since;
    // A time still to come is waited for.
    const delay = elapsed < 0 ? -elapsed : elapsed / 8;
    return { reason, delayMs: Math.min(MAX_HOLD_MS, Math.max(MIN_HOLD_MS, delay)) };
  };
  const { scheduledStartTime, actualStartTime, actualEndTime } = stream;
  const { liveBroadcastContent, publishedAt } = video.snippet;
  if (liveBroadcastContent === 'upcoming')
    return hold('The stream has not started yet.', Date.parse(scheduledStartTime ?? publishedAt));
  if (liveBroadcastContent === 'live')
    return hold('The stream is live.', Date.parse(actualStartTime ?? publishedAt));
  if (!actualEndTime) return null;
  const settled = Date.parse(actualEndTime) + SETTLE_MS;
  const processing =
    video.status?.uploadStatus === 'uploaded' && now - settled < PROCESSING_LIMIT_MS;
  return now < settled || processing
    ? hold('The stream has ended; YouTube is still preparing the recording.', settled)
    : null;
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
