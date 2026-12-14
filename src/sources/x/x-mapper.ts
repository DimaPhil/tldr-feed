import { createHash } from 'node:crypto';
import type { FetchedMedia, FetchedPost } from '../../domain/models.js';
import { UserError } from '../../lib/errors.js';
import { errorFields, logEvent } from '../../lib/log.js';
import { extractUrls, uniqueStrings } from '../../lib/links.js';

/** The subset of the FxTwitter v2 API (`api.fxtwitter.com/2`) this source reads. */
export interface FxUser {
  id: string;
  screen_name: string;
  name?: string;
  avatar_url?: string | null;
  protected?: boolean;
}

export interface FxMediaFormat {
  url: string;
  container?: string;
  bitrate?: number;
}

export interface FxMedia {
  type: string;
  url: string;
  thumbnail_url?: string | null;
  formats?: FxMediaFormat[];
}

export interface FxStatus {
  type?: 'status';
  id: string;
  url: string;
  text: string;
  created_timestamp: number;
  author: { id: string; screen_name: string };
  replying_to?: unknown;
  reposted_by?: unknown;
  quote?: FxStatus | null;
  media?: { all?: FxMedia[] } | null;
}

/** A self-thread grouped by `groupthreads=true`, oldest status first. */
export interface FxThread {
  type: 'thread';
  conversation_id: string;
  statuses: FxStatus[];
}

export type FxTimelineEntry = FxStatus | FxThread;

/** Short side of the videos sent for analysis: enough for frames, far below 4K downloads. */
const MAX_VIDEO_SIDE = 720;

export interface XPostOptions {
  /** Include other accounts' posts this account reposted. */
  reposts: boolean;
  /** Fetch time when the page is the newest one; caps the newest reposts' estimated time. */
  newest: Date | null;
}

/**
 * Maps a grouped timeline page (newest first) to the account's posts: own posts, self-threads as
 * one post keyed by their first status, and optionally reposts. Replies to others are skipped.
 */
export function xPosts(
  entries: FxTimelineEntry[],
  authorId: string,
  { reposts, newest }: XPostOptions = { reposts: false, newest: null },
): FetchedPost[] {
  const times = entries.map(entryTime);
  const pinned = pinnedIndex(entries, times);
  // FxTwitter gives a repost only its original's time, but the timeline is in repost order: a
  // repost happened before the entry above it. Each repost takes the latest time that allows.
  let bound = newest?.getTime() ?? Math.max(0, ...times.filter((_, i) => i !== pinned)) + 1;
  return entries.flatMap((entry, index) => {
    const time = times[index]!;
    try {
      if (entry.type !== 'thread' && entry.reposted_by) {
        bound = Math.max(time, bound - 1);
        // Self-reposts repeat a post the channel already has.
        return reposts && entry.author.id !== authorId ? [toPost([entry], new Date(bound))] : [];
      }
      // A pinned post sits on top whatever its age; it says nothing about the entries below.
      if (index !== pinned) bound = time;
      const statuses = entry.type === 'thread' ? threadStatuses(entry, authorId) : [entry];
      const first = statuses[0];
      return first && isOwnPost(first, authorId) ? [toPost(statuses)] : [];
    } catch (error) {
      // One odd entry must not fail the whole page (and so every sync of the channel).
      logEvent('warn', 'x.skipped_entry', { index, ...errorFields(error) });
      return [];
    }
  });
}

/**
 * Index of the pinned post (always first, at any age): a first own entry older than an own
 * entry below it, which can't happen in timeline order. -1 when there is none.
 */
function pinnedIndex(entries: FxTimelineEntry[], times: number[]): number {
  const own = (entry: FxTimelineEntry) => entry.type === 'thread' || !entry.reposted_by;
  if (!entries[0] || !own(entries[0])) return -1;
  return entries.some((entry, i) => i > 0 && own(entry) && times[i]! > times[0]!) ? 0 : -1;
}

/**
 * An entry's date in milliseconds; a thread is dated by its first status like its post, so
 * reposts below it keep the feed in timeline order.
 */
function entryTime(entry: FxTimelineEntry): number {
  // Runs before the per-entry guard in `xPosts`: a malformed entry must not throw here.
  const statuses = entry?.type === 'thread' ? (entry.statuses ?? []) : [entry];
  const seconds = statuses
    .map((status) => status?.created_timestamp)
    .filter((value): value is number => typeof value === 'number' && Number.isFinite(value));
  return seconds.length > 0 ? Math.min(...seconds) * 1000 : 0;
}

