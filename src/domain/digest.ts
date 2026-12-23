import type { MediaSource } from './models.js';

/** Mirrors the `digest_status` enum. */
export type DigestStatus = 'queued' | 'running' | 'done' | 'failed';

/** A digest covers the posts published in this long before its `windowEnd`. */
export const DIGEST_WINDOW_MS = 24 * 3_600_000;

/** How the digests of one section are made. */
export interface DigestSettings {
  sectionId: number;
  /** Times of day (`HH:MM`) in `timeZone`; none: digests are only written by hand. */
  times: string[];
  timeZone: string;
  provider: string;
  model: string;
  /** Null: the app's own prompt. */
  prompt: string | null;
}

/** A section that has digests, or settings to make them. */
export interface DigestSection {
  id: number;
  name: string;
  /** Null when its digests were turned off; the written ones stay. */
  settings: Pick<DigestSettings, 'times' | 'timeZone'> | null;
  unread: boolean;
  writing: boolean;
}

/** A digest as lists show it. */
export interface DigestHead {
  id: number;
  windowEnd: Date;
  status: DigestStatus;
  title: string | null;
  writtenAt: Date | null;
  readAt: Date | null;
}

export interface Digest extends DigestHead {
  sectionId: number;
  /** Markdown with citations (see `digest/citations.ts`); kept while it is written again. */
  content: string | null;
  /** Who wrote `content`; null when there was nothing to write about. */
  provider: string | null;
  model: string | null;
  error: string | null;
  /** When a digest held back after a temporary failure is tried again. */
  retryAt: Date | null;
}

/** A digest being written; `claimToken` fences the writes of a stalled run. */
export interface DigestClaim {
  id: number;
  sectionId: number;
  windowEnd: Date;
  claimToken: number;
  attempts: number;
}

/** A post a digest was written from. */
export interface DigestSource {
  id: number;
  title: string;
  url: string;
  publishedAt: Date;
  channel: string;
  /** The channel's source, e.g. `youtube`. */
  provider: string;
  hasArticle: boolean;
}

/** A post to write a digest from. */
export interface DigestPost extends DigestSource {
  text: string;
  analysis: string;
  /** The latest earlier digest that was given this post. */
  coveredIn: number | null;
}

/** An image a digest shows, under the number its text uses. */
export interface DigestImage {
  ref: number;
  postId: number;
  /** Where the app serves it. */
  path: string;
  width: number;
  height: number;
  atMs: number | null;
}

/** An image a digest may show: what it shows in words, and where it is. */
export type ImageCandidate = {
  postId: number;
  description: string;
} & (
  | { kind: 'frame'; path: string; width: number; height: number; atMs: number }
  | { kind: 'picture'; source: MediaSource }
);
