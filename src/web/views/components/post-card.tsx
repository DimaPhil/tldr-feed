import type { Child } from 'hono/jsx';
import {
  type Channel,
  MAX_ATTEMPTS,
  type PostPreview,
  STOPPED_ERROR,
} from '../../../domain/models.js';
import type { PublishBadge } from '../../../domain/showcase.js';
import { COLLECTION_SOURCE } from '../../../lib/collections.js';
import { isHttpUrl } from '../../../lib/links.js';
import {
  timestampPattern,
  timestampSeconds,
  youtubeWatchUrl,
} from '../../../sources/youtube/timestamps.js';
import { withParams } from '../../feed-filter.js';
import { ArticleBrief } from './article.js';
import { ChannelAvatar } from './channel-avatar.js';
import { Icon } from './icon.js';
import { PublishButton } from './publish-button.js';
import { TimeAgo } from './time-ago.js';
import { TimestampLink } from './timestamp.js';

export const PENDING = new Set(['queued', 'running']);

/** Source-provided links render only as http(s); anything else becomes inert. */
export const href = (url: string) => (isHttpUrl(url) ? url : undefined);

/** A post's own page: its state, analysis, media and jobs. */
export const postUrl = (post: Pick<PostPreview, 'id'>) => `/posts/${post.id}`;

/** What a card names a channel by, where posts of several channels are listed (the feed). */
export type CardChannel = Pick<Channel, 'id' | 'title' | 'provider' | 'avatarUrl'>;

/** What a post is called: its given name, its article's title, else its first line of text. */
export function postHeadline(
  post: Pick<PostPreview, 'title' | 'text' | 'url' | 'article'>,
  max = 100,
) {
  const title =
    post.title ||
    post.article?.title ||
    post.text
      .split('\n')
      .map((line) => line.trim())
      .find(Boolean) ||
    post.url;
  return title.length > max ? `${title.slice(0, max - 1)}…` : title;
}

/** Whether a post's polling should be slow: held back for a retry or a stream, it waits minutes. */
export const isRetrying = (post: Pick<PostPreview, 'status' | 'error'>) =>
  post.status === 'queued' && post.error !== null;

/** Of the held-back posts, one that waits for its stream to end: no run of it failed. */
const isWaiting = (post: Pick<PostPreview, 'status' | 'error' | 'attempts'>) =>
  isRetrying(post) && post.attempts === 0;

/** What running a held-back post now does. */
export const hurryLabel = (post: Pick<PostPreview, 'status' | 'error' | 'attempts'>) =>
  isWaiting(post) ? 'Check now' : 'Retry now';

