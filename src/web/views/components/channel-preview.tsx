import type { ChannelPreview as Preview } from '../../../channels/channel-service.js';
import type { Channel, FetchedPost } from '../../../domain/models.js';
import { LinkPrompts, type PromptFieldsProps } from './analyze-form.js';
import { Icon } from './icon.js';
import { CollectionPicker, LinkTitleInput } from './link-forms.js';
import { linkLabel } from './post-card.js';
import { TimeAgo } from './time-ago.js';

export function ChannelPreview({ preview }: { preview: Preview }) {
  const { channel, posts, existing } = preview;
  const titles = new Map(preview.topics?.map((topic) => [topic.id, topic.title]));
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
            <span class="preview-text">
              {post.topicId && titles.has(post.topicId) ? (
                <strong>{titles.get(post.topicId)} · </strong>
              ) : null}
              {post.text.split('\n')[0] || '—'}
            </span>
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
export function LinkPreview(props: {
  post: FetchedPost;
  collections: Channel[];
  prompts: PromptFieldsProps;
}) {
  const { post, collections, prompts } = props;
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
      <LinkTitleInput />
      <CollectionPicker collections={collections} />
      <LinkPrompts
        trigger="change[target.name=='collection'] from:closest .preview"
        fields={prompts}
      />
    </div>
  );
}
