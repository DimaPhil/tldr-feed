import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PREVIEW_COOKIE, mintPreviewToken } from '@/preview/token';
import { SECURITY_HEADERS } from '@/routing/headers';
import {
  PROXY_HOST_HEADER,
  PROXY_SECRET_HEADER,
  isSitePath,
  resolveHost,
  routeRequest,
} from '@/routing/host';
import { forgetListings, listedBySearchEngines } from '@/routing/listing';
import { routingModeOf, siteAddress, sitePath, siteUrl } from '@/routing/mode';
import { proxy } from '../proxy';

const KEY = '0123456789abcdef';
const route = (host: string | null, pathname: string, baseDomain: string | undefined) =>
  routeRequest({ host, pathname, baseDomain });

describe('routing mode', () => {
  it('is path without a domain or on vercel.app, subdomain on any other domain', () => {
    expect(routingModeOf(undefined)).toBe('path');
    expect(routingModeOf('my-app.vercel.app')).toBe('path');
    expect(routingModeOf('fieldbooks.page')).toBe('subdomain');
    expect(routingModeOf('fieldbooks.dpdns.org')).toBe('subdomain');
    expect(routingModeOf('notvercel.app')).toBe('subdomain');
  });

  it('forms addresses and links for both modes', () => {
    const sub = siteAddress('subdomain', 'cooking', { domain: 'fieldbooks.dpdns.org' });
    expect(sub).toEqual({ origin: 'https://cooking.fieldbooks.dpdns.org', base: '' });
    expect(siteUrl(sub, '/')).toBe('https://cooking.fieldbooks.dpdns.org/');
    expect(siteUrl(sub, '/p/a-b')).toBe('https://cooking.fieldbooks.dpdns.org/p/a-b');
    const path = siteAddress('path', 'cooking', { domain: 'my-app.vercel.app' });
    expect(path).toEqual({ origin: 'https://my-app.vercel.app', base: '/s/cooking' });
    expect(siteUrl(path, '/')).toBe('https://my-app.vercel.app/s/cooking');
    expect(siteUrl(path, '/feed.xml')).toBe('https://my-app.vercel.app/s/cooking/feed.xml');
    expect(sitePath('', '/')).toBe('/');
    // Without a configured host the request's own origin stands in.
    expect(siteAddress('path', 'x1y', { origin: 'http://localhost:3000' }).origin).toBe(
      'http://localhost:3000',
    );
  });
});

describe('subdomain routing', () => {
  const domain = 'example.test';

  it('serves a showcase on its subdomain, also of a multi-label domain', () => {
    expect(route('cooking.example.test', '/', domain)).toEqual({
      kind: 'site',
      slug: 'cooking',
      path: '/',
    });
    expect(route('Cooking.Example.Test:3000', `/p/a-${KEY}`, domain)).toMatchObject({
      slug: 'cooking',
    });
    expect(route('momentum.fieldbooks.dpdns.org', '/t/notes', 'fieldbooks.dpdns.org')).toEqual({
      kind: 'site',
      slug: 'momentum',
      path: '/t/notes',
    });
  });

  it('serves only /v1 on the ingest host and never there on a showcase host', () => {
    expect(route('ingest.example.test', '/v1/platform', domain)).toEqual({
      kind: 'ingest',
      path: '/v1/platform',
    });
    for (const path of ['/', '/index.json', '/v1', '/api/v1/platform', '/s/cooking'])
      expect(route('ingest.example.test', path, domain).kind).toBe('not_found');
    expect(route('cooking.example.test', '/v1/platform', domain).kind).toBe('not_found');
  });

  it('answers 404 for the apex, unknown, reserved and malformed hosts', () => {
    for (const host of [
      'example.test',
      'www.example.test',
      'admin.example.test',
      'media.example.test',
      'a.b.example.test',
      'ab.example.test',
      'xn--80ak6aa92e.example.test',
      'cooking.example.test.evil.com',
      'cooking.evil.com',
      'evilexample.test',
      '-bad-.example.test',
      'cooking.example.test, ingest.example.test',
      'cooking.example.test@evil.com',
      '',
      null,
    ])
      expect(route(host, '/', domain), String(host)).toEqual({ kind: 'not_found' });
  });

  it('answers 404 for the internal route trees and for paths a showcase does not have', () => {
    for (const path of [
      '/s/cooking',
      '/s/other/p/a',
      '/preview/cooking',
      '/_next/image',
      '/t',
      '/t/a/b',
      '/t/Not_A_Slug',
      '/p/no-key',
      `/p/${KEY}x`,
      `/p/a-${KEY}/more`,
      '/index.json/x',
      '/favicon.ico',
    ])
      expect(route('cooking.example.test', path, domain), path).toEqual({ kind: 'not_found' });
    expect(isSitePath(`/p/${KEY}`)).toBe(true);
    expect(isSitePath('/search')).toBe(true);
  });
});

