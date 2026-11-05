import type { ChannelPreview as Preview } from '../../../channels/channel-service.js';
import { Icon } from './icon.js';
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
