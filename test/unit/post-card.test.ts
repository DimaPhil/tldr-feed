import { describe, expect, it } from 'vitest';
import { PostCard } from '../../src/web/views/components/post-card.js';
import type { Post } from '../../src/domain/models.js';
import { youtubePosts } from '../../src/sources/youtube/youtube-mapper.js';

const [source] = youtubePosts([
  {
    snippet: { title: 'Demo', description: '', publishedAt: '2026-01-01' },
    contentDetails: { videoId: 'a-b_Cd01234' },
  },
]);
const video = {
  ...source!.media[0]!,
  id: 1,
  position: 0,
  jobId: null,
  analysis: '[03:04]',
  error: null,
};
const post: Post = {
  ...source!,
  id: 1,
  channelId: 1,
  status: 'done',
  summary: '[02:03]',
  categories: [],
  error: null,
  analysisRun: 1,
  claimToken: 1,
  attempts: 1,
  forceFresh: false,
  analyzedAt: null,
  article: null,
  frames: [],
  transcript: null,
  media: [video],
};
const render = (changes: Partial<Post>) => PostCard({ post: { ...post, ...changes } }).toString();

describe('YouTube summary timestamps', () => {
  it('renders only whole-line headings in both views, retaining spacing, escaping and seek links', () => {
    const literal =
      'Inline **bold**; <b>x</b>\n**one** and **two**\n***three***\n** **\n**open\nclose**';
    const text = ` \t**The midterm-year correction** \r\n\r\n**<script> [02:03]**\n${literal}`;
    const html = render({ summary: text, media: [{ ...video, analysis: text }] });
    expect(html.split(' \t<strong>The midterm-year correction</strong> \r\n\r\n')).toHaveLength(3);
    expect(html.split('<strong>&lt;script&gt; <a class="timestamp"')).toHaveLength(3);
    expect(
      html.split(`[02:03]</a></strong>\n${literal.replace('<b>x</b>', '&lt;b&gt;x&lt;/b&gt;')}`),
    ).toHaveLength(3);
  });

  it('uses canonical seek links and escapes all other model output', () => {
    const html = render({
      summary: '<script>x</script> [02:03](javascript:alert(1)) [1:02:03] [00:00]',
    });
    for (const seconds of [123, 3723, 0])
      expect(html).toContain(`href="${post.url}&amp;t=${seconds}s"`);
    expect(html).toContain('&lt;script&gt;x&lt;/script&gt;');
    expect(html).not.toContain('href="javascript:');
    expect(html).toContain('[02:03]</a>(javascript:alert(1))');
    expect(html).toContain(`href="${post.url}&amp;t=184s"`);
  });

  it('leaves malformed, overflowing and unbracketed times alone', () => {
    const summary = '02:03 [01:90] [1:60:00] [01:2] [999999999999999999999:00]';
    expect(render({ summary })).toContain(`<div class="summary">${summary}</div>`);
  });

  it('leaves non-YouTube, mismatched and ambiguous posts alone', () => {
    for (const changes of [
      { media: [{ ...video, source: { kind: 'http' as const, uri: post.url } }] },
      { media: [{ ...video, source: { kind: 'youtube' as const, uri: 'https://example.org' } }] },
      { media: [{ ...video, contentType: 'audio' as const }] },
      { media: [video, video] },
      { media: [{ ...video, url: 'https://example.org' }] },
      { url: 'https://example.org' },
      { externalId: 'a-b_Cd01234&extra=true' },
    ]) {
      const html = render({ ...changes, summary: '**Heading**\n[02:03]' });
      expect(html).toContain('<div class="summary">**Heading**\n[02:03]</div>');
      expect(html).not.toContain('class="timestamp"');
    }
  });
});
