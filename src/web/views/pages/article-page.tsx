import { type Article, formatTimestamp } from '../../../article/article.js';
import type { Channel, Post, Section } from '../../../domain/models.js';
import { isAlbumSource } from '../../../lib/album-sources.js';
import { youtubeWatchUrl } from '../../../sources/youtube/timestamps.js';
import { ArticleSections, Inline, Takeaways, articleUrl } from '../components/article.js';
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
          <p class={isAlbumSource(post.channelProvider) ? 'dek summary' : 'dek'}>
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
        <ArticleSections post={post} article={article} />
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
