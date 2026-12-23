import { formatDuration, languageName, readingMinutes } from '../../../article/transcript.js';
import type { Channel, Post, Section } from '../../../domain/models.js';
import { isAlbumSource } from '../../../lib/album-sources.js';
import { isHttpUrl } from '../../../lib/links.js';
import { mediaProviderLabel } from '../../../media-ingest/media-providers.js';
import { youtubeWatchUrl } from '../../../sources/youtube/timestamps.js';
import { articleUrl, transcriptUrl } from './article.js';
import { Icon } from './icon.js';
import { finishedJobId, jobUrl, mediaJobId, postHeadline, postUrl } from './post-card.js';
import { TimeAgo } from './time-ago.js';

/**
 * What the post, article and transcript pages share on top: where the post is from (its
 * channel's section, which opens the feed of that section, and the channel), the title and the
 * views of the post.
 */
export function PostHeader(props: {
  post: Post;
  channel: Channel;
  sections: Section[];
  current: 'post' | 'article' | 'transcript';
}) {
  const { post, channel, sections, current } = props;
  const { article, transcript } = post;
  const section = sections.find((item) => item.id === channel.sectionId);
  const tab = (view: typeof current, url: string, label: string) => (
    <a href={url} aria-current={current === view ? 'page' : undefined}>
      {label}
    </a>
  );
  return (
    <>
      <p class="article-meta">
        <span class="crumbs">
          {section ? (
            <>
              <a href={`/?section=${section.id}`} data-tip="Posts of this section">
                {section.name}
              </a>
              <span aria-hidden="true">›</span>
            </>
          ) : null}
          <a href={`/channels/${channel.id}`}>{channel.title}</a>
          {post.topic ? (
            <>
              <span aria-hidden="true">›</span>
              <a href={`/channels/${channel.id}?topic=${post.topic.id}`}>{post.topic.title}</a>
            </>
          ) : null}
        </span>
        <TimeAgo date={post.publishedAt} />
        {article ? <span>{readingMinutes(article)} min read</span> : null}
        {transcript ? (
          <span data-tip="Up to the last spoken word">
            {formatDuration(transcript.durationMs)} video
          </span>
        ) : null}
        {post.categories.map((category) => (
          <a class="tag" href={`/?${new URLSearchParams({ category })}`}>
            {category}
          </a>
        ))}
      </p>
      <h1>{current === 'post' ? postHeadline(post, 200) : (article?.title ?? channel.title)}</h1>
      {article || transcript ? (
        <nav class="article-tabs" aria-label="Views">
          {tab('post', postUrl(post), 'Post')}
          {article ? tab('article', articleUrl(post), 'Article') : null}
          {transcript ? tab('transcript', transcriptUrl(post), 'Transcript') : null}
        </nav>
      ) : null}
    </>
  );
}

/** The way to the video and how the page was made. */
export function ArticleFooter({ post }: { post: Post }) {
  const { transcript } = post;
  const jobs = isAlbumSource(post.channelProvider)
    ? post.media.filter((item) => item.contentType === 'video').map((item) => item.jobId)
    : [finishedJobId(post) ?? mediaJobId(post)];
  const made = transcript
    ? [
        transcript.language ? `Spoken language: ${languageName(transcript.language)}` : '',
        transcript.writer
          ? `Article by ${mediaProviderLabel(transcript.writer)}${transcript.writerModel ? ` (${transcript.writerModel})` : ''}`
          : '',
        transcript.engine ? `Transcript by ${transcript.engine}` : '',
        post.analyzedAt ? `Analyzed ${post.analyzedAt.toISOString().slice(0, 10)}` : '',
      ].filter(Boolean)
    : [];
  return (
    <footer class="article-footer">
      <div class="actions">
        <a
          class="btn"
          href={isHttpUrl(post.url) ? post.url : undefined}
          target="_blank"
          rel="noopener"
        >
          {/* A saved page may hold more than its video; only YouTube's link is the video. */}
          {youtubeWatchUrl(post) ? (
            <>
              <Icon name="youtube" />
              Watch the video
            </>
          ) : (
            <>
              <Icon name="external" />
              Open the original
            </>
          )}
        </a>
        {jobs.map((job, index) =>
          job ? (
            <a class="btn ghost" href={jobUrl(job)} target="_blank" rel="noopener">
              <Icon name="job" />
              {jobs.length > 1 ? `Video ${index + 1} job` : 'Media Ingest job'}
            </a>
          ) : null,
        )}
        <a class="btn ghost" href={`${articleUrl(post)}.md`} data-tip="The article as Markdown">
          Markdown
        </a>
        {transcript ? (
          <a
            class="btn ghost"
            href={`${transcriptUrl(post)}.md`}
            data-tip="The transcript as Markdown"
          >
            Transcript .md
          </a>
        ) : null}
      </div>
      {made.length > 0 ? <p class="made">{made.join(' · ')}</p> : null}
    </footer>
  );
}