function threadStatuses(thread: FxThread, authorId: string): FxStatus[] {
  return thread.statuses
    .filter((status) => status.author.id === authorId && !status.reposted_by)
    .toSorted((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
}

function isOwnPost(status: FxStatus, authorId: string): boolean {
  return status.author.id === authorId && !status.reposted_by && !status.replying_to;
}

/** `repostedAt` marks a repost: attributed to the original author and dated by the repost. */
function toPost(statuses: FxStatus[], repostedAt?: Date): FetchedPost {
  const first = statuses[0]!;
  const quotes = statuses.flatMap((status) => (status.quote ? [status.quote] : []));
  const text = [
    ...statuses.map((status) => status.text.trim()),
    ...quotes.map((quote) => `Quoting @${quote.author.screen_name}: ${quote.text.trim()}`),
  ]
    .filter(Boolean)
    .join('\n\n');
  return {
    externalId: first.id,
    publishedAt: repostedAt ?? new Date(first.created_timestamp * 1000),
    text: repostedAt ? `Repost of @${first.author.screen_name}:\n\n${text}` : text,
    url: first.url,
    links: uniqueStrings([
      ...statuses.flatMap((status) => extractUrls(status.text)),
      ...quotes.map((quote) => quote.url),
    ]),
    media: [...statuses, ...quotes].flatMap(statusMedia),
  };
}

function statusMedia(status: FxStatus): FetchedMedia[] {
  return (status.media?.all ?? []).flatMap((media): FetchedMedia[] => {
    if (media.type === 'photo') {
      const uri = photoSize(media.url, 'large');
      return [
        {
          contentType: 'image',
          url: uri,
          thumbnailUrl: photoSize(media.url, 'small'),
          source: { kind: 'http', uri },
        },
      ];
    }
    if (media.type === 'video' || media.type === 'gif')
      return [
        {
          contentType: 'video',
          url: status.url,
          thumbnailUrl: media.thumbnail_url ?? null,
          source: { kind: 'http', uri: videoUrl(media) },
        },
      ];
    return [];
  });
}

function photoSize(url: string, name: 'large' | 'small'): string {
  const sized = new URL(url);
  sized.searchParams.set('name', name);
  return sized.href;
}

/**
 * Change marker of a newest page: a fingerprint of its posts in order, so a new post, a thread
 * bumped or grown by a self-reply or a toggled option changes it, while a pinned post can't
 * mask one.
 */
export function xPageMarker(posts: FetchedPost[]): string {
  const shape = posts
    .map((post) => `${post.externalId}:${post.text.length}:${post.media.length}`)
    .join(',');
  return createHash('sha256').update(shape).digest('base64url').slice(0, 22);
}

/** Best MP4 whose short side fits `MAX_VIDEO_SIDE`, else the lightest MP4. */
export function videoUrl(media: FxMedia): string {
  const mp4 = (media.formats ?? []).filter(
    (format) => format.container === 'mp4' || /\.mp4(?:\?|$)/.test(format.url),
  );
  const fitting = mp4
    .filter((format) => (shortSide(format.url) ?? Infinity) <= MAX_VIDEO_SIDE)
    .toSorted((a, b) => (b.bitrate ?? 0) - (a.bitrate ?? 0));
  const lightest = mp4.toSorted((a, b) => (a.bitrate ?? 0) - (b.bitrate ?? 0));
  return fitting[0]?.url ?? lightest[0]?.url ?? media.url;
}

function shortSide(url: string): number | null {
  const size = /\/(\d+)x(\d+)\//.exec(url);
  return size ? Math.min(Number(size[1]), Number(size[2])) : null;
}

const RESERVED = new Set([
  'compose',
  'explore',
  'hashtag',
  'home',
  'i',
  'intent',
  'messages',
  'notifications',
  'search',
  'settings',
  'share',
]);
const PROFILE =
  /^(?:(?:https?:\/\/)?(?:www\.|mobile\.)?(?:x|twitter)\.com\/)?@?([A-Za-z0-9_]{1,15})(?:[/?#].*)?$/i;

/** Accepts `@handle`, `handle` and x.com / twitter.com profile URLs; returns the bare handle. */
export function xHandle(input: string): string {
  const handle = PROFILE.exec(input.trim())?.[1];
  if (!handle || RESERVED.has(handle.toLowerCase()))
    throw new UserError('Enter the X @handle or profile URL');
  return handle;
}
