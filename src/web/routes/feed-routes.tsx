import { type Context, Hono } from 'hono';
import { type FeedPage, decodeCursor, encodeCursor } from '../../channels/post-feed.js';
import type { PostListFilter } from '../../db/posts-repo.js';
import type { WebDeps } from '../deps.js';
import { FEED_KEYS, feedQuery, withParams } from '../feed-filter.js';
import { publishBadges, renderPage } from '../http-helpers.js';
import { PostList } from '../views/components/post-list.js';
import { FeedPage as FeedView } from '../views/pages/feed-page.js';

const FEED_PAGE_SIZE = 20;

/** The home page: stored posts of every channel, newest first, filtered from the URL. */
export function feedRoutes(deps: WebDeps): Hono {
  const app = new Hono();

  /** Stored posts only: unlike a channel's page, the feed never pulls history from sources. */
  const page = async (filter: PostListFilter, cursor: string | null): Promise<FeedPage> => {
    const rows = await deps.posts.list(FEED_PAGE_SIZE + 1, decodeCursor(cursor), filter);
    const posts = rows.slice(0, FEED_PAGE_SIZE);
    return { posts, next: rows.length > FEED_PAGE_SIZE ? encodeCursor(posts.at(-1)!) : null };
  };

  /** A page with the Publish badges of its posts: one more query, beside whatever else loads. */
  const withBadges = async (loading: Promise<FeedPage>) => {
    const feed = await loading;
    return { feed, badges: await publishBadges(deps, feed.posts) };
  };

  app.get('/', async (c) => {
    const { params, filter } = feedQuery(c.req.query(), FEED_KEYS);
    const [{ feed, badges }, channels, sections, categories] = await Promise.all([
      withBadges(page(filter, null)),
      deps.channels.list(),
      deps.sections.list(),
      deps.categories.list(),
    ]);
    return renderPage(
      c,
      <FeedView
        page={feed}
        badges={badges}
        params={params}
        channels={channels}
        sections={sections}
        categories={categories}
      />,
    );
  });

  /** A page of the feed: the first one after a filter change (which updates the URL) or the next. */
  app.get('/feed/posts', async (c: Context) => {
    const query = c.req.query();
    const { params, filter } = feedQuery(query, FEED_KEYS);
    const [{ feed, badges }, channels] = await Promise.all([
      withBadges(page(filter, query.cursor ?? null)),
      deps.channels.list(),
    ]);
    if (c.req.header('HX-Trigger') === 'filters')
      c.header('HX-Replace-Url', withParams('/', params));
    return c.html(
      <PostList
        url="/feed/posts"
        page={feed}
        filter={params}
        channels={new Map(channels.map((channel) => [channel.id, channel]))}
        badges={badges}
      />,
    );
  });

  return app;
}