export function PostCard({
  post,
  channel,
  channelFilters,
  badges,
}: {
  post: PostPreview;
  channel?: CardChannel;
  channelFilters?: Record<string, string> | undefined;
  /** The showcases the post can be published on; none: no Publish button. */
  badges?: PublishBadge[] | undefined;
}) {
  const polling = PENDING.has(post.status)
    ? {
        'hx-get': `/posts/${post.id}/card${channel ? '?channel=1' : ''}`,
        'hx-trigger': isRetrying(post) ? 'every 30s' : 'every 3s',
        'hx-swap': 'outerHTML',
      }
    : {};
  const thumbnail = post.media.find((item) => item.thumbnailUrl);
  const doneJob = finishedJobId(post);
  // The card that comes back from an action names its channel again.
  const query = channel ? '?channel=1' : '';
  return (
    <article class="post" id={`post-${post.id}`} data-status={post.status} {...polling}>
      <header class="post-head">
        {channel ? (
          <a class="post-channel" href={`/channels/${channel.id}`}>
            <ChannelAvatar channel={channel} label={channel.title} size={20} />
            <span>{channel.title}</span>
          </a>
        ) : null}
        {post.topic ? (
          <a
            class="post-topic"
            title={post.topic.title}
            href={withParams(`/channels/${post.channelId}`, {
              ...channelFilters,
              topic: String(post.topic.id),
            })}
          >
            {post.topic.title}
          </a>
        ) : null}
        <a class="post-permalink" href={postUrl(post)} data-tip="Open the post">
          <TimeAgo date={post.publishedAt} />
        </a>
        <MediaChips media={post.media} />
        <span class="spacer"></span>
        <StatusBadge post={post} />
        {doneJob ? (
          <JobLink jobId={doneJob} icon>
            <Icon name="job" />
          </JobLink>
        ) : null}
        {post.channelProvider === COLLECTION_SOURCE ? (
          <button
            type="button"
            class="icon-btn"
            data-tip="Rename or move"
            aria-label="Edit link"
            hx-get={`/posts/${post.id}/link`}
            hx-target="body"
            hx-swap="beforeend"
          >
            <Icon name="pencil" />
          </button>
        ) : null}
        <a
          class="icon-btn"
          href={href(post.url)}
          target="_blank"
          rel="noopener"
          data-tip="Open original"
        >
          <Icon name="external" />
        </a>
        <PublishButton postId={post.id} badges={badges} />
        {PENDING.has(post.status) ? <StopButton post={post} query={query} /> : null}
        <AnalyzeButton post={post} query={query} />
      </header>
      <div class={thumbnail ? 'post-body with-thumb' : 'post-body'}>
        {thumbnail ? (
          <a class="thumb" href={href(thumbnail.url)} target="_blank" rel="noopener">
            <img
              src={href(thumbnail.thumbnailUrl!)}
              referrerpolicy="no-referrer"
              alt=""
              loading="lazy"
            />
          </a>
        ) : null}
        <div>
          {post.title ? (
            <a class="post-title" href={postUrl(post)}>
              {post.title}
            </a>
          ) : post.article?.title ? (
            <a class="post-title post-headline" href={postUrl(post)}>
              {post.article.title}
            </a>
          ) : null}
          {post.text ? <div class="post-text clamp">{post.text}</div> : null}
          {/* A post that is only a link (a saved web page) shows that link. */}
          <Links
            links={post.links.filter(
              (link) => (link !== post.url || !post.text) && isHttpUrl(link),
            )}
          />
        </div>
      </div>
      {post.summary || post.article ? <Result post={post} /> : null}
    </article>
  );
}

interface ActionProps {
  post: PostPreview;
  /** What the response replaces: the card by default. */
  target?: string;
  /** Query string of the request, such as `?channel=1`. */
  query?: string;
}

export function AnalyzeButton({ post, target, query = '' }: ActionProps) {
  const retrying = isRetrying(post);
  const pending = PENDING.has(post.status) && !retrying;
  const again = post.status === 'done' || post.status === 'failed' || retrying;
  // A held-back run goes on with its own prompts; a new one asks for them first.
  const action = retrying
    ? {
        'hx-post': `/posts/${post.id}/analyze${query}`,
        'hx-target': target ?? `#post-${post.id}`,
        'hx-swap': 'outerHTML',
      }
    : {
        'hx-get': `/posts/${post.id}/analyze${target ? '?view=page' : query}`,
        'hx-target': 'body',
        'hx-swap': 'beforeend',
        'hx-disabled-elt': 'this',
      };
  return (
    <button
      type="button"
      class="icon-btn accent"
      data-tip={
        pending
          ? 'Analysis in progress'
          : retrying
            ? hurryLabel(post)
            : post.error === STOPPED_ERROR
              ? 'Retry'
              : again
                ? 'Re-analyze'
                : 'Analyze'
      }
      aria-label={again ? 'Re-analyze' : 'Analyze'}
      disabled={pending}
      {...action}
    >
      <Icon name={again ? 'refresh' : 'sparkles'} />
    </button>
  );
}

