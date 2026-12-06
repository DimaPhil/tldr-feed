import { type Article, formatTimestamp } from './article.js';

const stamp = (atMs: number) => `[${formatTimestamp(atMs)}]`;

/**
 * Plain-text rendering of an article (stored as the post's summary, so search and text-only
 * consumers work): dek, takeaways, then each section's heading and paragraphs, with `[m:ss]`
 * positions in the video. Other renderings (HTML views, `article-markdown.ts`) sit beside this one.
 */
export function articleText(article: Article): string {
  const blocks = [
    article.dek,
    article.takeaways
      .map(
        ({ label, text, atMs }) => `- ${[label, text].filter(Boolean).join(': ')} ${stamp(atMs)}`,
      )
      .join('\n'),
    ...article.sections.flatMap(({ heading, atMs, paragraphs }) => [
      `${heading} ${stamp(atMs)}`.trim(),
      ...paragraphs,
    ]),
    article.audience,
  ];
  return blocks
    .map((block) => block.trim())
    .filter(Boolean)
    .join('\n\n');
}
