import { errorFields, logEvent } from './log.js';
import { publicHttpUrl } from './public-url.js';

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** The server's own retry verdict (`{ error: { retryable } }`, Media Ingest), when it gave one. */
    readonly retryable?: boolean,
    /** How long the server asked to wait (`Retry-After` of a 429 or 503). */
    readonly retryAfterMs?: number,
    /** The problem type of an RFC 9457 error body (Telegram proxy). */
    readonly problem?: string,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

function errorBody(body: string): { retryable?: boolean; problem?: string } {
  try {
    const parsed = JSON.parse(body) as { error?: { retryable?: unknown }; type?: unknown } | null;
    const retryable = parsed?.error?.retryable;
    return {
      ...(typeof retryable === 'boolean' ? { retryable } : {}),
      ...(typeof parsed?.type === 'string' ? { problem: parsed.type } : {}),
    };
  } catch {
    return {};
  }
}

/** `Retry-After` as seconds or an HTTP date; undefined when absent, unreadable or already over. */
function retryAfter(response: Response): number | undefined {
  const value = response.headers.get('retry-after')?.trim();
  if (!value || (response.status !== 429 && response.status !== 503)) return undefined;
  const ms = /^\d+(\.\d+)?$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return ms > 0 ? ms : undefined;
}

/** The concise error for a non-2xx response. */
export async function httpError(response: Response): Promise<HttpError> {
  const body = await response.text().catch(() => '');
  const { retryable, problem } = errorBody(body);
  return new HttpError(
    response.status,
    `${response.status} ${response.statusText} ${body.slice(0, 300)}`.trim(),
    retryable,
    retryAfter(response),
    problem,
  );
}

export interface RequestOptions extends RequestInit {
  timeoutMs?: number;
  service?: string;
  /** Ends the request early, on top of `timeoutMs` (unlike `signal`, which replaces it). */
  cancel?: AbortSignal;
}

const DEFAULT_TIMEOUT_MS = 30_000;

export async function fetchTimed<T>(
  url: string | URL,
  options: RequestOptions,
  read: (response: Response) => Promise<T>,
): Promise<T> {
  const { timeoutMs = DEFAULT_TIMEOUT_MS, service, cancel, ...init } = options;
  const timeout = AbortSignal.timeout(timeoutMs);
  const started = performance.now();
  let response: Response | undefined;
  let failure;
  try {
    response = await fetch(url, {
      ...init,
      signal: init.signal ?? (cancel ? AbortSignal.any([cancel, timeout]) : timeout),
    });
    return await read(response);
  } catch (error) {
    failure = errorFields(error);
    throw error;
  } finally {
    logEvent(failure || !response?.ok ? 'warn' : 'debug', 'external.request', {
      service,
      method: init.method ?? 'GET',
      status: response?.status,
      durationMs: Math.round(performance.now() - started),
      ...failure,
    });
  }
}

/** Fetches JSON and turns non-2xx responses into concise `HttpError`s. */
export async function fetchJson<T>(url: string | URL, options: RequestOptions = {}): Promise<T> {
  return fetchTimed(url, options, readJson<T>);
}

async function readJson<T>(response: Response): Promise<T> {
  if (!response.ok) throw await httpError(response);
  return (await response.json()) as T;
}

export interface Image {
  contentType: string;
  data: Uint8Array<ArrayBuffer>;
}

/** How long a channel picture may take: adding a channel waits for it. */
export const AVATAR_TIMEOUT_MS = 10_000;
const MAX_IMAGE_BYTES = 1_000_000;
const MAX_REDIRECTS = 5;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

interface ImageOptions extends RequestOptions {
  /** The largest image accepted, in bytes: 1 MB unless more is asked for. */
  maxBytes?: number;
  /**
   * Only public servers: the address and every redirect on the way must be http(s) and must not
   * name this machine or a private network (`publicHttpUrl`). Redirects are then followed here, one
   * checked hop at a time, and the request's headers go to the first address only.
   */
  publicOnly?: boolean;
}

/** Downloads a small image; `null` when the source has none (404). */
export async function fetchImage(
  url: string | URL,
  options: ImageOptions = {},
): Promise<Image | null> {
  const { maxBytes = MAX_IMAGE_BYTES, publicOnly = false, ...request } = options;
  const read = (response: Response) => readImage(response, maxBytes);
  if (!publicOnly) return fetchTimed(url, request, read);
  let next = publicHttpUrl(url);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const { headers, ...rest } = request;
    const from = next;
    // An image (or none), or the checked address a redirect points to.
    const answer = await fetchTimed<Image | URL | null>(
      from,
      { ...rest, ...(hop === 0 && headers ? { headers } : {}), redirect: 'manual' },
      async (response) => {
        const location = REDIRECTS.has(response.status) ? response.headers.get('location') : null;
        if (location === null) return read(response);
        await response.body?.cancel();
        return publicHttpUrl(new URL(location, from));
      },
    );
    if (!(answer instanceof URL)) return answer;
    next = answer;
  }
  throw new Error('Too many redirects');
}

async function readImage(response: Response, maxBytes: number): Promise<Image | null> {
  if (response.status === 404) return null;
  if (!response.ok) throw await httpError(response);
  const contentType = response.headers.get('content-type')?.split(';')[0]?.trim() ?? '';
  if (!contentType.startsWith('image/'))
    throw new Error(`Not an image: ${contentType || 'unknown type'}`);
  return { contentType, data: await readLimited(response, maxBytes) };
}

/** Reads a body, giving up (and closing the connection) as soon as it exceeds `limit` bytes. */
async function readLimited(response: Response, limit: number): Promise<Uint8Array<ArrayBuffer>> {
  if (Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel();
    throw new Error('Image too large');
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body?.getReader();
  for (let read = await reader?.read(); read && !read.done; read = await reader!.read()) {
    size += read.value.byteLength;
    if (size > limit) {
      await reader!.cancel().catch(() => {});
      throw new Error('Image too large');
    }
    chunks.push(read.value);
  }
  const data = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    data.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return data;
}

export function joinUrl(base: string, path: string): string {
  return `${base.replace(/\/+$/, '')}${path}`;
}
