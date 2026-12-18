import { formatDuration, languageName, readingMinutes } from '../../../article/transcript.js';
import type { Channel, Post } from '../../../domain/models.js';
import { isHttpUrl } from '../../../lib/links.js';
import { mediaProviderLabel } from '../../../media-ingest/media-providers.js';
import { youtubeWatchUrl } from '../../../sources/youtube/timestamps.js';
import { articleUrl, transcriptUrl } from './article.js';
import { Icon } from './icon.js';
import { TimeAgo } from './time-ago.js';

/** What the article and transcript pages share on top: where it is from, the title, the views. */
export function ArticleHeader(props: {
  post: Post;
  channel: Channel;
  current: 'article' | 'transcript';
}) {
  const { post, channel, current } = props;
  const { article, transcript } = post;
  return (
    <>
      <p class="article-meta">
        <a href={`/channels/${channel.id}`}>{channel.title}</a>
        <TimeAgo date={post.publishedAt} />
        {article ? <span>{readingMinutes(article)} min read</span> : null}
        {transcript ? (
          <span data-tip="Up to the last spoken word">
            {formatDuration(transcript.durationMs)} video
          </span>
        ) : null}
        {post.categories.map((category) => (
          <span class="tag">{category}</span>
        ))}
      </p>
      <h1>{article?.title ?? channel.title}</h1>
      {article && transcript ? (
        <nav class="article-tabs" aria-label="Views">
          <a href={articleUrl(post)} aria-current={current === 'article' ? 'page' : undefined}>
            Article
          </a>
          <a
            href={transcriptUrl(post)}
            aria-current={current === 'transcript' ? 'page' : undefined}
          >
            Transcript
          </a>
        </nav>
      ) : null}
    </>
  );
}

/** The way to the video and how the page was made. */
export function ArticleFooter({ post }: { post: Post }) {
  const { transcript } = post;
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
