import type { ContentType, MediaContentType } from './content-type.js';

export interface Channel {
  id: number;
  provider: string;
  externalId: string;
  handle: string;
  title: string;
  url: string;
  sectionId: number | null;
  autoFollow: boolean;
  autoFollowSince: Date | null;
  historyCursor: string | null;
  historyExhausted: boolean;
  lastCheckedAt: Date | null;
  lastError: string | null;
  /** Source's newest-item marker at the last full sync (see `SourceProvider.latestMarkers`). */
  latestMarker: string | null;
  syncedAt: Date | null;
  avatarUpdatedAt: Date | null;
  /** Source-specific settings as stored (loose JSON); typed through the source's toggles. */
  options: Record<string, unknown>;
  createdAt: Date;
}

export interface Section {
  id: number;
  name: string;
}

export interface ChannelStats {
  posts: number;
  analyzed: number;
}

/** Source reference understood by Media Ingest (`{ kind, uri }`). */
export interface MediaSource {
  kind: string;
  uri: string;
}

export interface FetchedMedia {
  contentType: MediaContentType;
  /** Human-facing link to the media. */
  url: string;
  /** Directly loadable preview image, when the source offers one. */
  thumbnailUrl?: string | null;
  source: MediaSource;
}

export interface FetchedPost {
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
  analysis: string | null;
  error: string | null;
}

export const POST_STATUSES = ['new', 'queued', 'running', 'done', 'failed'] as const;
export type PostStatus = (typeof POST_STATUSES)[number];

export interface Post {
  id: number;
  channelId: number;
  externalId: string;
  publishedAt: Date;
  text: string;
  url: string;
  links: string[];
  status: PostStatus;
  summary: string | null;
  categories: string[];
  error: string | null;
  analysisRun: number;
  analyzedAt: Date | null;
  media: PostMedia[];
}

export interface Prompt {
  id: number;
  channelId: number | null;
  contentType: ContentType;
  prompt: string;
  provider: string;
  model: string | null;
}

export type PromptInput = Omit<Prompt, 'id'>;

export interface Category {
  id: number;
  name: string;
  description: string;
}
