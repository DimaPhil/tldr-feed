import type { ChannelsRepo } from '../db/channels-repo.js';
import type { PostFilter, PostPageCursor, PostsRepo } from '../db/posts-repo.js';
import type { Channel, Post } from '../domain/models.js';
import type { ChannelService } from './channel-service.js';

export const FEED_PAGE_SIZE = 20;
const MAX_HISTORY_FETCHES = 3;

export interface FeedPage {
  posts: Post[];
  /** Cursor for the next page, or null at the end. */
  next: string | null;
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

  async page(channel: Channel, cursor: string | null, filter: PostFilter = {}): Promise<FeedPage> {
    const before = decodeCursor(cursor);
    const filtered = Boolean(filter.query || filter.category);
    let rows = await this.posts.page(channel.id, FEED_PAGE_SIZE + 1, before, filter);
    let current = channel;
    // Storage cannot fill the page: pull a few older pages from the source (unfiltered views
    // only). A full page is served from storage alone; the next "Load more" fetches if needed.
    let attempts = filtered ? 0 : MAX_HISTORY_FETCHES;
    while (attempts-- > 0 && rows.length < FEED_PAGE_SIZE && !current.historyExhausted) {
      // A failing source still shows stored posts; the error lands on the channel status.
      if (!(await this.service.loadHistory(current))) break;
      current = (await this.channels.get(channel.id)) ?? current;
      rows = await this.posts.page(channel.id, FEED_PAGE_SIZE + 1, before, filter);
    }
    const posts = rows.slice(0, FEED_PAGE_SIZE);
    const last = posts.at(-1);
    const more = rows.length > FEED_PAGE_SIZE || (!filtered && !current.historyExhausted);
    return { posts, next: more && last ? encodeCursor(last) : null };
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
