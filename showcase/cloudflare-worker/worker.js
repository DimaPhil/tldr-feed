/**
 * Cloudflare Worker wildcard host proxy for free-suffix domains (e.g. *.binder.dpdns.org) where
 * Cloudflare Universal SSL terminates wildcard TLS and forwards requests to the Vercel origin with
 * a shared-secret-authenticated logical host header.
 */
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (env.MEDIA_HOST && url.hostname.toLowerCase() === env.MEDIA_HOST.toLowerCase()) {
      return fetch(request);
    }
    const target = new URL(url.pathname + url.search, env.VERCEL_ORIGIN);
    const headers = new Headers(request.headers);
    headers.set('x-showcase-host', url.hostname);
    headers.set('x-showcase-proxy-secret', env.PROXY_HOST_SECRET);
    headers.set('x-forwarded-proto', 'https');
    headers.delete('host');
    const body = request.method === 'GET' || request.method === 'HEAD' ? undefined : request.body;
    return fetch(
      new Request(target.toString(), {
        method: request.method,
        headers,
        body,
        redirect: 'manual',
      }),
    );
  },
};
