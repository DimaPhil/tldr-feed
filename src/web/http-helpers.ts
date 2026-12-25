import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { JSX } from 'hono/jsx/jsx-runtime';
import type { PublishBadge } from '../domain/showcase.js';
import { ASSET_VERSION } from './assets.js';
import type { WebDeps } from './deps.js';

/** Full HTML document response. */
export async function renderPage(c: Context, node: JSX.Element): Promise<Response> {
  // Boosted navigation replaces only the body. Reload the document when its CSS and JS changed.
  if (c.req.header('HX-Boosted') === 'true' && c.req.header('X-Asset-Version') !== ASSET_VERSION) {
    const url = new URL(c.req.url);
    c.header('HX-Redirect', url.pathname + url.search);
    return c.body(null, 204);
  }
  return c.html(`<!doctype html>${await node}`);
}

/**
 * Origin for absolute links: the configured one, else what the client used to reach the app
 * (a reverse proxy such as `tailscale serve` reports it in `X-Forwarded-*`).
 */
export function requestOrigin(c: Context, publicUrl: string | null): string {
  if (publicUrl) return publicUrl.replace(/\/+$/, '');
  const url = new URL(c.req.url);
  const first = (name: string) => c.req.header(name)?.split(',')[0]?.trim();
  const proto = first('x-forwarded-proto');
  const host = first('x-forwarded-host') || c.req.header('host');
  // Headers are client input: anything unusual falls back to the request URL.
  const scheme = proto === 'http' || proto === 'https' ? proto : url.protocol.slice(0, -1);
  return `${scheme}://${host && /^[\w.-]+(:\d+)?$/.test(host) ? host : url.host}`;
}

export function intParam(c: Context, name: string): number {
  const value = Number(c.req.param(name));
  if (!Number.isSafeInteger(value) || value <= 0) throw new HTTPException(404);
  return value;
}

export function found<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new HTTPException(404);
  return value;
}

/** Reads a urlencoded/multipart form as trimmed strings. */
export async function formFields(c: Context): Promise<Record<string, string>> {
  const body = await c.req.parseBody();
  return Object.fromEntries(
    Object.entries(body).map(([key, value]) => [
      key,
      typeof value === 'string' ? value.trim() : '',
    ]),
  );
}

export function toast(c: Context, message: string, isError = false): void {
  const json = JSON.stringify({ [isError ? 'toastError' : 'toast']: message });
  // Header values must be Latin-1; upstream error text may be anything. JSON escapes survive.
  const ascii = json.replace(
    /[\u007f-\uffff]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
  c.header('HX-Trigger', ascii);
}

/**
 * The Publish badges of a rendered page of posts, by post: one query for the whole page, none for
 * an empty one. Posts of channels no showcase takes have no entry.
 */
export async function publishBadges(
  deps: Pick<WebDeps, 'showcases'>,
  posts: readonly { id: number }[],
): Promise<Map<number, PublishBadge[]>> {
  if (posts.length === 0) return new Map();
  return deps.showcases.badges(posts.map((post) => post.id));
}
