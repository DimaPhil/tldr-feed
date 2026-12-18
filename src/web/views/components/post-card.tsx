import type { Child } from 'hono/jsx';
import { MAX_ATTEMPTS, type PostPreview, STOPPED_ERROR } from '../../../domain/models.js';
import { COLLECTION_SOURCE } from '../../../lib/collections.js';
import { isHttpUrl } from '../../../lib/links.js';
import {
  timestampPattern,
  timestampSeconds,
  youtubeWatchUrl,
} from '../../../sources/youtube/timestamps.js';
import { ArticleBrief } from './article.js';
import { Icon } from './icon.js';
import { TimeAgo } from './time-ago.js';
import { TimestampLink } from './timestamp.js';

const PENDING = new Set(['queued', 'running']);

/** Source-provided links render only as http(s); anything else becomes inert. */
export const href = (url: string) => (isHttpUrl(url) ? url : undefined);

export function PostCard({ post }: { post: PostPreview }) {
  // A post held back for a retry (queued with an error) waits minutes: poll it slowly.
  const retrying = post.status === 'queued' && post.error !== null;
  const polling = PENDING.has(post.status)
    ? {
        'hx-get': `/posts/${post.id}`,
        'hx-trigger': retrying ? 'every 30s' : 'every 3s',
        'hx-swap': 'outerHTML',
      }
    : {};
  const thumbnail = post.media.find((item) => item.thumbnailUrl);
  return (
    <article class="post" id={`post-${post.id}`} data-status={post.status} {...polling}>
      <header class="post-head">
        <TimeAgo date={post.publishedAt} />
        <MediaChips media={post.media} />
        <span class="spacer"></span>
        <StatusBadge post={post} />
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
        {PENDING.has(post.status) ? <StopButton post={post} /> : null}
        <AnalyzeButton post={post} />
      </header>
      <div class={thumbnail ? 'post-body with-thumb' : 'post-body'}>
        {thumbnail ? (
          <a class="thumb" href={href(thumbnail.url)} target="_blank" rel="noopener">
            <img src={href(thumbnail.thumbnailUrl!)} alt="" loading="lazy" />
          </a>
        ) : null}
        <div>
          {post.title ? <div class="post-title">{post.title}</div> : null}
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

function AnalyzeButton({ post }: { post: PostPreview }) {
  const retrying = post.status === 'queued' && post.error !== null;
  const pending = PENDING.has(post.status) && !retrying;
  const again = post.status === 'done' || post.status === 'failed' || retrying;
  return (
    <button
      type="button"
      class="icon-btn accent"
      data-tip={
        pending
          ? 'Analysis in progress'
          : retrying
            ? 'Retry now'
            : post.error === STOPPED_ERROR
              ? 'Retry'
              : again
                ? 'Re-analyze'
                : 'Analyze'
      }
      aria-label={again ? 'Re-analyze' : 'Analyze'}
      disabled={pending}
      hx-post={`/posts/${post.id}/analyze`}
      hx-target={`#post-${post.id}`}
      hx-swap="outerHTML"
    >
      <Icon name={again ? 'refresh' : 'sparkles'} />
    </button>
  );
}

function StopButton({ post }: { post: PostPreview }) {
  return (
    <button
      type="button"
      class="icon-btn danger"
      data-tip="Stop analysis"
      aria-label="Stop analysis"
      hx-post={`/posts/${post.id}/stop`}
      hx-target={`#post-${post.id}`}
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

/** Opens a Media Ingest job's page (its timeline and error) through `/media-jobs/:id`. */
export function JobLink({ jobId, children }: { jobId: string | null; children: Child }) {
  if (!jobId) return <>{children}</>;
  return (
    <a
      class="job-link"
      href={`/media-jobs/${encodeURIComponent(jobId)}`}
      target="_blank"
      rel="noopener"
      aria-label="Open the Media Ingest job"
    >
      {children}
    </a>
  );
}

function StatusBadge({ post }: { post: PostPreview }) {
  const badge = statusBadge(post);
  return badge ? <JobLink jobId={mediaJobId(post)}>{badge}</JobLink> : null;
}

function statusBadge(post: PostPreview) {
  if (post.status === 'queued')
    return post.error ? (
      <span class="badge" data-tip={retryTip(post)}>
        Retry {post.attempts + 1}/{MAX_ATTEMPTS}
      </span>
    ) : (
      <span class="badge">Queued</span>
    );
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

/** Why a post is retried, which run comes next and when; the card re-renders every 30 s. */
export function retryTip(post: Pick<PostPreview, 'attempts' | 'retryAt' | 'error'>): string {
  const minutes = post.retryAt ? Math.ceil((post.retryAt.getTime() - Date.now()) / 60_000) : 0;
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

function Links({ links }: { links: string[] }) {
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

function Result({ post }: { post: PostPreview }) {
  const watchUrl = youtubeWatchUrl(post);
  const analyzed = post.media.filter((item) => item.analysis);
  return (
    <section class="result">
      {post.categories.length > 0 ? (
        <div class="tags">
          {post.categories.map((category) => (
            <span class="tag">{category}</span>
          ))}
        </div>
      ) : null}
      {post.article ? (
        <ArticleBrief post={post} article={post.article} />
      ) : (
        <div class="summary">{analysisText(post.summary, watchUrl)}</div>
      )}
      {/* An article is the media analysis: no second copy of it below. */}
      {analyzed.length > 0 && !post.article ? (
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
