import { type Article, formatTimestamp } from '../../../article/article.js';
import type { Channel, Post, Section } from '../../../domain/models.js';
import { youtubeWatchUrl } from '../../../sources/youtube/timestamps.js';
import { AtLink, FrameImage, Inline, Takeaways, articleUrl } from '../components/article.js';
import { ArticleFooter, PostHeader } from '../components/article-frame.js';
import { Layout } from '../layout.js';

interface Props {
  post: Post;
  article: Article;
  channel: Channel;
  sections: Section[];
}

/** A video's analysis as a readable article: rendered from the stored JSON, never as markup. */
export function ArticlePage({ post, article, channel, sections }: Props) {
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
        <PostHeader post={post} channel={channel} sections={sections} current="article" />
        {article.dek ? (
          <p class="dek">
            <Inline text={article.dek} />
          </p>
        ) : null}
        <Takeaways article={article} watchUrl={watchUrl} />
        {article.sections.length >= 2 ? (
          <nav class="article-toc" aria-label="Contents">
            <ol>
              {article.sections.map((section, index) => (
                <li>
                  <a href={`#section-${index + 1}`}>
                    <span class="toc-title">{section.heading}</span>
                    <span class="toc-time">{formatTimestamp(section.atMs)}</span>
                  </a>
                </li>
              ))}
            </ol>
          </nav>
        ) : null}
        {article.sections.map((section, index) => (
          <section id={`section-${index + 1}`}>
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
