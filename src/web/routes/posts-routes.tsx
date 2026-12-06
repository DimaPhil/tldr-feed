import { Hono } from 'hono';
import type { WebDeps } from '../deps.js';
import { HTTPException } from 'hono/http-exception';
import { found, intParam, renderPage } from '../http-helpers.js';
import { PostCard } from '../views/components/post-card.js';
import { ArticlePage } from '../views/pages/article-page.js';

export function postsRoutes(deps: WebDeps): Hono {
  const app = new Hono();

  app.get('/posts/:id', async (c) => {
    const post = found(await deps.posts.get(intParam(c, 'id')));
    return c.html(<PostCard post={post} />);
  });

  app.get('/posts/:id/article', async (c) => {
    const post = found(await deps.posts.get(intParam(c, 'id')));
    const article = found(post.article);
    const channel = found(await deps.channels.get(post.channelId));
    return renderPage(c, <ArticlePage post={post} article={article} channel={channel} />);
  });

  /** A stored video frame; the name is its content hash, so it never changes. */
  app.get('/frames/:file', async (c) => {
    const id = /^([0-9a-f]{64})\.webp$/.exec(c.req.param('file'))?.[1];
    const data = id ? await deps.frames.read(id) : null;
    if (!data) throw new HTTPException(404);
    return c.body(data, 200, {
      'Content-Type': 'image/webp',
      'Cache-Control': 'public, max-age=31536000, immutable',
      'X-Content-Type-Options': 'nosniff',
    });
  });

  app.post('/posts/:id/analyze', async (c) => {
    const id = intParam(c, 'id');
    await deps.queue.enqueue(id);
    return c.html(<PostCard post={found(await deps.posts.get(id))} />);
  });

  return app;
}
