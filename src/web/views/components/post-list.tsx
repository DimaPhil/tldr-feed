import type { FeedPage } from '../../../channels/post-feed.js';
import { PostCard } from './post-card.js';

interface PostListProps {
  channelId: number;
  page: FeedPage;
  /** Active filter params, carried into "load more". */
  filter: Record<string, string>;
}

/** A page of posts followed by a "load more" control that replaces itself. */
export function PostList({ channelId, page, filter }: PostListProps) {
  if (page.posts.length === 0) return <p class="empty">No posts</p>;
  const next = page.next
    ? `/channels/${channelId}/posts?${new URLSearchParams({ ...filter, cursor: page.next })}`
    : null;
  return (
    <>
      {page.posts.map((post) => (
        <PostCard post={post} />
      ))}
      {next ? (
        <button
          type="button"
          class="load-more"
          hx-get={next}
          hx-target="this"
          hx-swap="outerHTML"
          hx-disabled-elt="this"
        >
          Load more
        </button>
      ) : null}
    </>
  );
}
