import type { ChannelsRepo } from '../db/channels-repo.js';
import type { PostsRepo } from '../db/posts-repo.js';
import type { Channel, FetchedPost, Post } from '../domain/models.js';
import { UserError, errorMessage } from '../lib/errors.js';
import type { ResolvedChannel } from '../sources/source-provider.js';
import type { SourceRegistry } from '../sources/source-registry.js';
import type { AvatarService } from './avatar-service.js';

export const PREVIEW_SIZE = 10;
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

/** Adds channels and moves posts from sources into storage. */
export class ChannelService {
  constructor(
    private readonly sources: SourceRegistry,
    private readonly channels: ChannelsRepo,
    private readonly posts: PostsRepo,
    private readonly avatars: AvatarService,
  ) {}

  async preview(providerId: string, input: string): Promise<ChannelPreview> {
    if (!input.trim()) throw new UserError('Enter a channel');
    const provider = this.sources.get(providerId);
    const channel = await provider.resolve(input);
    const [page, existing] = await Promise.all([
      provider.fetchPage(channel, null, PREVIEW_SIZE),
      this.channels.findByExternalId(provider.id, channel.externalId),
    ]);
    return { provider: provider.id, channel, posts: page.posts, existing };
  }

  /**
   * Creates the channel with its latest posts, optionally in a section; returns the existing
   * one (unchanged) if already added.
   */
  async add(providerId: string, input: string, sectionId: number | null = null): Promise<Channel> {
    const provider = this.sources.get(providerId);
    const resolved = await provider.resolve(input);
    const existing = await this.channels.findByExternalId(provider.id, resolved.externalId);
    if (existing) return existing;
    const page = await provider.fetchPage(resolved, null, PREVIEW_SIZE);
    const channel = await this.channels.create({
      provider: provider.id,
      ...resolved,
      historyCursor: page.nextCursor,
      sectionId,
    });
    await Promise.all([
      this.posts.insertMany(channel.id, page.posts),
      this.avatars.refresh(channel),
    ]);
    return channel;
  }

  /**
   * Stores posts published since the last check, paging back until it reaches a stored
   * post so bursts and downtime leave no gaps. Returns the new posts.
   */
  async syncLatest(channel: Channel): Promise<Post[]> {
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
      await this.channels.markChecked(channel.id, null);
      return fresh;
    } catch (error) {
      await this.channels.markChecked(channel.id, errorMessage(error));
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
