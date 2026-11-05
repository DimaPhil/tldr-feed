import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { JSX } from 'hono/jsx/jsx-runtime';

/** Full HTML document response. */
export async function renderPage(c: Context, node: JSX.Element): Promise<Response> {
  return c.html(`<!doctype html>${await node}`);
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

export function toast(c: Context, message: string): void {
  c.header('HX-Trigger', JSON.stringify({ toast: message }));
}
