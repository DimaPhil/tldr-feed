import type { ChannelsRepo } from '../db/channels-repo.js';
import type { InsertResult, PostsRepo } from '../db/posts-repo.js';
import type { Channel, FetchedPost } from '../domain/models.js';
import { UserError, errorMessage } from '../lib/errors.js';
import { logEvent } from '../lib/log.js';
import type { PostPage, ResolvedChannel, SourceProvider } from '../sources/source-provider.js';
import type { SourceRegistry } from '../sources/source-registry.js';
import type { AvatarService } from './avatar-service.js';

const PREVIEW_SIZE = 10;
/** Posts fetched when previewing/adding: a full feed page, so the first view needs no source call. */
const INITIAL_SIZE = 20;
/** How long a preview's source data is reused by the Add that usually follows it. */
const PREVIEW_TTL_MS = 10 * 60_000;
const SYNC_SIZE = 20;
/**
 * Upper bound of pages read per sync (a runaway cursor must not page forever); far above what
 * a followed channel publishes between two checks, even after a day of downtime.
 */
export const MAX_SYNC_PAGES = 50;
const HISTORY_SIZE = 20;

export interface ChannelPreview {
  provider: string;
  channel: ResolvedChannel;
  posts: FetchedPost[];
  existing: Channel | null;
}

interface Fetched {
  channel: ResolvedChannel;
  page: PostPage;
  at: number;
}

/** Adds channels and moves posts from sources into storage. */
export class ChannelService {
  /** Source data of recent previews, keyed by provider and input; Add consumes it. */
  private readonly previews = new Map<string, Fetched>();

  constructor(
    private readonly sources: SourceRegistry,
    private readonly channels: ChannelsRepo,
    private readonly posts: PostsRepo,
    private readonly avatars: AvatarService,
    private readonly now: () => number = Date.now,
  ) {}

  async preview(providerId: string, input: string): Promise<ChannelPreview> {
    if (!input.trim()) throw new UserError('Enter a channel');
    const provider = this.sources.get(providerId);
    const channel = await provider.resolve(input);
    const [page, found] = await Promise.all([
      provider.fetchPage(channel, null, INITIAL_SIZE),
      this.channels.findByExternalId(provider.id, channel.externalId),
    ]);
    this.remember(previewKey(provider.id, input), { channel, page, at: this.now() });
    return {
      provider: provider.id,
      channel,
      posts: page.posts.slice(0, PREVIEW_SIZE),
      existing: found && (await this.reconcile(found, channel)),
    };
  }

  /**
   * Creates the channel with its latest posts, optionally in a section; returns the existing
   * one if already added. Reuses the preview's source data when it is fresh.
   */
  async add(providerId: string, input: string, sectionId: number | null = null): Promise<Channel> {
    const provider = this.sources.get(providerId);
    const key = previewKey(provider.id, input);
    const cached = this.previews.get(key);
    this.previews.delete(key);
    const fresh = cached && this.now() - cached.at < PREVIEW_TTL_MS ? cached : null;
    const resolved = fresh?.channel ?? (await provider.resolve(input));
    const existing = await this.channels.findByExternalId(provider.id, resolved.externalId);
    if (existing) return this.reconcile(existing, resolved);
    const page = fresh?.page ?? (await provider.fetchPage(resolved, null, INITIAL_SIZE));
    const { avatarUrl, ...identity } = resolved;
    let channel: Channel;
    try {
      // History starts at the newest page until the first page is stored, so a failed insert
      // below is repaired by the next "load more" instead of leaving those posts out for good.
      channel = await this.channels.create({ provider: provider.id, ...identity, sectionId });
    } catch (error) {
      // Added concurrently (a double-submitted form): show the channel that won.
      const winner = await this.channels
        .findByExternalId(provider.id, resolved.externalId)
        .catch(() => null);
      if (winner) return winner;
      throw error;
    }
    await Promise.all([
      this.posts
        .insertMany(channel.id, page.posts)
        .then(() => this.channels.setHistoryCursor(channel.id, page.nextCursor)),
      this.avatars.refresh(channel, avatarUrl),
    ]);
    return channel;
  }

