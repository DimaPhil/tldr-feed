import { type Article, type PostFrame, formatTimestamp } from '../../../article/article.js';
import type { Post, PostPreview } from '../../../domain/models.js';
import { isAlbumSource } from '../../../lib/album-sources.js';
import { youtubeWatchUrl } from '../../../sources/youtube/timestamps.js';
import { Icon } from './icon.js';
import { TimestampLink } from './timestamp.js';

type Figure = NonNullable<Article['sections'][number]['figure']>;

export const articleUrl = (post: Pick<Post, 'id'>) => `/posts/${post.id}/article`;
export const transcriptUrl = (post: Pick<Post, 'id'>) => `/posts/${post.id}/transcript`;

/** Article text is plain except for inline `code` spans. */
export function Inline({ text }: { text: string }) {
  return <>{text.split(/`([^`]+)`/u).map((part, i) => (i % 2 ? <code>{part}</code> : part))}</>;
}

export function AtLink({ watchUrl, atMs }: { watchUrl: string | null; atMs: number }) {
  return (
    <TimestampLink
      watchUrl={watchUrl}
      seconds={Math.floor(atMs / 1000)}
      label={`[${formatTimestamp(atMs)}]`}
    />
  );
}

export function hasArticleTimestamps(post: Pick<Post, 'channelProvider' | 'media'>) {
  return (
    post.channelProvider !== 'telegram' ||
    post.media.some(({ contentType }) => contentType === 'video' || contentType === 'audio')
  );
}

export function Takeaways({
  article,
  post,
}: {
  article: Pick<Article, 'takeaways'>;
  post: PostPreview;
}) {
  if (article.takeaways.length === 0) return null;
  const timed = hasArticleTimestamps(post);
  const watchUrl = youtubeWatchUrl(post);
  return (
    <ul class="takeaways">
      {article.takeaways.map(({ label, text, atMs }) => (
        <li>
          {label ? <strong>{label}</strong> : null} <Inline text={text} />{' '}
          {timed ? <AtLink watchUrl={watchUrl} atMs={atMs} /> : null}
        </li>
      ))}
    </ul>
  );
}

/** A figure's image; nothing when its frame was not stored. Sized up front, so text never jumps. */
function FrameImage({ figure, frames }: { figure: Figure; frames: PostFrame[] }) {
  const frame = frames.find((item) => item.frameId === figure.frameId);
  if (!frame) return null;
  return (
    <img
      src={`/frames/${frame.frameId}.webp`}
      alt={figure.alt}
      width={frame.width}
      height={frame.height}
      loading="lazy"
      decoding="async"
    />
  );
}

/**
 * The article's sections with their figures. On the article page each section has an id for the
 * table of contents; inline under a brief (`anchors: false`) ids would repeat across cards.
 */
export function ArticleSections({
  post,
  article,
  anchors = true,
}: {
  post: Pick<Post, 'channelProvider' | 'frames'> & Parameters<typeof youtubeWatchUrl>[0];
  article: Pick<Article, 'sections'>;
  anchors?: boolean;
}) {
  const watchUrl = youtubeWatchUrl(post);
  const timed = hasArticleTimestamps(post);
  return (
    <>
      {article.sections.map((section, index) => (
        <section id={anchors ? `section-${index + 1}` : undefined}>
          <h2>
            {section.heading} {timed ? <AtLink watchUrl={watchUrl} atMs={section.atMs} /> : null}
          </h2>
          {section.paragraphs.map((paragraph) => (
            <p>
              <Inline text={paragraph} />
            </p>
          ))}
          {section.figure && post.frames.some((f) => f.frameId === section.figure!.frameId) ? (
            <figure>
              <FrameImage figure={section.figure} frames={post.frames} />
              <figcaption>
                <Inline text={section.figure.caption} />{' '}
                {timed ? <AtLink watchUrl={watchUrl} atMs={section.figure.atMs} /> : null}
              </figcaption>
            </figure>
          ) : null}
        </section>
      ))}
    </>
  );
}

const articleBodyUrl = (post: Pick<Post, 'id'>) => `/posts/${post.id}/article/body`;

/** The article as shown on a feed card: what it says in brief, one frame, and the way in. */
export function ArticleBrief({
  post,
  article,
}: {
  post: PostPreview;
  article: NonNullable<PostPreview['article']>;
}) {
  const figure = article.sections
    .map((section) => section.figure)
    .find((item) => item && post.frames.some((frame) => frame.frameId === item.frameId));
  return (
    <div class={figure ? 'brief with-frame' : 'brief'}>
      <div>
        {article.dek ? (
          <p class={isAlbumSource(post.channelProvider) ? 'dek summary' : 'dek'}>
            <Inline text={article.dek} />
          </p>
        ) : null}
        <Takeaways article={article} post={post} />
        {article.audience ? (
          <p class="audience">
            <Inline text={article.audience} />
          </p>
        ) : null}
        <p class="brief-links">
          {/* Expands the sections in place, fetched on first open; the page stays a link away. */}
          <button
            type="button"
            class="read-article"
            aria-expanded="false"
            aria-controls={`article-body-${post.id}`}
            data-article-toggle
            hx-get={articleBodyUrl(post)}
            hx-target={`#article-body-${post.id}`}
            hx-trigger="click once"
          >
            <Icon name="text" size={14} />
            <span class="when-closed">Read article</span>
            <span class="when-open">Hide article</span>
          </button>
          <a class="read-article" href={articleUrl(post)} data-tip="Open the article as a page">
            <Icon name="external" size={14} />
            Page
          </a>
          {post.transcript ? (
            <a class="read-article" href={transcriptUrl(post)}>
              Transcript
            </a>
          ) : null}
        </p>
      </div>
      {figure ? (
        <a class="frame-thumb" href={articleUrl(post)} data-tip={figure.caption || undefined}>
          <FrameImage figure={figure} frames={post.frames} />
        </a>
      ) : null}
      <div id={`article-body-${post.id}`} class="article article-inline" hidden>
        <span class="spinner"></span>
      </div>
    </div>
  );
}
