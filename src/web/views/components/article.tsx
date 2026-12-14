import { type Article, type PostFrame, formatTimestamp } from '../../../article/article.js';
import type { Post, PostPreview } from '../../../domain/models.js';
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

export function Takeaways({
  article,
  watchUrl,
}: {
  article: Pick<Article, 'takeaways'>;
  watchUrl: string | null;
}) {
  if (article.takeaways.length === 0) return null;
  return (
    <ul class="takeaways">
      {article.takeaways.map(({ label, text, atMs }) => (
        <li>
          {label ? <strong>{label}</strong> : null} <Inline text={text} />{' '}
          <AtLink watchUrl={watchUrl} atMs={atMs} />
        </li>
      ))}
    </ul>
  );
}

/** A figure's image; nothing when its frame was not stored. Sized up front, so text never jumps. */
export function FrameImage({ figure, frames }: { figure: Figure; frames: PostFrame[] }) {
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

/** The article as shown on a feed card: what it says in brief, one frame, and the way in. */
export function ArticleBrief({
  post,
  article,
}: {
  post: PostPreview;
  article: NonNullable<PostPreview['article']>;
}) {
  const watchUrl = youtubeWatchUrl(post);
  const figure = article.sections
    .map((section) => section.figure)
    .find((item) => item && post.frames.some((frame) => frame.frameId === item.frameId));
  return (
    <div class={figure ? 'brief with-frame' : 'brief'}>
      <div>
        {article.dek ? (
          <p class="dek">
            <Inline text={article.dek} />
          </p>
        ) : null}
        <Takeaways article={article} watchUrl={watchUrl} />
        {article.audience ? (
          <p class="audience">
            <Inline text={article.audience} />
          </p>
        ) : null}
        <p class="brief-links">
          <a class="read-article" href={articleUrl(post)}>
            <Icon name="text" size={14} />
            Read article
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
    </div>
  );
}
