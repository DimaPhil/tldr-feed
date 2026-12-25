import { type NextRequest, NextResponse } from 'next/server';
import { platformDomain, previewSecret, proxyHostSecret, routingMode } from '@/env';
import { PREVIEW_COOKIE, PREVIEW_PARAM, readPreviewToken } from '@/preview/token';
import { SECURITY_HEADERS } from '@/routing/headers';
import { internalPath, isSiteFile, resolveHost, routeRequest } from '@/routing/host';
import { listedBySearchEngines } from '@/routing/listing';
import { PREVIEW_PREFIX, SITE_PREFIX, sitePath } from '@/routing/mode';

const NOINDEX = 'noindex, nofollow';

/** Every answer of the app carries the baseline headers, also one that never reaches a route. */
function secured(response: NextResponse): NextResponse {
  for (const [name, value] of SECURITY_HEADERS) response.headers.set(name, value);
  return response;
}

const notFound = () =>
  new NextResponse('Not found\n', {
    status: 404,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'x-robots-tag': NOINDEX },
  });

/**
 * One deployment serves the push API and every showcase. With a wildcard domain they are told
 * apart by host: the request's own `Host` header, which on Vercel is the name the platform routed
 * by. `request.nextUrl.host` is not used (a self-hosted server builds it from its own listening
 * address) and neither is any forwarded header. Without a wildcard domain they are told apart by
 * path (see `routing/mode.ts`).
 *
 * Either way a request reaches a route only through this function: the route trees are not
 * addressable on their own, except `/s/<slug>` in `path` mode, where that is the public address.
 */
export async function proxy(request: NextRequest): Promise<NextResponse> {
  return secured(await answer(request));
}

async function answer(request: NextRequest): Promise<NextResponse> {
  const hostSecret = proxyHostSecret();
  const host = resolveHost(request.headers, hostSecret);
  const decision = routeRequest({
    host,
    pathname: request.nextUrl.pathname,
    baseDomain: platformDomain(),
  });
  if (decision.kind === 'not_found') return notFound();
  if (decision.kind === 'robots')
    // Pages say for themselves whether they may be listed; only the API is off limits.
    return new NextResponse('User-agent: *\nDisallow: /api/\n', {
      headers: { 'content-type': 'text/plain; charset=utf-8' },
    });

  const url = request.nextUrl.clone();
  if (decision.kind === 'ingest') {
    if (decision.path === url.pathname) return NextResponse.next();
    url.pathname = decision.path;
    return NextResponse.rewrite(url);
  }

  // In `path` mode every showcase shares the host, so its links and its cookie carry its path.
  const base = routingMode() === 'path' ? `${SITE_PREFIX}/${decision.slug}` : '';
  const secret = previewSecret();
  const offered = url.searchParams.get(PREVIEW_PARAM);
  if (offered !== null) {
    // A preview link: keep the token in a cookie of this showcase only and drop it from the address.
    const claim = readPreviewToken(secret, offered);
    if (claim) {
      const search = new URLSearchParams(url.searchParams);
      search.delete(PREVIEW_PARAM);
      const query = search.toString();
      const https = request.headers.get('x-forwarded-proto')?.includes('https') ?? false;
      // Next.js wants an absolute address here. It is built from the same `Host` the routing
      // decision was made on, so the visitor stays on the host they asked for.
      const location = `${https ? 'https:' : url.protocol}//${host}${sitePath(
        base,
        decision.path,
      )}${query ? `?${query}` : ''}`;
      const maxAge = Math.max(1, Math.floor((claim.expiresAt.getTime() - Date.now()) / 1000));
      return new NextResponse(null, {
        status: 307,
        headers: {
          location,
          'cache-control': 'no-store',
          'x-robots-tag': NOINDEX,
          'set-cookie': `${PREVIEW_COOKIE}=${offered}; Path=${base || '/'}; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${https ? '; Secure' : ''}`,
        },
      });
    }
  }

  const previewing = readPreviewToken(secret, request.cookies.get(PREVIEW_COOKIE)?.value) !== null;
  if (previewing) {
    // Rendered per request and never stored. The page checks the token against the showcase.
    url.pathname = internalPath(PREVIEW_PREFIX, decision.slug, decision.path);
    const response = NextResponse.rewrite(url);
    response.headers.set('cache-control', 'no-store');
    response.headers.set('x-robots-tag', NOINDEX);
    return response;
  }
  const target = internalPath(SITE_PREFIX, decision.slug, decision.path);
  let response: NextResponse;
  if (target === url.pathname) response = NextResponse.next();
  else {
    url.pathname = target;
    response = NextResponse.rewrite(url);
  }
  // A file says for itself whether it may be listed. A cached page cannot set a header, so the
  // proxy sets it for every page of a showcase that is not known to ask for a listing.
  if (!isSiteFile(decision.path)) {
    const listed = await listedBySearchEngines(
      `${request.nextUrl.origin}${sitePath(base, '/robots.txt')}`,
      host!,
      Date.now(),
      hostSecret,
    );
    if (listed === false) response.headers.set('x-robots-tag', NOINDEX);
  }
  return response;
}

export const config = {
  // Compiled scripts, styles and fonts are the same for every host.
  matcher: ['/((?!_next/static/).*)'],
};