  /** The source still knows the channel under another name (renamed account): follow it. */
  private async reconcile(channel: Channel, resolved: ResolvedChannel): Promise<Channel> {
    const { handle, title, url } = resolved;
    if (channel.handle === handle && channel.title === title && channel.url === url) return channel;
    return (await this.channels.setIdentity(channel.id, { handle, title, url })) ?? channel;
  }

  private remember(key: string, entry: Fetched): void {
    for (const [other, { at }] of this.previews)
      if (entry.at - at >= PREVIEW_TTL_MS) this.previews.delete(other);
    this.previews.set(key, entry);
  }

  /**
   * Stores posts published since the last check. Pages are read back until one ends with a
   * stored post, and nothing is stored until that boundary is reached, so a failed page leaves
   * no gap behind: the next sync starts over. `marker` is the source's newest-item marker seen
   * before syncing; it is stored once the sync succeeds.
   */
  async syncLatest(channel: Channel, marker: string | null = null): Promise<InsertResult> {
    const provider = this.sources.get(channel.provider);
    try {
      const fetched: FetchedPost[] = [];
      let cursor: string | null = null;
      let complete = false;
      for (let pages = 0; pages < MAX_SYNC_PAGES && !complete; pages++) {
        const page = await this.fetchSyncPage(provider, channel, cursor, pages);
        fetched.push(...page.posts);
        // The oldest post decides: a known post above it (pinned, bumped thread) proves nothing.
        const boundary =
          page.boundary === undefined ? page.posts.at(-1)?.externalId : page.boundary;
        complete =
          !page.nextCursor ||
          (boundary !== undefined &&
            boundary !== null &&
            (await this.posts.has(channel.id, boundary)));
        cursor = page.nextCursor;
      }
      const result = await this.posts.insertMany(channel.id, fetched);
      const gap = complete
        ? null
        : `More than ${MAX_SYNC_PAGES * SYNC_SIZE} new posts since the last sync; older ones were skipped`;
      if (gap)
        logEvent('warn', 'channel.sync_gap', { channelId: channel.id, pages: MAX_SYNC_PAGES });
      await this.channels.markSynced(channel.id, marker, gap);
      return result;
    } catch (error) {
      // A channel that keeps failing the same way must not keep the database awake every tick.
      const message = errorMessage(error);
      if (message !== channel.lastError) await this.channels.markChecked(channel.id, message);
      throw error;
    }
  }

  /** One page of a sync; a failure deep into a catch-up names its page, since it holds all back. */
  private async fetchSyncPage(
    provider: SourceProvider,
    channel: Channel,
    cursor: string | null,
    index: number,
  ): Promise<PostPage> {
    try {
      return await provider.fetchPage(channel, cursor, SYNC_SIZE);
    } catch (error) {
      if (index === 0) throw error;
      throw new Error(`Page ${index + 1} of a catch-up sync: ${errorMessage(error)}`, {
        cause: error,
      });
    }
  }

  /** Fetches the next page of older posts; throws (and records the error) if the source fails. */
  async loadHistory(channel: Channel): Promise<void> {
    if (channel.historyExhausted) return;
    try {
      const provider = this.sources.get(channel.provider);
      const page = await provider.fetchPage(channel, channel.historyCursor, HISTORY_SIZE);
      await this.posts.insertMany(channel.id, page.posts);
      await this.channels.setHistoryCursor(channel.id, page.nextCursor);
    } catch (error) {
      await this.channels.markChecked(channel.id, errorMessage(error));
      throw error;
    }
  }
}

function previewKey(provider: string, input: string): string {
  return `${provider}\n${input.trim()}`;
}
