import type { Channel, Post } from '../domain/models.js';
import { isHttpUrl } from '../lib/links.js';
import { youtubeWatchUrl } from '../sources/youtube/timestamps.js';
import { postTitle } from './article-markdown.js';
import { type Article, type ArticleResult, formatTimestamp } from './article.js';

export type TranscriptSegment = ArticleResult['segments'][number] & {
  videoNumber?: number | undefined;
};

/** What is known about a stored transcript without loading its segments. */
export interface TranscriptInfo {
  /** End of the last spoken segment: the video's length, short of a silent ending. */
  durationMs: number;
  /** Spoken language as detected, when it was. */
  language: string | null;
  /** Media Ingest provider and model that wrote the article. */
  writer: string;
  writerModel: string;
  /** Speech recognition engine, e.g. `local parakeet-tdt-v3`; empty when not reported. */
  engine: string;
}

export interface PostTranscript extends TranscriptInfo {
  segments: TranscriptSegment[];
}

export interface TranscriptParagraph {
  atMs: number;
  text: string;
  speaker?: string | undefined;
}

export interface TranscriptChapter {
  /** The article section this stretch of the video belongs to; null before the first one. */
  heading: string | null;
  atMs: number;
  paragraphs: TranscriptParagraph[];
}

const PARAGRAPH_CHARS = 500;
const MAX_PARAGRAPH_CHARS = 1000;
const PAUSE_MS = 4000;

/**
 * Recognition segments joined into readable paragraphs: a new one starts at a long pause, a
 * change of speaker, or after enough text once a sentence ends.
 */
export function transcriptParagraphs(
  segments: readonly TranscriptSegment[],
): TranscriptParagraph[] {
  const paragraphs: TranscriptParagraph[] = [];
  let current: TranscriptParagraph | null = null;
  let endMs = 0;
  for (const segment of segments) {
    const text = segment.text.replace(/\s+/gu, ' ').trim();
    if (!text) continue;
    const full =
      current !== null &&
      (current.text.length >= MAX_PARAGRAPH_CHARS ||
        (current.text.length >= PARAGRAPH_CHARS && /[.!?…。？！]["')\]]?$/u.test(current.text)));
    if (
      current === null ||
      full ||
      segment.startMs - endMs > PAUSE_MS ||
      segment.speaker !== current.speaker
    ) {
      current = { atMs: segment.startMs, text, speaker: segment.speaker };
      paragraphs.push(current);
    } else current.text += ` ${text}`;
    endMs = segment.endMs;
  }
  return paragraphs;
}

/**
 * The transcript split at the article's sections, so it reads under the same headings, in the
 * article's order. Speech keeps its order: a section starting before an earlier one (a recap
 * pointing back) owns no stretch of the video and gets no chapter.
 */
export function transcriptChapters(
  segments: readonly TranscriptSegment[],
  article: Pick<Article, 'sections'> | null,
): TranscriptChapter[] {
  // Albums have independent clocks. A silent video may leave a gap in the numbering.
  if (segments.some((segment) => segment.videoNumber !== undefined)) {
    return [...Map.groupBy(segments, (segment) => segment.videoNumber)].map(([number, items]) => ({
      heading: number === undefined ? null : `Video ${number}`,
      atMs: 0,
      paragraphs: transcriptParagraphs(items),
    }));
  }
  let latest = 0;
  const starts = (article?.sections ?? []).flatMap(({ heading, atMs }) => {
    if (atMs < latest) return [];
    latest = atMs;
    return [{ heading, atMs }];
  });
  const groups: { heading: string | null; atMs: number; segments: TranscriptSegment[] }[] = [
    { heading: null, atMs: 0, segments: [] },
    ...starts.map((start) => ({ ...start, segments: [] })),
  ];
  let index = 0;
  for (const segment of segments) {
    while (index + 1 < groups.length && groups[index + 1]!.atMs <= segment.startMs) index++;
    groups[index]!.segments.push(segment);
  }
  return groups
    .map(({ segments: own, ...chapter }) => ({ ...chapter, paragraphs: transcriptParagraphs(own) }))
    .filter((chapter) => chapter.paragraphs.length > 0);
}

/** `58 min`, `1 h 05 min`; under a minute is `1 min`. */
export function formatDuration(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  return minutes < 60
    ? `${minutes} min`
    : `${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2, '0')} min`;
}

const words = (text: string) => text.split(/\s+/u).filter(Boolean).length;

/** Minutes to read the article at 220 words a minute, at least one. */
export function readingMinutes(article: Article): number {
  const count = [
    article.dek,
    ...article.takeaways.map((item) => item.text),
    ...article.sections.flatMap((section) => [section.heading, ...section.paragraphs]),
    article.audience,
  ].reduce((sum, text) => sum + words(text), 0);
  return Math.max(1, Math.round(count / 220));
}

/** `English` for `en`; the tag itself when it is not a known language. */
export function languageName(tag: string): string {
  try {
    return new Intl.DisplayNames(['en'], { type: 'language' }).of(tag) ?? tag;
  } catch {
    return tag;
  }
}

const oneLine = (text: string) => text.replace(/\s+/gu, ' ').trim();

/**
 * The transcript as Markdown, for agents: under the article's headings, every paragraph led by a
 * link to its position in the video. Speech is passed through as recognised.
 */
export function transcriptMarkdown(
  post: Post,
  channel: Pick<Channel, 'title'>,
  transcript: PostTranscript,
  origin: string,
): string {
  const watchUrl = youtubeWatchUrl(post);
  const at = (atMs: number) => {
    const stamp = formatTimestamp(atMs);
    return watchUrl ? `[${stamp}](${watchUrl}&t=${Math.floor(atMs / 1000)}s)` : `[${stamp}]`;
  };
  const source = [
    oneLine(channel.title),
    post.publishedAt.toISOString().slice(0, 10),
    formatDuration(transcript.durationMs),
    transcript.language ? languageName(transcript.language) : '',
    isHttpUrl(post.url)
      ? `[Watch the video](${post.url.replace(/[\s()<>]/gu, encodeURIComponent)})`
      : '',
    post.article ? `[Article](${origin}/posts/${post.id}/article.md)` : '',
  ];
  const blocks = [
    `# Transcript: ${oneLine(postTitle(post))}`,
    source.filter(Boolean).join(' · '),
    '_Machine transcription of the speech: names, numbers and terms may be misheard._',
    ...transcriptChapters(transcript.segments, post.article).flatMap((chapter) => [
      chapter.heading === null ? '' : `## ${oneLine(chapter.heading)} ${at(chapter.atMs)}`,
      ...chapter.paragraphs.map(
        ({ atMs, text, speaker }) =>
          `${at(atMs)} ${speaker ? `**${oneLine(speaker)}:** ` : ''}${text}`,
      ),
    ]),
  ];
  return `${blocks.filter(Boolean).join('\n\n')}\n`;
}
