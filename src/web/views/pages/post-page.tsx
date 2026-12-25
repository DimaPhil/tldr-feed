import { formatDuration, languageName } from '../../../article/transcript.js';
import type { PostNeighbors } from '../../../db/posts-repo.js';
import { type Channel, type Post, type Section, STOPPED_ERROR } from '../../../domain/models.js';
import type { PublishBadge } from '../../../domain/showcase.js';
import { mediaProviderLabel } from '../../../media-ingest/media-providers.js';
import { PostHeader } from '../components/article-frame.js';
import { Icon } from '../components/icon.js';
import {
  AnalyzeButton,
  JobLink,
  Links,
  PENDING,
  Result,
  StatusBadge,
  StopButton,
  finishedJobId,
  href,
  isRetrying,
  jobUrl,
  linkLabel,
  mediaJobId,
  postHeadline,
  postUrl,
  retryTip,
} from '../components/post-card.js';
import { PublishButton } from '../components/publish-button.js';
import { TimeAgo } from '../components/time-ago.js';
import { Layout } from '../layout.js';

export interface PostViewProps {
  post: Post;
  channel: Channel;
  sections: Section[];
  neighbors: PostNeighbors;
  /** The showcases the post can be published on; none: no Publish button. */
  badges?: PublishBadge[] | undefined;
}

export function PostPage(props: PostViewProps) {
  return (
    <Layout title={postHeadline(props.post)} section="feed">
      <PostView {...props} />
    </Layout>
  );
}

/**
 * One post: where it is from, its state and actions, its text, analysis, media with their Media
 * Ingest jobs, and how it was analyzed. While its analysis is pending it refreshes itself.
 */
export function PostView({ post, channel, sections, neighbors, badges }: PostViewProps) {
  const pending = PENDING.has(post.status);
  const polling = pending
    ? {
        'hx-get': `/posts/${post.id}/view`,
        'hx-trigger': `${isRetrying(post) ? 'every 30s' : 'every 3s'} [document.visibilityState === 'visible']`,
        'hx-swap': 'outerHTML',
      }
    : {};
  const job = finishedJobId(post) ?? mediaJobId(post);
  const thumbnail = post.media.find((item) => item.thumbnailUrl);
  // As on the card: a post that is only a link (a saved page) shows that link.
  const links = post.links.filter((link) => (link !== post.url || !post.text) && href(link));
  return (
    <article id="post-view" class="post-page" data-status={post.status} {...polling}>
      <PostHeader post={post} channel={channel} sections={sections} current="post" />
      <div class="post-actions">
        <StatusBadge post={post} />
        {post.status === 'done' && post.analyzedAt ? (
          <span class="muted">
            Analyzed <TimeAgo date={post.analyzedAt} />
          </span>
        ) : null}
        <span class="spacer"></span>
        <a class="btn" href={href(post.url)} target="_blank" rel="noopener">
          <Icon name="external" />
          Original
        </a>
        {job ? (
          <a class="btn" href={jobUrl(job)} target="_blank" rel="noopener">
            <Icon name="job" />
            Media Ingest job
          </a>
        ) : null}
        <PublishButton postId={post.id} badges={badges} />
        {pending ? <StopButton post={post} target="#post-view" /> : null}
        <AnalyzeButton post={post} target="#post-view" />
      </div>
      {post.status === 'failed' && post.error && post.error !== STOPPED_ERROR ? (
        <p class="post-error">{post.error}</p>
      ) : isRetrying(post) ? (
        <p class="post-error muted">{retryTip(post)}</p>
      ) : null}
      {post.text || thumbnail || links.length ? (
        <section class={thumbnail ? 'post-source with-thumb' : 'post-source'}>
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
            {/* As on the card: a long description opens on click, so the result stays in view. */}
            {post.text ? <div class="post-text clamp">{post.text}</div> : null}
            <Links links={links} />
          </div>
        </section>
      ) : null}
      {post.summary || post.article ? <Result post={post} tags={false} /> : null}
      <MediaList post={post} />
      <RunFacts post={post} />
      <nav class="post-nav" aria-label={`More from ${channel.title}`}>
        {neighbors.newer ? <a href={postUrl({ id: neighbors.newer })}>← Newer</a> : <span></span>}
        <a class="muted" href={`/channels/${channel.id}`}>
          {channel.title}
        </a>
        {neighbors.older ? <a href={postUrl({ id: neighbors.older })}>Older →</a> : <span></span>}
      </nav>
    </article>
  );
}

/** Each media item: what it is, where it lives, how its analysis went and its job. */
function MediaList({ post }: { post: Post }) {
  if (post.media.length === 0) return null;
  const videos = post.media.filter((item) => item.contentType === 'video');
  return (
    <section class="post-section">
      <h2>Media</h2>
      <ul class="media-list">
        {post.media.map((item) => (
          <li>
            <Icon name={item.contentType} size={14} />
            <a href={href(item.url)} target="_blank" rel="noopener" data-tip={item.url}>
              {videos.length > 1 && item.contentType === 'video'
                ? `Video ${videos.indexOf(item) + 1} · `
                : ''}
              {linkLabel(item.url)}
            </a>
            <span class="spacer"></span>
            <JobLink jobId={item.jobId}>
              {item.jobPending && post.status === 'running' ? (
                <span class="badge running">
                  <span class="spinner"></span>Analyzing
                </span>
              ) : item.error ? (
                <span class="badge danger">Failed</span>
              ) : item.analysis ? (
                <span class="badge ok">Analyzed</span>
              ) : (
                <span class="badge">Not analyzed</span>
              )}
            </JobLink>
            {item.error ? <p class="post-error">{item.error}</p> : null}
          </li>
        ))}
      </ul>
    </section>
  );
}

/** How the result was made, as far as it is recorded (a video article's transcript says). */
function RunFacts({ post }: { post: Post }) {
  const { transcript } = post;
  if (!transcript) return null;
  const facts: [string, string][] = [];
  if (transcript.writer)
    facts.push([
      'Written by',
      `${mediaProviderLabel(transcript.writer)}${transcript.writerModel ? ` (${transcript.writerModel})` : ''}`,
    ]);
  if (transcript.engine) facts.push(['Transcript by', transcript.engine]);
  if (transcript.language) facts.push(['Spoken language', languageName(transcript.language)]);
  facts.push(['Video', formatDuration(transcript.durationMs)]);
  return (
    <section class="post-section">
      <h2>Analysis</h2>
      <dl class="facts">
        {facts.map(([label, value]) => (
          <>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </>
        ))}
      </dl>
    </section>
  );
}
