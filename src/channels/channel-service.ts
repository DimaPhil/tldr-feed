import { randomUUID } from 'node:crypto';
import type { ChannelsRepo } from '../db/channels-repo.js';
import type { InsertResult, PostsRepo } from '../db/posts-repo.js';
import type { Channel, FetchedPost } from '../domain/models.js';
import { COLLECTION_SOURCE, UNSORTED } from '../lib/collections.js';
import { UserError, errorMessage } from '../lib/errors.js';
import { logEvent } from '../lib/log.js';
import { WaitError } from '../lib/request-gate.js';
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
/**
 * Older posts per source call: three feed pages, so most "Load more" clicks need no call. Measured
 * on Telegram, 60 take about as long as 20 but 100 three times that; YouTube clamps it to 50.
 */
const HISTORY_SIZE = 60;

export interface ChannelPreview {
  provider: string;
  channel: ResolvedChannel;
  posts: FetchedPost[];
  topics?: PostPage['topics'];
  existing: Channel | null;
}

/** Where a saved link goes: an existing collection, a new one, or Unsorted. */
export type LinkTarget =
  | { collectionId: number }
  | { newCollection: string; sectionId: number | null }
  | 'unsorted';

export interface SavedLink {
  collection: Channel;
  postId: number;
  /** False when the collection already held this link. */
  added: boolean;
}

export interface EditedLink {
  /** The collection the link is in now. */
  collection: Channel;
  moved: boolean;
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
      topics: page.topics,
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
        .insertMany(channel.id, page.posts, page.topics)
        .then(() =>
          this.channels.setHistoryCursor(channel.id, page.nextCursor, historyReach(channel, page)),
        ),
      this.avatars.refresh(channel, avatarUrl),
    ]);
    return channel;
  }

  /** Checks a link and lists the collections it can be saved to (Unsorted is not one). */
  async previewLink(input: string): Promise<{ post: FetchedPost; collections: Channel[] }> {
    const post = this.linkPost(input);
    return { post, collections: await this.collections() };
  }

  /**
   * What a link is read as, and the collection `target` names; null while that one is still to be
   * created (nothing is stored here).
   */
  async readLink(
    input: string,
    target: LinkTarget,
  ): Promise<{ post: FetchedPost; collection: Channel | null }> {
    const post = this.linkPost(input);
    if (target === 'unsorted')
      return {
        post,
        collection: await this.channels.findByExternalId(COLLECTION_SOURCE, UNSORTED),
      };
    const existing = 'collectionId' in target;
    return {
      post,
      collection: existing ? await this.existingCollection(target.collectionId) : null,
    };
  }

  /** Named collections, which a link can be saved or moved to besides Unsorted. */
  async collections(): Promise<Channel[]> {
    const channels = await this.channels.list();
    return channels.filter(
      (channel) => channel.provider === COLLECTION_SOURCE && channel.externalId !== UNSORTED,
    );
  }

  /**
   * Stores a link as a post of the target collection, creating the collection when asked. A
   * name, when given, also renames the link if the collection already held it.
   */
  async saveLink(input: string, target: LinkTarget, name = ''): Promise<SavedLink> {
    const post = this.linkPost(input);
    const title = linkTitle(name);
    const collection = await this.collection(target);
    const { inserted } = await this.posts.insertMany(collection.id, [post]);
    const postId = inserted[0]?.id ?? (await this.posts.idOf(collection.id, post.externalId));
    if (postId === null) throw new Error(`Saved link missing from collection ${collection.id}`);
    if (title !== null) await this.posts.setTitle(postId, title);
    return { collection, postId, added: inserted.length > 0 };
  }

  /**
   * Names a saved link (an empty name clears it) and moves it to the target collection.
   * Returns the collection it is in now.
   */
  async editLink(postId: number, name: string, target: LinkTarget): Promise<EditedLink> {
    const post = await this.posts.preview(postId);
    if (!post) throw new UserError('Link not found');
    const from = await this.channels.get(post.channelId);
    if (from?.provider !== COLLECTION_SOURCE) throw new UserError('Only saved links can be edited');
    const title = linkTitle(name);
    const collection = await this.collection(target);
    const moved = collection.id !== from.id;
    if (moved && !(await this.posts.moveTo(postId, collection.id)))
      throw new UserError(`${collection.title} already has this link`);
    if (title !== post.title) await this.posts.setTitle(postId, title);
    return { collection, moved };
  }

  async renameCollection(id: number, name: string): Promise<Channel> {
    const collection = await this.existingCollection(id);
    const title = collectionName(name);
    const { handle, url } = collection;
    return (await this.channels.setIdentity(id, { handle, title, url })) ?? collection;
  }

  private linkPost(input: string): FetchedPost {
    const source = this.sources.get(COLLECTION_SOURCE);
    if (!source.postFromLink) throw new Error(`${source.id} does not save links`);
    return source.postFromLink(input);
  }

  private async collection(target: LinkTarget): Promise<Channel> {
    if (target === 'unsorted') {
      const found = await this.channels.findByExternalId(COLLECTION_SOURCE, UNSORTED);
      return found ?? this.createCollection(UNSORTED, 'Unsorted', null);
    }
    if ('collectionId' in target) return this.existingCollection(target.collectionId);
    return this.createCollection(
      `collection-${randomUUID()}`,
      collectionName(target.newCollection),
      target.sectionId,
    );
  }

  private async existingCollection(id: number): Promise<Channel> {
    const channel = await this.channels.get(id);
    if (channel?.provider !== COLLECTION_SOURCE) throw new UserError('Collection not found');
    return channel;
  }

  private async createCollection(
    externalId: string,
    title: string,
    sectionId: number | null,
  ): Promise<Channel> {
    try {
      return await this.channels.create({
        provider: COLLECTION_SOURCE,
        externalId,
        handle: '',
        title,
        url: '',
        sectionId,
        historyExhausted: true,
      });
    } catch (error) {
      // Unsorted created concurrently by another save: use the one that won.
      const winner = await this.channels
        .findByExternalId(COLLECTION_SOURCE, externalId)
        .catch(() => null);
      if (winner) return winner;
      throw error;
    }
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
      let topics: PostPage['topics'];
      let cursor: string | null = null;
      let complete = false;
      for (let pages = 0; pages < MAX_SYNC_PAGES && !complete; pages++) {
        const page = await this.fetchSyncPage(provider, channel, cursor, pages);
        fetched.push(...page.posts);
        topics = page.topics ?? topics;
        complete =
          !page.nextCursor || (await this.posts.hasAny(channel.id, page.boundary ?? oldest(page)));
        cursor = page.nextCursor;
      }
      const result = await this.posts.insertMany(channel.id, fetched, topics);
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
      if (index === 0 || error instanceof WaitError) throw error;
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
      await this.posts.insertMany(channel.id, page.posts, page.topics);
      await this.channels.setHistoryCursor(
        channel.id,
        page.nextCursor,
        historyReach(channel, page),
      );
    } catch (error) {
      await this.channels.markChecked(channel.id, errorMessage(error));
      throw error;
    }
  }
}