describe('path routing', () => {
  for (const domain of [undefined, 'my-app.vercel.app']) {
    it(`serves showcases under /s and the API under /api/v1 (${domain ?? 'no domain'})`, () => {
      const host = domain ?? 'whatever.example';
      expect(route(host, '/s/cooking', domain)).toEqual({
        kind: 'site',
        slug: 'cooking',
        path: '/',
      });
      expect(route(host, `/s/cooking/p/a-${KEY}`, domain)).toEqual({
        kind: 'site',
        slug: 'cooking',
        path: `/p/a-${KEY}`,
      });
      expect(route(host, '/api/v1/tenants/x/state', domain)).toEqual({
        kind: 'ingest',
        path: '/v1/tenants/x/state',
      });
      expect(route(host, '/robots.txt', domain)).toEqual({ kind: 'robots' });
      for (const path of [
        '/',
        '/v1/platform',
        '/preview/cooking',
        '/s',
        '/s/',
        '/s/cooking/',
        '/s/admin',
        '/s/ab',
        '/s/Cooking',
        '/s/cooking/nope',
        '/s/cooking/s/other',
        '/api',
        '/api/v2/platform',
      ])
        expect(route(host, path, domain), path).toEqual({ kind: 'not_found' });
    });
  }
});

const request = (url: string, headers: Record<string, string>) =>
  proxy(new NextRequest(url, { headers }));
const rewrite = (response: Response) => response.headers.get('x-middleware-rewrite');

/** What the app's own `/robots.txt` routes answer the proxy, by `Host` and address; else a 404. */
type AppAnswer = { status: number; headers: Record<string, string> };
const app = vi.hoisted(() => ({
  robots: new Map<string, () => { status: number; headers: Record<string, string> }>(),
  asked: [] as { url: string; host: string }[],
}));
vi.mock('@/routing/self', () => ({
  getFromApp: async (url: string, host: string) => {
    app.asked.push({ url, host });
    const answer = app.robots.get(`${host} ${url}`);
    return answer ? answer() : { status: 404, headers: { 'x-robots-tag': 'noindex, nofollow' } };
  },
}));
const { robots, asked } = app;
const hidden = (): AppAnswer => ({ status: 200, headers: { 'x-robots-tag': 'noindex, nofollow' } });
const listed = (): AppAnswer => ({ status: 200, headers: {} });

