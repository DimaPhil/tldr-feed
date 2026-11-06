import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

export const PUBLIC_DIR = path.resolve(import.meta.dirname, '../../public');
export const HTMX_FILE = createRequire(import.meta.url).resolve('htmx.org/dist/htmx.min.js');

/** Content hash of the shipped assets, so every deploy gets fresh URLs and caches can be long. */
const VERSION = createHash('sha256')
  .update(readFileSync(path.join(PUBLIC_DIR, 'app.css')))
  .update(readFileSync(path.join(PUBLIC_DIR, 'app.js')))
  .update(readFileSync(HTMX_FILE))
  .digest('base64url')
  .slice(0, 10);

export function assetUrl(urlPath: string): string {
  return `${urlPath}?v=${VERSION}`;
}

/** Versioned URLs never change content; unversioned ones must be revalidated. */
export function cacheControl(query: string | undefined): string {
  return query ? 'public, max-age=31536000, immutable' : 'no-cache';
}
