import type { ChannelsRepo } from '../db/channels-repo.js';
import type { PostFilter, PostPageCursor, PostsRepo } from '../db/posts-repo.js';
import type { Channel, Post, PostPreview } from '../domain/models.js';
import { errorMessage } from '../lib/errors.js';
import type { ChannelService } from './channel-service.js';

const FEED_PAGE_SIZE = 20;
const MAX_HISTORY_FETCHES = 3;

export interface FeedPage {
  posts: PostPreview[];
  /** Cursor for the next page (possibly empty: from the top), or null at the end. */
  next: string | null;
  /** Older posts could not be pulled from the source; `next` retries. */
  error?: string;
}

/**
 * Pages through stored posts and transparently pulls older posts from the source
 * when storage runs out (unfiltered views only).
 */
export class PostFeed {
  constructor(
    private readonly posts: PostsRepo,
    private readonly channels: ChannelsRepo,
    private readonly service: ChannelService,
  ) {}

  /** `storedOnly` never calls the source, e.g. right after a call to it failed. */
  async page(
    channel: Channel,
    cursor: string | null,
    filter: PostFilter = {},
    { storedOnly = false }: { storedOnly?: boolean } = {},
  ): Promise<FeedPage> {
    const before = decodeCursor(cursor);
    const filtered = Boolean(
      filter.query ||
      filter.category ||
      filter.site ||
      filter.statuses?.length ||
      filter.contentType,
    );
    // A post older than the history read so far (pinned) waits for its place: as the page's last, it
    // would send the next page past everything between.
    const read = ({ historyExhausted, historyReach }: Channel) =>
      this.posts.page(
        channel.id,
        FEED_PAGE_SIZE + 1,
        before,
        filtered || historyExhausted || !historyReach ? filter : { ...filter, since: historyReach },
      );
    let rows = await read(channel);
    let current = channel;
    // Storage cannot fill the page: pull a few older pages from the source (unfiltered views
    // only). A full page is served from storage alone; the next "Load more" fetches if needed.
    // Selecting a sparse topic should be instant. Only an explicit Load more
    // walks older chat history looking for further posts in that topic.
    const openingTopic = filter.topicId !== undefined && cursor === null;
    let attempts = storedOnly || filtered || openingTopic ? 0 : MAX_HISTORY_FETCHES;
    let error: string | undefined;
    while (attempts-- > 0 && rows.length < FEED_PAGE_SIZE && !current.historyExhausted) {
      try {
        await this.service.loadHistory(current);
      } catch (failure) {
        // Stored posts are still shown; the error and a retry go with them.
        error = errorMessage(failure);
        break;
      }
      current = (await this.channels.get(channel.id)) ?? current;
      rows = await read(current);
    }
    const posts = rows.slice(0, FEED_PAGE_SIZE);
    const last = posts.at(-1);
    const more =
      rows.length > FEED_PAGE_SIZE ||
      (!filtered && !current.historyExhausted) ||
      error !== undefined;
    // Source pages may hold nothing to show (e.g. only replies): continue from the same place.
    const next = more ? (last ? encodeCursor(last) : (cursor ?? '')) : null;
    return { posts, next, ...(error === undefined ? {} : { error }) };
  }
}

export function encodeCursor(post: Pick<Post, 'publishedAt' | 'id'>): string {
  return `${post.publishedAt.toISOString()}_${post.id}`;
}

export function decodeCursor(cursor: string | null): PostPageCursor | null {
  const match = cursor ? /^(.+)_(\d+)$/.exec(cursor) : null;
  const publishedAt = match ? new Date(match[1]!) : null;
  return match && publishedAt && !Number.isNaN(publishedAt.getTime())
    ? { publishedAt, id: Number(match[2]) }
    : null;
}
