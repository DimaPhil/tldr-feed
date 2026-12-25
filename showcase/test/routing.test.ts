import { NextRequest } from 'next/server';
import { afterEach, describe, expect, it } from 'vitest';
import { PREVIEW_COOKIE, mintPreviewToken } from '@/preview/token';
import { isSitePath, routeRequest } from '@/routing/host';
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

describe('proxy', () => {
  const env = { ...process.env };
  afterEach(() => {
    process.env = { ...env };
  });

  it('decides by Host alone: a forged X-Forwarded-Host neither opens nor moves a site', () => {
    process.env.PLATFORM_DOMAIN = 'example.test';
    const forged = request('http://localhost:3000/', {
      host: 'example.test',
      'x-forwarded-host': 'cooking.example.test',
      forwarded: 'host=cooking.example.test',
      'x-original-host': 'cooking.example.test',
    });
    expect(forged.status).toBe(404);
    const moved = request('http://localhost:3000/t/notes', {
      host: 'cooking.example.test',
      'x-forwarded-host': 'other.example.test',
    });
    expect(rewrite(moved)).toBe('http://localhost:3000/s/cooking/t/notes');
    // The URL the server built for itself is not the host either.
    expect(request('http://cooking.example.test/', { host: 'example.test' }).status).toBe(404);
  });

  it('keeps the query on a rewrite and sends the API through untouched', () => {
    process.env.PLATFORM_DOMAIN = 'example.test';
    const search = request('http://localhost:3000/search?q=a+b', { host: 'cooking.example.test' });
    expect(rewrite(search)).toBe('http://localhost:3000/s/cooking/search?q=a+b');
    const api = request('http://localhost:3000/v1/platform', { host: 'ingest.example.test' });
    expect(api.headers.get('x-middleware-next')).toBe('1');
  });

  it('in path mode serves /s/<slug> as it is and the API from /api/v1', () => {
    delete process.env.PLATFORM_DOMAIN;
    const page = request('http://localhost:3000/s/cooking/t/notes', { host: 'app.vercel.app' });
    expect(page.headers.get('x-middleware-next')).toBe('1');
    const api = request('http://localhost:3000/api/v1/platform', { host: 'app.vercel.app' });
    expect(rewrite(api)).toBe('http://localhost:3000/v1/platform');
    expect(request('http://localhost:3000/v1/platform', { host: 'app.vercel.app' }).status).toBe(
      404,
    );
    expect(
      request('http://localhost:3000/preview/cooking', { host: 'app.vercel.app' }).status,
    ).toBe(404);
  });

  it('turns a preview link into a cookie scoped to the showcase, then serves the preview tree', () => {
    process.env.PREVIEW_SIGNING_SECRET = 'secret';
    const token = mintPreviewToken('secret', 'tenant-1', new Date(Date.now() + 60_000));

    process.env.PLATFORM_DOMAIN = 'example.test';
    const link = request(`http://localhost:3000/?preview=${token}&x=1`, {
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
    const withCookie = request('http://localhost:3000/t/notes', {
      host: 'cooking.example.test',
      cookie: `${PREVIEW_COOKIE}=${token}`,
    });
    expect(rewrite(withCookie)).toBe('http://localhost:3000/preview/cooking/t/notes');
    expect(withCookie.headers.get('cache-control')).toBe('no-store');
    expect(withCookie.headers.get('x-robots-tag')).toBe('noindex, nofollow');

    delete process.env.PLATFORM_DOMAIN;
    const pathLink = request(`http://localhost:3000/s/cooking?preview=${token}`, {
      host: 'app.vercel.app',
      'x-forwarded-proto': 'https',
    });
    expect(pathLink.headers.get('location')).toBe('https://app.vercel.app/s/cooking');
    expect(pathLink.headers.get('set-cookie')).toContain('Path=/s/cooking;');
    const pathCookie = request('http://localhost:3000/s/cooking', {
      host: 'app.vercel.app',
      cookie: `${PREVIEW_COOKIE}=${token}`,
    });
    expect(rewrite(pathCookie)).toBe('http://localhost:3000/preview/cooking');
  });

  it('ignores a token that is tampered with, expired or signed with another secret', () => {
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
      const link = request(`http://localhost:3000/?preview=${token}`, {
        host: 'cooking.example.test',
      });
      expect(link.headers.get('set-cookie')).toBeNull();
      expect(rewrite(link)).toContain('/s/cooking');
      const cookie = request('http://localhost:3000/', {
        host: 'cooking.example.test',
        cookie: `${PREVIEW_COOKIE}=${token}`,
      });
      expect(rewrite(cookie)).toBe('http://localhost:3000/s/cooking');
    }
  });
});
