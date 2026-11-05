import type { MiddlewareHandler } from 'hono';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Rejects cross-site writes. Every mutation in the UI is an htmx request, which carries the
 * `HX-Request` header; a cross-site form cannot set it, and a cross-site `fetch` with it needs a
 * CORS preflight this app never grants. `Sec-Fetch-Site` adds a browser-asserted check.
 */
export function csrfGuard(): MiddlewareHandler {
  return async (c, next) => {
    if (SAFE_METHODS.has(c.req.method)) return next();
    const crossSite = c.req.header('sec-fetch-site') === 'cross-site';
    if (crossSite || c.req.header('hx-request') !== 'true') return c.text('Forbidden', 403);
    return next();
  };
}
