import type { ChannelPreview as Preview } from '../../../channels/channel-service.js';
import type { Channel, FetchedPost } from '../../../domain/models.js';
import { Icon } from './icon.js';
import { linkLabel } from './post-card.js';
import { TimeAgo } from './time-ago.js';

export function ChannelPreview({ preview }: { preview: Preview }) {
  const { channel, posts, existing } = preview;
  return (
    <div class="preview">
      <div class="preview-head">
        <div>
          <strong>{channel.title}</strong>
          <span class="muted"> {channel.handle}</span>
        </div>
        {existing ? (
          <a class="btn" href={`/channels/${existing.id}`}>
            Open
          </a>
        ) : (
          <button class="btn primary" type="submit">
            <Icon name="plus" />
            Add
          </button>
        )}
      </div>
      <ol class="preview-posts">
        {posts.map((post) => (
          <li>
            <TimeAgo date={post.publishedAt} />
            <span class="preview-text">{post.text.split('\n')[0] || '—'}</span>
            {post.media.map((media) => (
              <Icon name={media.contentType} size={13} />
            ))}
          </li>
        ))}
      </ol>
      {posts.length === 0 ? <p class="empty">No posts yet</p> : null}
    </div>
  );
}

export function PreviewError({ message }: { message: string }) {
  return <p class="error">{message}</p>;
}

/**
 * A link about to be saved: what it was read as, and the collection it goes to. "New
 * collection…" reveals a name field (and the section select) through CSS.
 */
export function LinkPreview(props: { post: FetchedPost; collections: Channel[] }) {
  const { post, collections } = props;
  const media = post.media[0]!;
  return (
    <div class="preview">
      <div class="preview-head">
        <a class="link-label" href={post.url} target="_blank" rel="noopener" data-tip={post.url}>
          <Icon name={media.contentType} size={14} />
          {linkLabel(post.url)}
        </a>
        <button class="btn primary" type="submit">
          <Icon name="sparkles" />
          Save and analyze
        </button>
      </div>
      <div class="row save-to">
        <select
          name="collection"
          aria-label="Collection"
          data-tip="Unsorted holds links saved outside a collection"
        >
          <option value="">Unsorted</option>
          {collections.map((collection) => (
            <option value={String(collection.id)}>{collection.title}</option>
          ))}
          <option value="new">New collection…</option>
        </select>
        <input
          class="new-collection"
          name="name"
          autocomplete="off"
          maxlength={100}
          placeholder="Collection name"
          aria-label="Collection name"
        />
      </div>
    </div>
  );
}
