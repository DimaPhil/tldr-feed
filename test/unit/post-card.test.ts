import { describe, expect, it } from 'vitest';
import { PostCard } from '../../src/web/views/components/post-card.js';
import { type Post, STOPPED_ERROR } from '../../src/domain/models.js';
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
  channelProvider: 'youtube',
  title: null,
  status: 'done',
  summary: '[02:03]',
  categories: [],
  error: null,
  analysisRun: 1,
  claimToken: 1,
  attempts: 1,
  retryAt: null,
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

describe('Retry badge', () => {
  it('shows the next run, when it starts and why', () => {
    const html = render({
      status: 'queued',
      attempts: 2,
      retryAt: new Date(Date.now() + 29.5 * 60_000),
      error: 'Media analysis failed — video #1: boom',
    });
    expect(html).toContain('>Retry 3/4</span>');
    expect(html).toContain(
      'Run 2 of 4 failed with an error marked temporary.\nRun 3 starts in 30 min.',
    );
    expect(html).toContain('video #1: boom');
  });

  it('says when the next run is the last one', () => {
    const html = render({ status: 'queued', attempts: 3, retryAt: null, error: 'boom' });
    expect(html).toContain('>Retry 4/4</span>');
    expect(html).toContain('Run 4 starts shortly; if it fails too, the post fails.');
  });

  it('shows a stream as waiting, not as a failed run', () => {
    const html = render({
      status: 'queued',
      attempts: 0,
      retryAt: new Date(Date.now() + 14.5 * 60_000),
      error: 'The stream is live.',
    });
    expect(html).toContain('>Waiting</span>');
    expect(html).toContain(
      'The stream is live.\nIts recording is analyzed once ready; next check in 15 min.',
    );
    expect(html).toContain('data-tip="Check now"');
    expect(html).toContain('every 30s');
    expect(html).not.toContain('Retry');
  });

  it('offers a stop for queued and running posts, and a retry once stopped', () => {
    for (const status of ['queued', 'running'] as const)
      expect(render({ status })).toContain(`hx-post="/posts/1/stop"`);
    const stopped = render({ status: 'failed', error: STOPPED_ERROR });
    expect(stopped).not.toContain('/stop"');
    expect(stopped).toContain('>Stopped</span>');
    expect(stopped).toContain('data-tip="Retry"');
  });

  it('links the status badge to the Media Ingest job of the unfinished media item', () => {
    // A re-analysis keeps the earlier analysis while its new job runs.
    const media = [{ ...video, jobId: 'job-7', jobPending: true }];
    expect(render({ status: 'running', media })).toContain('href="/media-jobs/job-7"');
    const failed = [{ ...video, analysis: null, jobId: 'job-8', error: 'boom' }];
    expect(render({ status: 'failed', error: 'boom', media: failed })).toContain(
      'href="/media-jobs/job-8"',
    );
    expect(render({ status: 'running', media: [{ ...video, jobId: 'job-7' }] })).not.toContain(
      '/media-jobs/',
    );
  });
});

describe('card links', () => {
  it('opens the post from its time and name, the feed of a category from its tag', () => {
    const html = render({ categories: ['AI <x>'], title: 'Named' });
    expect(html).toContain('<a class="post-permalink" href="/posts/1" data-tip="Open the post">');
    expect(html).toContain('<a class="post-title" href="/posts/1">Named</a>');
    expect(html).toContain('<a class="tag" href="/?category=AI+%3Cx%3E">AI &lt;x&gt;</a>');
  });

  it('keeps the Media Ingest job of a finished analysis one click away', () => {
    const media = [{ ...video, jobId: 'job-9' }];
    expect(render({ media })).toContain('href="/media-jobs/job-9"');
    expect(render({ status: 'new', media })).not.toContain('/media-jobs/');
  });

  it('names the channel where posts of several are listed, and keeps naming it as it refreshes', () => {
    const channel = { id: 5, title: 'News', provider: 'telegram', avatarUrl: null };
    const html = PostCard({ post: { ...post, status: 'running' }, channel }).toString();
    expect(html).toContain('<a class="post-channel" href="/channels/5">');
    expect(html).toContain('hx-get="/posts/1/card?channel=1"');
    expect(html).toContain('hx-post="/posts/1/stop?channel=1"');
    expect(render({ status: 'running' })).toContain('hx-get="/posts/1/card"');
  });
});