/** By default the oldest post decides: a known one above it (a bumped thread) proves nothing. */
function oldest({ posts }: PostPage): string[] {
  return posts.slice(-1).map((post) => post.externalId);
}

/**
 * How far back the history is complete once `page` is stored, for a source that lists posts out of
 * order: an old pinned post comes with the newest page, long before the posts around it.
 */
function historyReach(channel: Channel, { boundary, posts }: PostPage): Date | null {
  const last = boundary && posts.findLast((post) => boundary.includes(post.externalId));
  const known = channel.historyReach;
  return last && (!known || last.publishedAt < known) ? last.publishedAt : known;
}

const MAX_COLLECTION_NAME = 100;

function collectionName(name: string): string {
  const trimmed = name.trim().replace(/\s+/gu, ' ');
  if (!trimmed) throw new UserError('Name the collection');
  if (trimmed.length > MAX_COLLECTION_NAME)
    throw new UserError(`A collection name has at most ${MAX_COLLECTION_NAME} characters`);
  return trimmed;
}

const MAX_LINK_TITLE = 200;

/** A link's name, whitespace collapsed; null when blank. */
function linkTitle(name: string): string | null {
  const trimmed = name.trim().replace(/\s+/gu, ' ');
  if (trimmed.length > MAX_LINK_TITLE)
    throw new UserError(`A link name has at most ${MAX_LINK_TITLE} characters`);
  return trimmed || null;
}

function previewKey(provider: string, input: string): string {
  return `${provider}\n${input.trim()}`;
}
