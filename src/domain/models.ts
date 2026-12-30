import type { Article, PostFrame } from '../article/article.js';
import type { TranscriptInfo } from '../article/transcript.js';
import type {
  TranscriptionId,
  WriterFallback,
  TranscriptionFallback,
} from '../media-ingest/media-providers.js';
import type { ContentType, MediaContentType } from './content-type.js';

export interface Channel {
  id: number;
  provider: string;
  externalId: string;
  handle: string;
  title: string;
  url: string;
  sectionId: number | null;
  /** Kept up to date automatically (see `followMode`). */
  autoFollow: boolean;
  /** Posts published from this time on are also analyzed; null: updates only. */
  autoFollowSince: Date | null;
  historyCursor: string | null;
  historyExhausted: boolean;
  /**
   * Stored posts are complete back to this time; older ones (pinned) came ahead of their place.
   * Null when the source lists posts in order.
   */
  historyReach: Date | null;
  lastCheckedAt: Date | null;
  lastError: string | null;
  /** Source's newest-item marker at the last full sync (see `SourceProvider.latestMarkers`). */
  latestMarker: string | null;
  syncedAt: Date | null;
  avatarUrl: string | null;
  reposts: boolean;
  /** Media Ingest provider for this channel's media; null follows the global setting. */
  mediaProvider: string | null;
  /** How Media Ingest transcribes speech when the media provider is an agent; null follows the global setting. */
  transcription: TranscriptionId | null;
  writerFallback: WriterFallback | null;
  transcriptionFallback: TranscriptionFallback | null;
  createdAt: Date;
}

/** Whether a channel is kept up to date, and whether its new posts are analyzed too. */
export const FOLLOW_MODES = ['off', 'update', 'analyze'] as const;
export type FollowMode = (typeof FOLLOW_MODES)[number];

export function followMode(channel: Pick<Channel, 'autoFollow' | 'autoFollowSince'>): FollowMode {
  if (!channel.autoFollow) return 'off';
  return channel.autoFollowSince ? 'analyze' : 'update';
}

/** Posts of one site in a channel: saved links grouped by where they come from. */
export interface SiteCount {
  site: string;
  posts: number;
}

export interface Section {
  id: number;
  name: string;
}

/** Posts of a channel being analyzed now, waiting (held-back retries included) and held back. */
export interface ChannelActivity {
  running: number;
  queued: number;
  retrying: number;
}

export interface ChannelStats extends ChannelActivity {
  posts: number;
  analyzed: number;
  failed: number;
}

export type MediaSourceKind = 'http' | 'telegram' | 'youtube' | 'instagram';

/**
 * Where a media item is (`{ kind, uri }`), as Media Ingest takes it; what expires is looked up
 * before it is sent (`SourceProvider.refreshMedia`).
 */
export interface MediaSource {
  kind: MediaSourceKind;
  uri: string;
}

/**
 * Identity of a media item across fetches: its source kind and URI, where signed CDN links
 * (Discord) change their query string every time they are re-signed, so plain links are compared
 * without it. `PostsRepo.insertMany` and `post_media_identity_key` apply the same rule in SQL.
 */
export function mediaKey(source: MediaSource): string {
  return `${source.kind}:${source.kind === 'http' ? source.uri.split('?')[0]! : source.uri}`;
}

export interface FetchedMedia {
  contentType: MediaContentType;
  /** Human-facing link to the media. */
  url: string;
  /** Directly loadable preview image, when the source offers one. */
  thumbnailUrl?: string | null;
  source: MediaSource;
}

export interface ChannelTopic {
  id: number;
  title: string;
}

export interface FetchedPost {
  topicId?: number;
  externalId: string;
  publishedAt: Date;
  text: string;
  url: string;
  links: string[];
  media: FetchedMedia[];
}

export interface PostMedia extends FetchedMedia {
  id: number;
  position: number;
  jobId: string | null;
  /** The job (`jobId`) is under way: the current run's, even when an earlier analysis is kept. */
  jobPending?: boolean;
  analysis: string | null;
  error: string | null;
}

/** Delays before automatic retries of a transient failure; one more run than delays at most. */
export const RETRY_DELAYS_MS = [60_000, 5 * 60_000, 30 * 60_000];
/** Runs of one post before a temporary failure becomes final. */
export const MAX_ATTEMPTS = RETRY_DELAYS_MS.length + 1;

/** The error of a post whose analysis was stopped by hand: it then counts as failed. */
export const STOPPED_ERROR = 'Stopped by you';

/** Mirrors the `post_status` enum. */
export const POST_STATUSES = ['new', 'queued', 'running', 'done', 'failed'] as const;
export type PostStatus = (typeof POST_STATUSES)[number];

export function isPostStatus(value: string): value is PostStatus {
  return (POST_STATUSES as readonly string[]).includes(value);
}

export interface Post {
  topic?: ChannelTopic | null;
  id: number;
  channelId: number;
  /** The channel's source (`Channel.provider`): a card offers what that source allows. */
  channelProvider: string;
  externalId: string;
  publishedAt: Date;
  /** A name given by hand (saved links); null otherwise. */
  title: string | null;
  text: string;
  url: string;
  links: string[];
  status: PostStatus;
  summary: string | null;
  categories: string[];
  error: string | null;
  analysisRun: number;
  /** Monotonic fencing token incremented on every claim; guards writes from stalled workers. */
  claimToken: number;
  /** Analysis runs since the last manual enqueue; bounds automatic retries. */
  attempts: number;
  /** When a post held back after a temporary failure runs again; null otherwise. */
  retryAt: Date | null;
  /** A finished analysis is being redone: media must not reuse Media Ingest's retained results. */
  forceFresh: boolean;
  /** Prompts typed for the latest analysis started by hand; absent types use the configured ones. */
  customPrompts?: CustomPrompts | null;
  analyzedAt: Date | null;
  /** The analysis as a structured article (YouTube videos), beside its plain-text `summary`. */
  article: Article | null;
  /** Stored frames the article's figures show, in article order. */
  frames: PostFrame[];
  /** The stored transcript the article was written from, without its segments. */
  transcript: TranscriptInfo | null;
  media: PostMedia[];
}

export type PostPreview = Omit<Post, 'article' | 'media' | 'customPrompts'> & {
  media: (PostMedia & { analyzed?: boolean })[];
  article:
    | (Pick<Article, 'title' | 'dek' | 'takeaways' | 'audience'> & {
        sections: Pick<Article['sections'][number], 'figure'>[];
      })
    | null;
};

export interface Prompt {
  topicId?: number | null;
  id: number;
  channelId: number | null;
  contentType: ContentType;
  prompt: string;
  provider: string;
  model: string | null;
}

export type PromptInput = Omit<Prompt, 'id'>;

/** Prompt texts for one analysis that replace the configured ones, by content type. */
export type CustomPrompts = Partial<Record<ContentType, string>>;

export interface Category {
  id: number;
  name: string;
  description: string;
}
