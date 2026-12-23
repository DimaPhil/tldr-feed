import type { Channel, Post, PostPreview } from '../domain/models.js';
import { isAlbumSource } from '../lib/album-sources.js';
import { isHttpUrl } from '../lib/links.js';
import {
  timestampPattern,
  timestampSeconds,
  youtubeWatchUrl,
} from '../sources/youtube/timestamps.js';
import { type Article, formatTimestamp } from './article.js';

const MAX_TITLE = 120;

const oneLine = (text: string) => text.replace(/\s+/gu, ' ').trim();
/** Text inside `[...]` of a link or image. */
const label = (text: string) => oneLine(text).replace(/[[\]\\]/gu, '\\$&');
/** A URL inside `(...)` of a link or image. */
const target = (url: string) =>
  url.replace(/[\s()<>]/gu, (char) => `%${char.charCodeAt(0).toString(16).padStart(2, '0')}`);
const link = (text: string, url: string) => `[${label(text)}](${target(url)})`;

/** What a post is called: its article's title, else the first line of its text. */
export function postTitle(
  post: Pick<PostPreview, 'id' | 'title' | 'text'> & { article: Pick<Article, 'title'> | null },
): string {
  // A name given by hand wins over the article's own.
  const title = post.title ?? post.article?.title ?? oneLine(post.text.trim().split('\n')[0] ?? '');
  if (!title) return `Post ${post.id}`;
  return title.length > MAX_TITLE ? `${title.slice(0, MAX_TITLE - 1)}…` : title;
}

/**
 * A post's analysis as Markdown, for agents: the article with its figures, or the plain summary
 * and original text of any other analysed post, under the same heading and source line. Model and
 * source text is passed through as written. Every position in the video links there; image and
 * page links are absolute under `origin`. Null when the post has no analysis.
 */
export function postMarkdown(
  post: Post,
  channel: Pick<Channel, 'title'>,
  origin: string,
): string | null {
  const { article } = post;
  if (!article && !post.summary) return null;
  const watchUrl = youtubeWatchUrl(post);
  const at = (atMs: number) => {
    const stamp = formatTimestamp(atMs);
    return watchUrl ? `[${stamp}](${watchUrl}&t=${Math.floor(atMs / 1000)}s)` : `[${stamp}]`;
  };
  const source = [
    oneLine(channel.title),
    post.publishedAt.toISOString().slice(0, 10),
    isHttpUrl(post.url) ? link(watchUrl ? 'Watch the video' : 'Original post', post.url) : '',
    article ? link('Article page', `${origin}/posts/${post.id}/article`) : '',
    post.transcript ? link('Transcript', `${origin}/posts/${post.id}/transcript.md`) : '',
  ];
  const head = [
    `# ${oneLine(postTitle(post))}`,
    source.filter(Boolean).join(' · '),
    post.categories.length > 0 ? `Categories: ${post.categories.join(', ')}` : '',
    "_Machine-written retelling of the source, not a transcript or the author's words._",
  ];
  const body = article
    ? [
        article.dek,
        article.takeaways.length > 0 ? '## Takeaways' : '',
        article.takeaways
          .map((item) => {
            const name = oneLine(item.label);
            return `- ${name ? `**${name}:** ` : ''}${oneLine(item.text)} ${at(item.atMs)}`;
          })
          .join('\n'),
        ...article.sections.flatMap(({ heading, atMs, paragraphs, figure }) => [
          `## ${oneLine(heading)} ${at(atMs)}`,
          ...paragraphs,
          // As on the page: a figure whose frame was not stored is not shown.
          ...(figure && post.frames.some((frame) => frame.frameId === figure.frameId)
            ? [
                `![${label(figure.alt)}](${origin}/frames/${figure.frameId}.webp)`,
                `${oneLine(figure.caption)} ${at(figure.atMs)}`.trim(),
              ]
            : []),
        ]),
        article.audience,
      ]
    : ['## Summary', watchUrl ? linkTimestamps(post.summary!, watchUrl) : post.summary!];
  if (article && isAlbumSource(post.channelProvider)) {
    for (const item of post.media) {
      if (item.contentType !== 'video' && item.analysis?.trim())
        body.push(`## Attachment ${item.position + 1} (${item.contentType})`, item.analysis);
    }
  }
  if ((!article || isAlbumSource(post.channelProvider)) && post.text.trim())
    body.push('## Original text', post.text);
  return `${[...head, ...body]
    .map((block) => block.trim())
    .filter(Boolean)
    .join('\n\n')}\n`;
}

/** `[m:ss]` positions in free text become links into the video. */
function linkTimestamps(text: string, watchUrl: string): string {
  return text
    .split(timestampPattern)
    .map((part, index) => (index % 2 ? `${part}(${watchUrl}&t=${timestampSeconds(part)}s)` : part))
    .join('');
}