export function StopButton({ post, target, query = '' }: ActionProps) {
  return (
    <button
      type="button"
      class="icon-btn danger"
      data-tip="Stop analysis"
      aria-label="Stop analysis"
      hx-post={`/posts/${post.id}/stop${query}`}
      hx-target={target ?? `#post-${post.id}`}
      hx-swap="outerHTML"
    >
      <Icon name="stop" />
    </button>
  );
}

/** The Media Ingest job behind a post's state: one under way, else one that failed. */
export function mediaJobId(post: Pick<PostPreview, 'media'>): string | null {
  const item =
    post.media.find((media) => media.jobId && media.jobPending) ??
    post.media.find((media) => media.jobId && media.error);
  return item?.jobId ?? null;
}

/** The Media Ingest job of a finished analysis: its last media item's, kept after success. */
export function finishedJobId(post: Pick<PostPreview, 'media' | 'status'>): string | null {
  if (post.status !== 'done') return null;
  return post.media.findLast((media) => media.jobId)?.jobId ?? null;
}

export const jobUrl = (jobId: string) => `/media-jobs/${encodeURIComponent(jobId)}`;

/**
 * Opens a Media Ingest job's page (its timeline and error) through `/media-jobs/:id`; `icon`
 * styles it as an icon button.
 */
export function JobLink(props: { jobId: string | null; icon?: boolean; children: Child }) {
  const { jobId, icon = false, children } = props;
  if (!jobId) return <>{children}</>;
  return (
    <a
      class={icon ? 'icon-btn' : 'job-link'}
      href={jobUrl(jobId)}
      target="_blank"
      rel="noopener"
      aria-label="Open the Media Ingest job"
      {...(icon ? { 'data-tip': 'Media Ingest job' } : {})}
    >
      {children}
    </a>
  );
}

export function StatusBadge({ post }: { post: PostPreview }) {
  const badge = statusBadge(post);
  return badge ? <JobLink jobId={mediaJobId(post)}>{badge}</JobLink> : null;
}

function statusBadge(post: PostPreview) {
  if (post.status === 'queued') return <QueuedBadge post={post} />;
  if (post.status === 'running')
    return (
      <span class="badge running">
        <span class="spinner"></span>Analyzing
      </span>
    );
  if (post.status === 'failed' && post.error === STOPPED_ERROR)
    return <span class="badge">Stopped</span>;
  if (post.status === 'failed')
    return (
      <span class="badge danger" data-tip={post.error ?? 'Failed'}>
        Failed
      </span>
    );
  return null;
}

export function QueuedBadge({
  post,
}: {
  post: Pick<PostPreview, 'status' | 'attempts' | 'retryAt' | 'error'>;
}) {
  if (!isRetrying(post)) return <span class="badge">Queued</span>;
  return (
    <span class="badge" data-tip={retryTip(post)}>
      {isWaiting(post) ? 'Waiting' : `Retry ${post.attempts + 1}/${MAX_ATTEMPTS}`}
    </span>
  );
}

/**
 * Why a post is held back, which run comes next (a waiting one: is checked next) and when; the
 * card re-renders every 30 s.
 */
export function retryTip(
  post: Pick<PostPreview, 'status' | 'attempts' | 'retryAt' | 'error'>,
): string {
  const minutes = post.retryAt ? Math.ceil((post.retryAt.getTime() - Date.now()) / 60_000) : 0;
  if (isWaiting(post))
    return `${post.error}\nIts recording is analyzed once ready; next check ${minutes > 0 ? `in ${minutes} min` : 'shortly'}.`;
  const next = post.attempts + 1;
  return [
    `Run ${post.attempts} of ${MAX_ATTEMPTS} failed with an error marked temporary.`,
    `Run ${next} starts ${minutes > 0 ? `in ${minutes} min` : 'shortly'}${next >= MAX_ATTEMPTS ? '; if it fails too, the post fails' : ''}.`,
    '',
    post.error,
  ].join('\n');
}

