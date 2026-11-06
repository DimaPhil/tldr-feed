import { createRequire } from 'node:module';
import path from 'node:path';
import { serveStatic } from '@hono/node-server/serve-static';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { UserError } from '../lib/errors.js';
import { csrfGuard } from './csrf-guard.js';
import type { WebDeps } from './deps.js';
import { adminRoutes } from './routes/admin-routes.js';
import { channelsRoutes } from './routes/channels-routes.js';
import { postsRoutes } from './routes/posts-routes.js';
import { promptsRoutes } from './routes/prompts-routes.js';
import { sectionsRoutes } from './routes/sections-routes.js';

const PUBLIC_DIR = path.resolve(import.meta.dirname, '../../public');
const HTMX_FILE = createRequire(import.meta.url).resolve('htmx.org/dist/htmx.min.js');

export function createApp(deps: WebDeps): Hono {
  const app = new Hono();

  app.use(csrfGuard());
  app.get('/healthz', (c) => c.json({ ok: true }));
  app.get(
    '/static/vendor/htmx.min.js',
    serveStatic({ path: path.relative(process.cwd(), HTMX_FILE) }),
  );
  app.use(
    '/static/*',
    serveStatic({
      root: path.relative(process.cwd(), PUBLIC_DIR),
      rewriteRequestPath: (p) => p.replace(/^\/static/, ''),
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
