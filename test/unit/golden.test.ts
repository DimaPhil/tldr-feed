import { describe, expect, it } from 'vitest';
import { type Article, parseFrameId } from '../../src/article/article.js';
import { postMarkdown } from '../../src/article/article-markdown.js';
import { articleText } from '../../src/article/article-text.js';
import { type PostTranscript, transcriptMarkdown } from '../../src/article/transcript.js';
import type { Channel, Post } from '../../src/domain/models.js';
import { youtubePosts } from '../../src/sources/youtube/youtube-mapper.js';

const FRAME = parseFrameId('ab'.repeat(32));
const [yt] = youtubePosts([
  {
    snippet: { title: 'Demo talk', description: '', publishedAt: '2026-03-01T12:00:00Z' },
    contentDetails: { videoId: 'a-b_Cd01234' },
  },
]);

const article: Article = {
  title: 'Pushing Judgment [into] Determinism',
  dek: 'Replace prose rules with `tsc` and AST checks.',
  takeaways: [
    { label: 'Types', text: 'Make illegal states unrepresentable.', atMs: 15_000 },
    { label: 'Checks', text: 'Verify invariants automatically.', atMs: 125_000 },
  ],
  sections: [
    {
      heading: 'Codebase Shape',
      atMs: 0,
      paragraphs: ['Strong types narrow the search space.'],
      figure: {
        frameId: FRAME,
        atMs: 65_000,
        caption: 'Dependency DAG diagram',
        alt: 'Layer [DAG]',
      },
    },
  ],
  audience: 'Useful for teams using coding agents.',
  categories: ['Engineering', 'AI'],
  language: 'en',
};

const transcript: PostTranscript = {
  durationMs: 185_000,
  language: 'en',
  writer: 'codex',
  writerModel: 'gpt-5',
  engine: 'local parakeet',
  segments: [
    { startMs: 0, endMs: 4000, text: 'Welcome everyone.', speaker: 'Host' },
    { startMs: 4500, endMs: 9000, text: 'Let us talk about determinism.', speaker: 'Host' },
    { startMs: 15_000, endMs: 20_000, text: 'Types catch bugs early.', speaker: 'Guest' },
  ],
};

const channel = { id: 1, title: 'Systems Weekly', provider: 'youtube' } as Channel;

const articlePost: Post = {
  ...yt!,
  id: 42,
  channelId: 1,
  channelProvider: 'youtube',
  title: null,
  status: 'done',
  summary: articleText(article),
  categories: ['Engineering', 'AI'],
  error: null,
  analysisRun: 1,
  claimToken: 1,
  attempts: 1,
  retryAt: null,
  forceFresh: false,
  analyzedAt: new Date('2026-03-01T13:00:00Z'),
  article,
  frames: [{ frameId: FRAME, atMs: 65_000, width: 1280, height: 720 }],
  transcript: {
    durationMs: transcript.durationMs,
    language: transcript.language,
    writer: transcript.writer,
    writerModel: transcript.writerModel,
    engine: transcript.engine,
  },
  media: [{ ...yt!.media[0]!, id: 1, position: 0, jobId: 'j1', analysis: 'ok', error: null }],
};

describe('golden snapshots: agent-facing renderings', () => {
  it('articleText matches golden plain-text format', () => {
    expect(articleText(article)).toBe(
      [
        'Replace prose rules with `tsc` and AST checks.',
        '- Types: Make illegal states unrepresentable. [0:15]\n- Checks: Verify invariants automatically. [2:05]',
        'Codebase Shape [0:00]',
        'Strong types narrow the search space.',
        'Useful for teams using coding agents.',
      ].join('\n\n'),
    );
  });

  it('postMarkdown (article) matches golden Markdown twin', () => {
    expect(postMarkdown(articlePost, channel, 'https://feed.example')).toBe(
      [
        '# Pushing Judgment [into] Determinism',
        'Systems Weekly · 2026-03-01 · [Watch the video](https://www.youtube.com/watch?v=a-b_Cd01234) · [Article page](https://feed.example/posts/42/article) · [Transcript](https://feed.example/posts/42/transcript.md)',
        'Categories: Engineering, AI',
        "_Machine-written retelling of the source, not a transcript or the author's words._",
        'Replace prose rules with `tsc` and AST checks.',
        '## Takeaways',
        '- **Types:** Make illegal states unrepresentable. [0:15](https://www.youtube.com/watch?v=a-b_Cd01234&t=15s)\n- **Checks:** Verify invariants automatically. [2:05](https://www.youtube.com/watch?v=a-b_Cd01234&t=125s)',
        '## Codebase Shape [0:00](https://www.youtube.com/watch?v=a-b_Cd01234&t=0s)',
        'Strong types narrow the search space.',
        `![Layer \\[DAG\\]](https://feed.example/frames/${FRAME}.webp)`,
        'Dependency DAG diagram [1:05](https://www.youtube.com/watch?v=a-b_Cd01234&t=65s)',
        'Useful for teams using coding agents.',
      ].join('\n\n') + '\n',
    );
  });

  it('postMarkdown (plain summary) matches golden Markdown twin', () => {
    const plain: Post = {
      ...articlePost,
      id: 43,
      url: 'https://t.me/sys/43',
      text: 'Original Telegram announcement.',
      summary: 'Concise summary of the announcement.',
      article: null,
      frames: [],
      transcript: null,
      media: [],
    };
    expect(postMarkdown(plain, { title: 'Sys Channel' }, 'https://feed.example')).toBe(
      [
        '# Original Telegram announcement.',
        'Sys Channel · 2026-03-01 · [Original post](https://t.me/sys/43)',
        'Categories: Engineering, AI',
        "_Machine-written retelling of the source, not a transcript or the author's words._",
        '## Summary',
        'Concise summary of the announcement.',
        '## Original text',
        'Original Telegram announcement.',
      ].join('\n\n') + '\n',
    );
  });

  it('transcriptMarkdown matches golden transcript format', () => {
    expect(transcriptMarkdown(articlePost, channel, transcript, 'https://feed.example')).toBe(
      [
        '# Transcript: Pushing Judgment [into] Determinism',
        'Systems Weekly · 2026-03-01 · 3 min · English · [Watch the video](https://www.youtube.com/watch?v=a-b_Cd01234) · [Article](https://feed.example/posts/42/article.md)',
        '_Machine transcription of the speech: names, numbers and terms may be misheard._',
        '## Codebase Shape [0:00](https://www.youtube.com/watch?v=a-b_Cd01234&t=0s)',
        '[0:00](https://www.youtube.com/watch?v=a-b_Cd01234&t=0s) **Host:** Welcome everyone. Let us talk about determinism.',
        '[0:15](https://www.youtube.com/watch?v=a-b_Cd01234&t=15s) **Guest:** Types catch bugs early.',
      ].join('\n\n') + '\n',
    );
  });
});