function MediaChips({ media }: { media: PostPreview['media'] }) {
  if (media.length === 0) return null;
  return (
    <span class="chips">
      {media.map((item) => (
        <a
          class={`chip${item.error ? ' danger' : item.analyzed || item.analysis ? ' done' : ''}`}
          href={href(item.url)}
          target="_blank"
          rel="noopener"
          data-tip={mediaTip(item)}
        >
          <Icon name={item.contentType} size={14} />
        </a>
      ))}
    </span>
  );
}

function mediaTip(item: PostPreview['media'][number]): string {
  const label = item.contentType[0]!.toUpperCase() + item.contentType.slice(1);
  if (item.error) return `${label} · failed: ${item.error}`;
  return item.analyzed || item.analysis ? `${label} · analyzed` : label;
}

export function Links({ links }: { links: string[] }) {
  if (links.length === 0) return null;
  return (
    <div class="links">
      {links.map((link) => (
        <a href={link} target="_blank" rel="noopener" data-tip={link}>
          <Icon name="link" size={12} />
          {linkLabel(link)}
        </a>
      ))}
    </div>
  );
}

const MAX_LINK_LABEL = 32;

export function linkLabel(url: string): string {
  let label = url;
  try {
    const parsed = new URL(url);
    label = parsed.hostname.replace(/^www\./, '') + parsed.pathname.replace(/\/$/, '');
  } catch {
    // Keep the raw text.
  }
  return label.length > MAX_LINK_LABEL ? `${label.slice(0, MAX_LINK_LABEL - 1)}…` : label;
}

function analysisText(text: string | null, watchUrl: string | null) {
  if (!text || !watchUrl) return text;
  return text.split(/(\r\n|\r|\n)/u).map((line) => {
    const heading = /^([\t ]*)\*\*([^*]+)\*\*([\t ]*)$/u.exec(line);
    if (!heading || !heading[2]!.trim()) return withTimestamps(line, watchUrl);
    return [heading[1], <strong>{withTimestamps(heading[2]!, watchUrl)}</strong>, heading[3]];
  });
}

function withTimestamps(text: string, watchUrl: string) {
  return text.split(timestampPattern).map((part, index) => {
    if (index % 2 === 0) return part;
    const seconds = timestampSeconds(part);
    if (!Number.isSafeInteger(seconds)) return part;
    return <TimestampLink watchUrl={watchUrl} seconds={seconds} label={part} />;
  });
}

/** Category chips, each opening the feed of its category. */
function Tags({ categories }: { categories: string[] }) {
  if (categories.length === 0) return null;
  return (
    <div class="tags">
      {categories.map((category) => (
        <a class="tag" href={`/?${new URLSearchParams({ category })}`}>
          {category}
        </a>
      ))}
    </div>
  );
}

/** The analysis; `tags: false` where the page shows the categories already. */
export function Result({ post, tags = true }: { post: PostPreview; tags?: boolean }) {
  const watchUrl = youtubeWatchUrl(post);
  const analyzed = post.media.filter(
    (item) => item.analysis && (!post.article || item.contentType !== 'video'),
  );
  return (
    <section class="result">
      {tags ? <Tags categories={post.categories} /> : null}
      {post.article ? (
        <ArticleBrief post={post} article={post.article} />
      ) : (
        <div class="summary">{analysisText(post.summary, watchUrl)}</div>
      )}
      {/* An article is the media analysis: no second copy of it below. */}
      {analyzed.length > 0 ? (
        <details class="media-analysis">
          <summary>
            {analyzed.length === 1 ? 'Media analysis' : `Media analysis (${analyzed.length})`}
          </summary>
          {analyzed.map((item) => (
            <div class="media-item">
              <a href={href(item.url)} target="_blank" rel="noopener">
                <Icon name={item.contentType} size={14} />
              </a>
              <div>{analysisText(item.analysis, watchUrl)}</div>
            </div>
          ))}
        </details>
      ) : null}
    </section>
  );
}
