import type { FeedPage } from '../../../channels/post-feed.js';
import { PostCard } from './post-card.js';

interface PostListProps {
  channelId: number;
  page: FeedPage;
  /** Active filter params, carried into "load more". */
  filter: Record<string, string>;
}

/** A page of posts followed by a "load more" (or retry) control that replaces itself. */
export function PostList({ channelId, page, filter }: PostListProps) {
  if (page.posts.length === 0 && page.next === null) return <p class="empty">No posts</p>;
  const next =
    page.next === null
      ? null
      : `/channels/${channelId}/posts?${new URLSearchParams({ ...filter, cursor: page.next })}`;
  return (
    <>
      {page.posts.map((post) => (
        <PostCard post={post} />
      ))}
      {next ? (
        <button
          type="button"
          class={page.error ? 'load-more error' : 'load-more'}
          hx-get={next}
          hx-target="this"
          hx-swap="outerHTML"
          hx-disabled-elt="this"
          data-tip={page.error ? `Loading older posts failed: ${page.error}` : undefined}
        >
          {page.error ? 'Retry loading older posts' : 'Load more'}
        </button>
      ) : null}
    </>
  );
}
