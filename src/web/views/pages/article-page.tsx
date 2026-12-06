import type { Article } from '../../../article/article.js';
import type { Channel, Post } from '../../../domain/models.js';
import { isHttpUrl } from '../../../lib/links.js';
import { youtubeWatchUrl } from '../../../sources/youtube/timestamps.js';
import { AtLink, FrameImage, Inline, Takeaways, articleUrl } from '../components/article.js';
import { Icon } from '../components/icon.js';
import { TimeAgo } from '../components/time-ago.js';
import { Layout } from '../layout.js';

interface Props {
  post: Post;
  article: Article;
  channel: Channel;
}

/** A video's analysis as a readable article: rendered from the stored JSON, never as markup. */
export function ArticlePage({ post, article, channel }: Props) {
  const watchUrl = youtubeWatchUrl(post);
  return (
    <Layout
      title={article.title}
      section="channels"
      head={<link rel="alternate" type="text/markdown" href={`${articleUrl(post)}.md`} />}
    >
      <article
        class="article"
        lang={/^[a-z]{2,3}(-[a-z0-9]+)*$/i.test(article.language) ? article.language : undefined}
      >
        <p class="article-meta">
          <a href={`/channels/${channel.id}`}>{channel.title}</a>
          <TimeAgo date={post.publishedAt} />
          {post.categories.map((category) => (
            <span class="tag">{category}</span>
          ))}
        </p>
        <h1>{article.title}</h1>
        {article.dek ? (
          <p class="dek">
            <Inline text={article.dek} />
          </p>
        ) : null}
        <Takeaways article={article} watchUrl={watchUrl} />
        {article.sections.map((section) => (
          <section>
            <h2>
              {section.heading} <AtLink watchUrl={watchUrl} atMs={section.atMs} />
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
                  <AtLink watchUrl={watchUrl} atMs={section.figure.atMs} />
                </figcaption>
              </figure>
            ) : null}
          </section>
        ))}
        {article.audience ? (
          <p class="audience">
            <Inline text={article.audience} />
          </p>
        ) : null}
        <a
          class="btn"
          href={isHttpUrl(post.url) ? post.url : undefined}
          target="_blank"
          rel="noopener"
        >
          <Icon name="youtube" />
          Watch the video
        </a>
      </article>
    </Layout>
  );
}
