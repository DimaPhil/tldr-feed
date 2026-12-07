import type { Article } from '../../../article/article.js';
import type { Channel, Post } from '../../../domain/models.js';
import { youtubeWatchUrl } from '../../../sources/youtube/timestamps.js';
import { AtLink, FrameImage, Inline, Takeaways, articleUrl } from '../components/article.js';
import { ArticleFooter, ArticleHeader } from '../components/article-frame.js';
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
        <ArticleHeader post={post} channel={channel} current="article" />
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
        <ArticleFooter post={post} />
      </article>
    </Layout>
  );
}
