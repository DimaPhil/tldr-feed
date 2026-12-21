import type { PostListFilter } from '../db/posts-repo.js';
import { isContentType } from '../domain/content-type.js';
import type { PostStatus } from '../domain/models.js';

/** The status choices of a feed filter, as the URL names them. */
export const STATUS_OPTIONS = [
  ['', 'Any status'],
  ['done', 'Analyzed'],
  ['new', 'Not analyzed'],
  ['pending', 'In progress'],
  ['failed', 'Failed'],
] as const;

const STATUSES: Record<string, PostStatus[]> = {
  done: ['done'],
  new: ['new'],
  pending: ['queued', 'running'],
  failed: ['failed'],
};

export const TYPE_OPTIONS = [
  ['', 'Any type'],
  ['video', 'Video'],
  ['audio', 'Audio'],
  ['image', 'Image'],
  ['text', 'Text'],
] as const;

export const SINCE_OPTIONS = [
  ['', 'Any time'],
  ['24h', 'Last 24 hours'],
  ['7d', 'Last 7 days'],
  ['30d', 'Last 30 days'],
] as const;

const DAY_MS = 86_400_000;
const SINCE_MS: Record<string, number> = { '24h': DAY_MS, '7d': 7 * DAY_MS, '30d': 30 * DAY_MS };

export type FeedKey =
  | 'q'
  | 'category'
  | 'site'
  | 'status'
  | 'type'
  | 'since'
  | 'section'
  | 'topic'
  | 'channel';

/** The filters a channel's page offers; the feed adds the channel, its section and the time. */
export const CHANNEL_KEYS: readonly FeedKey[] = ['q', 'category', 'site', 'status', 'type'];
export const TELEGRAM_KEYS: readonly FeedKey[] = [...CHANNEL_KEYS, 'topic'];
export const FEED_KEYS: readonly FeedKey[] = [
  'q',
  'category',
  'status',
  'type',
  'since',
  'section',
  'channel',
];

export interface FeedQuery {
  /** The valid, non-empty filter values, as the URL and "load more" carry them. */
  params: Partial<Record<FeedKey, string>>;
  filter: PostListFilter;
}

const id = (value: string) => {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
};

/** Reads the filters of `keys` from a query or form; unknown or invalid values are dropped. */
export function feedQuery(
  input: Record<string, string | undefined>,
  keys: readonly FeedKey[],
): FeedQuery {
  const params: FeedQuery['params'] = {};
  const filter: PostListFilter = {};
  for (const key of keys) {
    const value = input[key]?.trim();
    if (!value) continue;
    if (key === 'q') filter.query = value;
    else if (key === 'category') filter.category = value;
    else if (key === 'site') filter.site = value;
    else if (key === 'status') {
      if (!STATUSES[value]) continue;
      filter.statuses = STATUSES[value];
    } else if (key === 'type') {
      if (!isContentType(value)) continue;
      filter.contentType = value;
    } else if (key === 'since') {
      if (!SINCE_MS[value]) continue;
      filter.since = new Date(Date.now() - SINCE_MS[value]);
    } else {
      const number = id(value);
      if (number === null || (key === 'topic' && number > 2147483647)) continue;
      if (key === 'section') filter.sectionId = number;
      else if (key === 'topic') {
        filter.topicId = number;
        params.topic = String(number);
        continue;
      } else filter.channelId = number;
    }
    params[key] = value;
  }
  return { params, filter };
}

/** `path` with the filter params (and a cursor) as its query. */
export function withParams(path: string, params: Record<string, string | undefined>): string {
  const query = new URLSearchParams(
    Object.entries(params).filter(
      (entry): entry is [string, string] =>
        Boolean(entry[1]) || (entry[0] === 'cursor' && entry[1] === ''),
    ),
  ).toString();
  return query ? `${path}?${query}` : path;
}
