import { Hono } from 'hono';
import type { WebDeps } from '../deps.js';
import { found, intParam } from '../http-helpers.js';
import { PostCard } from '../views/components/post-card.js';

export function postsRoutes(deps: WebDeps): Hono {
  const app = new Hono();

  app.get('/posts/:id', async (c) => {
    const post = found(await deps.posts.get(intParam(c, 'id')));
    return c.html(<PostCard post={post} />);
  });

  app.post('/posts/:id/analyze', async (c) => {
    const id = intParam(c, 'id');
    await deps.queue.enqueue(id);
    return c.html(<PostCard post={found(await deps.posts.get(id))} />);
  });

  return app;
}
