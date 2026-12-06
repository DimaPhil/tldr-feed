import path from 'node:path';
import { serveStatic } from '@hono/node-server/serve-static';
import { type Context, Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { UserError } from '../lib/errors.js';
import { HTMX_FILE, PUBLIC_DIR, cacheControl } from './assets.js';
import { csrfGuard } from './csrf-guard.js';
import type { WebDeps } from './deps.js';
import { apiRoutes } from './routes/api-routes.js';
import { adminRoutes } from './routes/admin-routes.js';
import { channelsRoutes } from './routes/channels-routes.js';
import { postsRoutes } from './routes/posts-routes.js';
import { promptsRoutes } from './routes/prompts-routes.js';
import { sectionsRoutes } from './routes/sections-routes.js';

function onFound(_path: string, c: Context): void {
  c.header('Cache-Control', cacheControl(c.req.query('v')));
}

export function createApp(deps: WebDeps): Hono {
  const app = new Hono();

  // Before the CSRF guard: the API is read-only and answers every method itself, in JSON.
  app.route('/api/v1', apiRoutes(deps));
  app.use(csrfGuard());
  app.get('/healthz', (c) => c.json({ ok: true }));
  // Browsers and feed readers probe the root path regardless of <link rel="icon">.
  app.get(
    '/favicon.ico',
    serveStatic({
      path: path.relative(process.cwd(), path.join(PUBLIC_DIR, 'favicon.ico')),
      onFound,
    }),
  );
  app.get(
    '/static/vendor/htmx.min.js',
    serveStatic({ path: path.relative(process.cwd(), HTMX_FILE), onFound }),
  );
  app.use(
    '/static/*',
    serveStatic({
      root: path.relative(process.cwd(), PUBLIC_DIR),
      rewriteRequestPath: (p) => p.replace(/^\/static/, ''),
      onFound,
    }),
  );

  app.route('/', channelsRoutes(deps));
  app.route('/', postsRoutes(deps));
  app.route('/', promptsRoutes(deps));
  app.route('/', sectionsRoutes(deps));
  app.route('/', adminRoutes(deps));

  app.onError((error, c) => {
    if (error instanceof HTTPException) return error.getResponse();
    if (error instanceof UserError) return c.text(error.message, 422);
    if ((error as { code?: string }).code === '23505') return c.text('Already exists', 409);
    console.error(error);
    return c.text(error.message || 'Unexpected error', 500);
  });

  return app;
}
