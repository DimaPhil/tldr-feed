import type { ChannelsRepo } from '../db/channels-repo.js';
import type { PostsRepo } from '../db/posts-repo.js';
import type { Channel, FetchedPost, Post } from '../domain/models.js';
import { UserError, errorMessage } from '../lib/errors.js';
import type { PostPage, ResolvedChannel } from '../sources/source-provider.js';
import type { SourceRegistry } from '../sources/source-registry.js';
import type { AvatarService } from './avatar-service.js';

export const PREVIEW_SIZE = 10;
/** Posts fetched when previewing/adding: a full feed page, so the first view needs no source call. */
const INITIAL_SIZE = 20;
/** How long a preview's source data is reused by the Add that usually follows it. */
const PREVIEW_TTL_MS = 10 * 60_000;
const SYNC_SIZE = 20;
/** Upper bound of pages read per sync when many posts arrived since the last one. */
const MAX_SYNC_PAGES = 5;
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
    const [page, existing] = await Promise.all([
      provider.fetchPage(channel, null, INITIAL_SIZE),
      this.channels.findByExternalId(provider.id, channel.externalId),
    ]);
    this.remember(previewKey(provider.id, input), { channel, page, at: this.now() });
    return {
      provider: provider.id,
      channel,
      posts: page.posts.slice(0, PREVIEW_SIZE),
      existing,
    };
  }

  /**
   * Creates the channel with its latest posts, optionally in a section; returns the existing
   * one (unchanged) if already added. Reuses the preview's source data when it is fresh.
   */
  async add(providerId: string, input: string, sectionId: number | null = null): Promise<Channel> {
    const provider = this.sources.get(providerId);
    const key = previewKey(provider.id, input);
    const cached = this.previews.get(key);
    this.previews.delete(key);
    const fresh = cached && this.now() - cached.at < PREVIEW_TTL_MS ? cached : null;
    const resolved = fresh?.channel ?? (await provider.resolve(input));
    const existing = await this.channels.findByExternalId(provider.id, resolved.externalId);
    if (existing) return existing;
    const page = fresh?.page ?? (await provider.fetchPage(resolved, null, INITIAL_SIZE));
    const { avatarUrl, ...identity } = resolved;
    const channel = await this.channels.create({
      provider: provider.id,
      ...identity,
      historyCursor: page.nextCursor,
      sectionId,
    });
    await Promise.all([
      this.posts.insertMany(channel.id, page.posts),
      this.avatars.refresh(channel, avatarUrl),
    ]);
    return channel;
  }

  private remember(key: string, entry: Fetched): void {
    for (const [other, { at }] of this.previews)
      if (entry.at - at >= PREVIEW_TTL_MS) this.previews.delete(other);
    this.previews.set(key, entry);
  }

  /**
   * Stores posts published since the last check, paging back until it reaches a stored
   * post so bursts and downtime leave no gaps. Returns the new posts. `marker` is the
   * source's newest-item marker seen before syncing; it is stored once the sync succeeds.
   */
  async syncLatest(channel: Channel, marker: string | null = null): Promise<Post[]> {
    const provider = this.sources.get(channel.provider);
    const fresh: Post[] = [];
    try {
      let cursor: string | null = null;
      for (let pages = 0; pages < MAX_SYNC_PAGES; pages++) {
        const page = await provider.fetchPage(channel, cursor, SYNC_SIZE);
        const inserted = await this.posts.insertMany(channel.id, page.posts);
        fresh.push(...inserted);
        if (inserted.length < page.posts.length || !page.nextCursor) break;
        cursor = page.nextCursor;
      }
      await this.channels.markSynced(channel.id, marker);
      return fresh;
    } catch (error) {
      // A channel that keeps failing the same way must not keep the database awake every tick.
      const message = errorMessage(error);
      if (message !== channel.lastError) await this.channels.markChecked(channel.id, message);
      throw error;
    }
  }

  /** Fetches the next page of older posts; returns false if the source failed. */
  async loadHistory(channel: Channel): Promise<boolean> {
    if (channel.historyExhausted) return true;
    try {
      const provider = this.sources.get(channel.provider);
      const page = await provider.fetchPage(channel, channel.historyCursor, HISTORY_SIZE);
      await this.posts.insertMany(channel.id, page.posts);
      await this.channels.setHistoryCursor(channel.id, page.nextCursor);
      return true;
    } catch (error) {
      await this.channels.markChecked(channel.id, errorMessage(error));
      return false;
    }
  }
}

function previewKey(provider: string, input: string): string {
  return `${provider}\n${input.trim()}`;
}
