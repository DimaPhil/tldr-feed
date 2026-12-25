import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { serveStatic } from '@hono/node-server/serve-static';
import { type Context, Hono } from 'hono';
import { compress } from 'hono/compress';
import { HTTPException } from 'hono/http-exception';
import { routePath } from 'hono/route';
import { UserError } from '../lib/errors.js';
import { errorFields, logEvent, withLogContext } from '../lib/log.js';
import { HTMX_FILE, PUBLIC_DIR, cacheControl } from './assets.js';
import { csrfGuard } from './csrf-guard.js';
import type { WebDeps } from './deps.js';
import { apiRoutes } from './routes/api-routes.js';
import { adminRoutes } from './routes/admin-routes.js';
import { channelsRoutes } from './routes/channels-routes.js';
import { digestRoutes } from './routes/digest-routes.js';
import { feedRoutes } from './routes/feed-routes.js';
import { jobsRoutes } from './routes/jobs-routes.js';
import { postsRoutes } from './routes/posts-routes.js';
import { promptsRoutes } from './routes/prompts-routes.js';
import { sectionsRoutes } from './routes/sections-routes.js';
import { showcaseRoutes } from './routes/showcase-routes.js';

function onFound(_path: string, c: Context): void {
  c.header('Cache-Control', cacheControl(c.req.query('v')));
}

export function createApp(deps: WebDeps): Hono {
  const app = new Hono();

  // Lightweight request correlation ID for tracing logs & API responses (zero DB queries).
  app.use(async (c, next) => {
    const incoming = c.req.header('x-request-id');
    const requestId = incoming && /^[\w-]{1,64}$/.test(incoming) ? incoming : randomUUID();
    c.header('X-Request-Id', requestId);
    const started = performance.now();
    await withLogContext({ requestId }, async () => {
      await next();
      const status = c.res.status;
      const route = routePath(c);
      logEvent(status >= 500 ? 'error' : route === '/healthz' ? 'debug' : 'info', 'http.request', {
        method: c.req.method,
        route,
        status,
        durationMs: Math.round(performance.now() - started),
      });
    });
  });

  app.use(compress());

  // Before the CSRF guard: the API is read-only and answers every method itself, in JSON.
  app.route('/api/v1', apiRoutes(deps));
  app.use(csrfGuard());
  // Health check MUST stay DB-free so Neon can scale to zero between Docker health probes.
  app.get('/healthz', (c) =>
    c.json({
      ok: true,
      ...(deps.queue?.stats ? { queue: deps.queue.stats() } : {}),
      ...(deps.monitor?.stats ? { monitor: deps.monitor.stats() } : {}),
      ...(deps.showcasePublisher ? { showcase: deps.showcasePublisher.stats() } : {}),
    }),
  );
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

  app.route('/', feedRoutes(deps));
  app.route('/', channelsRoutes(deps));
  app.route('/', postsRoutes(deps));
  app.route('/', jobsRoutes(deps));
  app.route('/', promptsRoutes(deps));
  app.route('/', sectionsRoutes(deps));
  app.route('/', digestRoutes(deps));
  app.route('/', showcaseRoutes(deps));
  app.route('/', adminRoutes(deps));

  app.onError((error, c) => {
    if (error instanceof HTTPException) return error.getResponse();
    if (error instanceof UserError) return c.text(error.message, 422);
    if ((error as { code?: string }).code === '23505') return c.text('Already exists', 409);
    logEvent('error', 'http.error', errorFields(error));
    return c.text(error.message || 'Unexpected error', 500);
  });

  return app;
}
