import type { ContentType } from '../domain/content-type.js';
import type { Channel, ChannelTopic, FetchedPost, MediaSource, Post } from '../domain/models.js';
import type { Image } from '../lib/http.js';
import type { ChannelToggle } from './channel-options.js';

export interface ResolvedChannel {
  externalId: string;
  handle: string;
  title: string;
  url: string;
  /** Picture URL when resolving already returned one, so adding needs no avatar lookup. */
  avatarUrl?: string;
}

export interface PostPage {
  /** Newest first. */
  posts: FetchedPost[];
  topics?: ChannelTopic[];
  /**
   * External ids, newest first, any of which being stored proves a sync has reached known posts;
   * by default the last (oldest) post's. Leaves out posts listed out of order, such as pinned
   * ones; empty when the page holds no other, so the sync follows the cursor.
   */
  boundary?: string[];
  /** Opaque cursor for the next (older) page; `null` when history is exhausted. */
  nextCursor: string | null;
}

export interface Picture extends Image {
  width: number;
  height: number;
}

export interface MediaHold {
  /** Shown on the waiting post. */
  reason: string;
  delayMs: number;
}

/** Preview and add use the default of excluding reposts. */
export type ChannelRef = Pick<Channel, 'externalId' | 'handle' | 'url'> &
  Partial<Pick<Channel, 'reposts'>>;

/** A place posts come from (Telegram, YouTube, ...). Adding a source = one implementation. */
export interface SourceProvider {
  readonly id: string;
  readonly label: string;
  /** Content types a post from this source can carry; prompts are limited to these. */
  readonly contentTypes: readonly ContentType[];
  /** Example of accepted channel input, shown as a placeholder. */
  readonly inputHint: string;
  /** Per-channel settings this source honours. */
  readonly toggles?: readonly ChannelToggle[];
  /** Its videos become articles with frames when an agent provider (Codex, Claude Code) runs. */
  readonly videoArticles?: boolean;

  /**
   * Sources whose posts are saved by hand, one link at a time, instead of synced (web pages):
   * the post a link is stored as. Their channels are collections: nothing to sync, follow or
   * page through. Throws a `UserError` for a link it cannot take.
   */
  postFromLink?(input: string): FetchedPost;

  resolve(input: string): Promise<ResolvedChannel>;
  /** `cursor = null` returns the latest posts. */
  fetchPage(channel: ChannelRef, cursor: string | null, limit: number): Promise<PostPage>;
  /**
   * What Media Ingest should fetch, looked up right before analysis, for sources whose media links
   * expire: keyed by the stored source's `mediaKey`.
   */
  refreshMedia?(channel: ChannelRef, post: Post): Promise<Map<string, MediaSource>>;
  /**
   * Why this source's media can't be analyzed yet (a stream still on air) and when to look again;
   * `null` when it can.
   */
  mediaHold?(source: MediaSource): Promise<MediaHold | null>;
  /** Small channel picture; `null` when the channel has none. */
  avatarUrl?(channel: ChannelRef): Promise<string | null>;
  /**
   * The picture itself, for sources without a public link that lasts: the app keeps a copy.
   * `null` when the channel has none.
   */
  avatarImage?(channel: ChannelRef): Promise<Image | null>;
  /** A picture of a post, for sources without a public link that lasts; `null` when it is gone. */
  postPicture?(source: MediaSource): Promise<Picture | null>;
  /**
   * Cheap, batched change detection: a marker of each channel's newest item, keyed by
   * `externalId`. Equal markers mean nothing new; `null` means the source knows no marker for the
   * channel (yet), and a missing entry that its check failed. Both sync the channel on the slower
   * database-refresh cadence. Should cost less than `fetchPage` per channel, and at most its first
   * request: an unchanged marker also spares the database, which can then suspend between ticks.
   */
  latestMarkers?(channels: ChannelRef[]): Promise<Map<string, string | null>>;
  /** Prepares a followed channel for cheap checks and push (Telegram: join it). */
  subscribe?(channel: ChannelRef): Promise<void>;
  /**
   * Push: calls `onPost(externalId, marker)` whenever one of `channels` gets a new item;
   * `marker` matches what `latestMarkers` would now report. Resolves or rejects when the
   * connection ends, or rejects when nothing (not even a keep-alive) arrived for `idleMs`; the
   * caller reconnects. Stops when `signal` aborts.
   */
  watch?(
    channels: ChannelRef[],
    onPost: (externalId: string, marker: string | null) => void,
    signal: AbortSignal,
    idleMs: number,
  ): Promise<void>;
}
