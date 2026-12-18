import type { FeedPage } from '../../../channels/post-feed.js';
import type { SiteCount } from '../../../domain/models.js';
import { Icon } from './icon.js';
import { PostCard } from './post-card.js';

interface PostListProps {
  channelId: number;
  page: FeedPage;
  /** Active filter params, carried into "load more". */
  filter: Record<string, string>;
}

/** A page of posts followed by a "load more" (or retry) control that replaces itself. */
function PostList({ channelId, page, filter }: PostListProps) {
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

/**
 * Unsorted's links under one heading per site, when they come from more than one; a group loads
 * its links the first time it is opened.
 */
export function ChannelPosts(props: PostListProps & { sites: SiteCount[] | null }) {
  const { sites, ...list } = props;
  if (!sites || sites.length < 2) return <PostList {...list} />;
  return (
    <>
      {sites.map(({ site, posts }) => (
        <details
          class="site-group"
          hx-get={`/channels/${list.channelId}/posts?${new URLSearchParams({ site })}`}
          hx-trigger="toggle once"
          hx-target="find .site-posts"
        >
          <summary>
            <Icon name="web" size={14} />
            <span class="site-name">{site || 'Other'}</span>
            <span class="muted">{posts}</span>
          </summary>
          <div class="site-posts posts"></div>
        </details>
      ))}
    </>
  );
}
