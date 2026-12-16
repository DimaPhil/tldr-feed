import { type Context, Hono } from 'hono';
import { isFrameId } from '../../article/article.js';
import { postMarkdown } from '../../article/article-markdown.js';
import { transcriptMarkdown } from '../../article/transcript.js';
import { TranscriptPage } from '../views/pages/transcript-page.js';
import type { WebDeps } from '../deps.js';
import { HTTPException } from 'hono/http-exception';
import { found, intParam, renderPage, requestOrigin } from '../http-helpers.js';
import { PostCard } from '../views/components/post-card.js';
import { ArticlePage } from '../views/pages/article-page.js';

/** An `Accept` header that asks for Markdown (and does not rule it out with `q=0`). */
const wantsMarkdown = (c: Context) =>
  /\btext\/markdown\b(?!\s*;\s*q=0(?:\.0*)?\s*(?:,|$))/i.test(c.req.header('accept') ?? '');

export function postsRoutes(deps: WebDeps): Hono {
  const app = new Hono();

  app.get('/posts/:id', async (c) => {
    const post = found(await deps.posts.preview(intParam(c, 'id')));
    return c.html(<PostCard post={post} />);
  });

  /** The Markdown twin: the article, or any analysed post's summary, for agents. */
  const markdown = async (c: Context) => {
    const post = found(await deps.posts.get(intParam(c, 'id')));
    const channel = found(await deps.channels.get(post.channelId));
    const text = found(postMarkdown(post, channel, requestOrigin(c, deps.publicUrl)));
    return c.body(text, 200, { 'Content-Type': 'text/markdown; charset=utf-8', Vary: 'Accept' });
  };

  app.get('/posts/:id/article.md', markdown);

  app.get('/posts/:id/article', async (c) => {
    if (wantsMarkdown(c)) return markdown(c);
    const post = found(await deps.posts.get(intParam(c, 'id')));
    const article = found(post.article);
    const channel = found(await deps.channels.get(post.channelId));
    c.header('Vary', 'Accept');
    return renderPage(c, <ArticlePage post={post} article={article} channel={channel} />);
  });

  const transcriptMd = async (c: Context) => {
    const post = found(await deps.posts.get(intParam(c, 'id')));
    const transcript = found(await deps.posts.transcript(post));
    const channel = found(await deps.channels.get(post.channelId));
    const text = transcriptMarkdown(post, channel, transcript, requestOrigin(c, deps.publicUrl));
    return c.body(text, 200, { 'Content-Type': 'text/markdown; charset=utf-8', Vary: 'Accept' });
  };

  app.get('/posts/:id/transcript.md', transcriptMd);

  app.get('/posts/:id/transcript', async (c) => {
    if (wantsMarkdown(c)) return transcriptMd(c);
    const post = found(await deps.posts.get(intParam(c, 'id')));
    const transcript = found(await deps.posts.transcript(post));
    const channel = found(await deps.channels.get(post.channelId));
    c.header('Vary', 'Accept');
    return renderPage(
      c,
      <TranscriptPage post={post} channel={channel} segments={transcript.segments} />,
    );
  });

  /** A stored video frame; the name is its content hash, so it never changes. */
  app.get('/frames/:file', async (c) => {
    const file = c.req.param('file');
    const stem = file.endsWith('.webp') ? file.slice(0, -5) : '';
    const data = isFrameId(stem) ? await deps.frames.read(stem) : null;
    if (!data) throw new HTTPException(404);
    return c.body(data, 200, {
      'Content-Type': 'image/webp',
      'Cache-Control': 'public, max-age=31536000, immutable',
      'X-Content-Type-Options': 'nosniff',
    });
  });

  app.post('/posts/:id/stop', async (c) => {
    const id = intParam(c, 'id');
    await deps.queue.stopAnalysis({ postId: id });
    return c.html(<PostCard post={found(await deps.posts.preview(id))} />);
  });

  app.post('/posts/:id/analyze', async (c) => {
    const id = intParam(c, 'id');
    await deps.queue.enqueue(id);
    return c.html(<PostCard post={found(await deps.posts.preview(id))} />);
  });

  return app;
}