describe('proxy', () => {
  const env = { ...process.env };
  beforeEach(() => {
    robots.clear();
    asked.length = 0;
    forgetListings();
  });
  afterEach(() => {
    process.env = { ...env };
    vi.restoreAllMocks();
  });

  it('decides by Host alone: a forged X-Forwarded-Host neither opens nor moves a site', async () => {
    process.env.PLATFORM_DOMAIN = 'example.test';
    const forged = await request('http://localhost:3000/', {
      host: 'example.test',
      'x-forwarded-host': 'cooking.example.test',
      forwarded: 'host=cooking.example.test',
      'x-original-host': 'cooking.example.test',
    });
    expect(forged.status).toBe(404);
    const moved = await request('http://localhost:3000/t/notes', {
      host: 'cooking.example.test',
      'x-forwarded-host': 'other.example.test',
    });
    expect(rewrite(moved)).toBe('http://localhost:3000/s/cooking/t/notes');
    // The URL the server built for itself is not the host either.
    expect((await request('http://cooking.example.test/', { host: 'example.test' })).status).toBe(
      404,
    );
  });

  it('keeps the query on a rewrite and sends the API through untouched', async () => {
    process.env.PLATFORM_DOMAIN = 'example.test';
    const search = await request('http://localhost:3000/search?q=a+b', {
      host: 'cooking.example.test',
    });
    expect(rewrite(search)).toBe('http://localhost:3000/s/cooking/search?q=a+b');
    const api = await request('http://localhost:3000/v1/platform', { host: 'ingest.example.test' });
    expect(api.headers.get('x-middleware-next')).toBe('1');
  });

  it('in path mode serves /s/<slug> as it is and the API from /api/v1', async () => {
    delete process.env.PLATFORM_DOMAIN;
    const page = await request('http://localhost:3000/s/cooking/t/notes', {
      host: 'app.vercel.app',
    });
    expect(page.headers.get('x-middleware-next')).toBe('1');
    const api = await request('http://localhost:3000/api/v1/platform', { host: 'app.vercel.app' });
    expect(rewrite(api)).toBe('http://localhost:3000/v1/platform');
    expect(
      (await request('http://localhost:3000/v1/platform', { host: 'app.vercel.app' })).status,
    ).toBe(404);
    expect(
      (await request('http://localhost:3000/preview/cooking', { host: 'app.vercel.app' })).status,
    ).toBe(404);
  });

  it('turns a preview link into a cookie scoped to the showcase, then serves the preview tree', async () => {
    process.env.PREVIEW_SIGNING_SECRET = 'secret';
    const token = mintPreviewToken('secret', 'tenant-1', new Date(Date.now() + 60_000));

    process.env.PLATFORM_DOMAIN = 'example.test';
    const link = await request(`http://localhost:3000/?preview=${token}&x=1`, {
      host: 'cooking.example.test',
      'x-forwarded-proto': 'https',
    });
    expect(link.status).toBe(307);
    expect(link.headers.get('location')).toBe('https://cooking.example.test/?x=1');
    expect(link.headers.get('set-cookie')).toMatch(
      new RegExp(
        `^${PREVIEW_COOKIE}=${token}; Path=/; Max-Age=\\d+; HttpOnly; SameSite=Lax; Secure$`,
      ),
    );
    expect(link.headers.get('set-cookie')).not.toContain('Domain');
    const withCookie = await request('http://localhost:3000/t/notes', {
      host: 'cooking.example.test',
      cookie: `${PREVIEW_COOKIE}=${token}`,
    });
    expect(rewrite(withCookie)).toBe('http://localhost:3000/preview/cooking/t/notes');
    expect(withCookie.headers.get('cache-control')).toBe('no-store');
    expect(withCookie.headers.get('x-robots-tag')).toBe('noindex, nofollow');

    delete process.env.PLATFORM_DOMAIN;
    const pathLink = await request(`http://localhost:3000/s/cooking?preview=${token}`, {
      host: 'app.vercel.app',
      'x-forwarded-proto': 'https',
    });
    expect(pathLink.headers.get('location')).toBe('https://app.vercel.app/s/cooking');
    expect(pathLink.headers.get('set-cookie')).toContain('Path=/s/cooking;');
    const pathCookie = await request('http://localhost:3000/s/cooking', {
      host: 'app.vercel.app',
      cookie: `${PREVIEW_COOKIE}=${token}`,
    });
    expect(rewrite(pathCookie)).toBe('http://localhost:3000/preview/cooking');
  });

  it('ignores a token that is tampered with, expired or signed with another secret', async () => {
    process.env.PLATFORM_DOMAIN = 'example.test';
    process.env.PREVIEW_SIGNING_SECRET = 'secret';
    const good = mintPreviewToken('secret', 'tenant-1', new Date(Date.now() + 60_000));
    const bad = [
      `${good}x`,
      good.replace(/^v1\.[^.]/, 'v1.Z'),
      mintPreviewToken('secret', 'tenant-1', new Date(Date.now() - 1000)),
      mintPreviewToken('other-secret', 'tenant-1', new Date(Date.now() + 60_000)),
    ];
    for (const token of bad) {
      const link = await request(`http://localhost:3000/?preview=${token}`, {
        host: 'cooking.example.test',
      });
      expect(link.headers.get('set-cookie')).toBeNull();
      expect(rewrite(link)).toContain('/s/cooking');
      const cookie = await request('http://localhost:3000/', {
        host: 'cooking.example.test',
        cookie: `${PREVIEW_COOKIE}=${token}`,
      });
      expect(rewrite(cookie)).toBe('http://localhost:3000/s/cooking');
    }
  });

  it('puts the baseline security headers on everything it answers', async () => {
    process.env.PLATFORM_DOMAIN = 'example.test';
    process.env.PREVIEW_SIGNING_SECRET = 'secret';
    const token = mintPreviewToken('secret', 'tenant-1', new Date(Date.now() + 60_000));
    const answers = [
      await request('http://localhost:3000/', { host: 'example.test' }),
      await request('http://localhost:3000/', { host: 'cooking.example.test' }),
      await request('http://localhost:3000/index.json', { host: 'cooking.example.test' }),
      await request('http://localhost:3000/v1/platform', { host: 'ingest.example.test' }),
      await request(`http://localhost:3000/?preview=${token}`, { host: 'cooking.example.test' }),
      await request('http://localhost:3000/', {
        host: 'cooking.example.test',
        cookie: `${PREVIEW_COOKIE}=${token}`,
      }),
    ];
    delete process.env.PLATFORM_DOMAIN;
    answers.push(await request('http://localhost:3000/robots.txt', { host: 'app.vercel.app' }));
    expect(answers.map((answer) => answer.status)).toEqual([404, 200, 200, 200, 307, 200, 200]);
    for (const answer of answers) {
      expect(answer.headers.get('x-content-type-options')).toBe('nosniff');
      expect(answer.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
      expect(answer.headers.get('content-security-policy')).toBe(
        "frame-ancestors 'none'; base-uri 'self'; object-src 'none'",
      );
    }
    expect(SECURITY_HEADERS).toHaveLength(3);
  });

  it('sends X-Robots-Tag with the pages of a hidden showcase and not with a listed one’s', async () => {
    process.env.PLATFORM_DOMAIN = 'example.test';
    robots.set('hidden.example.test http://localhost:3000/robots.txt', hidden);
    robots.set('listed.example.test http://localhost:3000/robots.txt', listed);
    for (const path of ['/', '/t/notes', `/p/a-${KEY}`]) {
      const ofHidden = await request(`http://localhost:3000${path}`, {
        host: 'hidden.example.test',
        cookie: 'session=1',
      });
      expect(ofHidden.headers.get('x-robots-tag'), path).toBe('noindex, nofollow');
      expect(rewrite(ofHidden)).toBe(`http://localhost:3000/s/hidden${path === '/' ? '' : path}`);
      const ofListed = await request(`http://localhost:3000${path}`, {
        host: 'listed.example.test',
      });
      expect(ofListed.headers.get('x-robots-tag'), path).toBeNull();
    }
    // A showcase that is not served has nothing to list either.
    const unknown = await request('http://localhost:3000/', { host: 'nobody.example.test' });
    expect(unknown.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    // The app is asked at its own address with the visitor's host, and what a live showcase
    // answers is kept: three pages each, one question each.
    expect(asked).toEqual([
      { url: 'http://localhost:3000/robots.txt', host: 'hidden.example.test' },
      { url: 'http://localhost:3000/robots.txt', host: 'listed.example.test' },
      { url: 'http://localhost:3000/robots.txt', host: 'nobody.example.test' },
    ]);

    // A file says so itself, and the question the proxy asks is such a file: it is not asked again.
    asked.length = 0;
    for (const file of ['/robots.txt', '/index.json', '/search', '/feed.xml', '/sitemap.xml']) {
      const answer = await request(`http://localhost:3000${file}`, { host: 'other.example.test' });
      expect(answer.headers.get('x-robots-tag'), file).toBeNull();
    }
    expect(asked).toEqual([]);

    delete process.env.PLATFORM_DOMAIN;
    robots.set('app.vercel.app http://localhost:3000/s/hidden/robots.txt', hidden);
    robots.set('app.vercel.app http://localhost:3000/s/listed/robots.txt', listed);
    const pathHidden = await request('http://localhost:3000/s/hidden', { host: 'app.vercel.app' });
    expect(pathHidden.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    const pathListed = await request('http://localhost:3000/s/listed/t/notes', {
      host: 'app.vercel.app',
    });
    expect(pathListed.headers.get('x-robots-tag')).toBeNull();
  });

  it('follows a change within a minute, asks at once when a showcase goes live, and claims nothing it could not learn', async () => {
    const url = 'http://localhost:3000/robots.txt';
    const key = `cooking.example.test ${url}`;
    const at = (seconds: number) =>
      listedBySearchEngines(url, 'cooking.example.test', seconds * 1000);

    // Not served yet: hidden, and asked again on the next request.
    expect(await at(0)).toBe(false);
    robots.set(key, listed);
    expect(await at(1)).toBe(true);
    robots.set(key, hidden);
    expect(await at(60)).toBe(true);
    expect(await at(61)).toBe(false);
    expect(asked).toHaveLength(3);

    // The app cannot be asked: what was known last stands, and the app gets a rest.
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    robots.set(key, () => ({ status: 500, headers: {} }));
    expect(await at(200)).toBe(false);
    expect(await at(210)).toBe(false);
    expect(asked).toHaveLength(4);
    robots.set(key, listed);
    expect(await at(215)).toBe(true);

    // Never known and not learnable, or a 404 that is not this app's: no header either way.
    process.env.PLATFORM_DOMAIN = 'example.test';
    robots.set('fresh.example.test http://localhost:3000/robots.txt', () => {
      throw new Error('connection refused');
    });
    robots.set('other.example.test http://localhost:3000/robots.txt', () => ({
      status: 404,
      headers: {},
    }));
    for (const slug of ['fresh', 'other']) {
      const page = await request('http://localhost:3000/', { host: `${slug}.example.test` });
      expect(page.headers.get('x-robots-tag'), slug).toBeNull();
      expect(rewrite(page)).toBe(`http://localhost:3000/s/${slug}`);
    }
    expect(logged).toHaveBeenCalledTimes(3);
  });

  it('asks the app with the visitor’s Host, which the server does not know itself by', async () => {
    const { getFromApp } = await vi.importActual<typeof import('@/routing/self')>('@/routing/self');
    const seen: (string | undefined)[] = [];
    const server = createServer((incoming, outgoing) => {
      seen.push(`${incoming.method} ${incoming.headers.host}${incoming.url}`);
      outgoing.writeHead(200, { 'x-robots-tag': 'noindex, nofollow' }).end('User-agent: *\n');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const answer = await getFromApp(
        `http://127.0.0.1:${port}/robots.txt`,
        'cooking.example.test',
        2000,
      );
      expect(answer.status).toBe(200);
      expect(answer.headers['x-robots-tag']).toBe('noindex, nofollow');
      expect(seen).toEqual(['GET cooking.example.test/robots.txt']);
    } finally {
      server.close();
    }
    await expect(
      getFromApp('http://127.0.0.1:1/robots.txt', 'x.example.test', 2000),
    ).rejects.toThrow();
  });

  it('accepts X-Showcase-Host only when PROXY_HOST_SECRET matches in constant time', async () => {
    expect(
      resolveHost(
        new Headers({ host: 'origin.vercel.app', [PROXY_HOST_HEADER]: 'cooking.example.test' }),
        undefined,
      ),
    ).toBe('origin.vercel.app');
    expect(
      resolveHost(
        new Headers({
          host: 'origin.vercel.app',
          [PROXY_HOST_HEADER]: 'cooking.example.test',
          [PROXY_SECRET_HEADER]: 'wrong-secret',
        }),
        'right-secret',
      ),
    ).toBe('origin.vercel.app');
    expect(
      resolveHost(
        new Headers({
          host: 'origin.vercel.app',
          [PROXY_HOST_HEADER]: 'cooking.example.test',
          [PROXY_SECRET_HEADER]: 'right-secret',
        }),
        'right-secret',
      ),
    ).toBe('cooking.example.test');

    process.env.PLATFORM_DOMAIN = 'example.test';
    process.env.PROXY_HOST_SECRET = 'edge-proxy-secret';
    try {
      // Spoofed header without secret hits origin.vercel.app -> 404.
      const spoofed = await request('http://localhost:3000/', {
        host: 'origin.vercel.app',
        [PROXY_HOST_HEADER]: 'cooking.example.test',
      });
      expect(spoofed.status).toBe(404);

      // Valid proxy secret routes cleanly to cooking and ingest.
      const site = await request('http://localhost:3000/', {
        host: 'origin.vercel.app',
        [PROXY_HOST_HEADER]: 'cooking.example.test',
        [PROXY_SECRET_HEADER]: 'edge-proxy-secret',
      });
      expect(rewrite(site)).toBe('http://localhost:3000/s/cooking');

      const ingest = await request('http://localhost:3000/v1/platform', {
        host: 'origin.vercel.app',
        [PROXY_HOST_HEADER]: 'ingest.example.test',
        [PROXY_SECRET_HEADER]: 'edge-proxy-secret',
      });
      expect(ingest.status).toBe(200);
    } finally {
      delete process.env.PROXY_HOST_SECRET;
    }
  });
});
