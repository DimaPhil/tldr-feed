export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

export interface RequestOptions extends RequestInit {
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 30_000;

/** Fetches JSON and turns non-2xx responses into concise `HttpError`s. */
export async function fetchJson<T>(url: string | URL, options: RequestOptions = {}): Promise<T> {
  const { timeoutMs = DEFAULT_TIMEOUT_MS, ...init } = options;
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) {
    const body = (await response.text().catch(() => '')).slice(0, 300);
    throw new HttpError(
      response.status,
      `${response.status} ${response.statusText} ${body}`.trim(),
    );
  }
  return (await response.json()) as T;
}

export interface Image {
  contentType: string;
  data: Uint8Array<ArrayBuffer>;
}

const MAX_IMAGE_BYTES = 1_000_000;

/** Downloads a small image; `null` when the source has none (404). */
export async function fetchImage(
  url: string | URL,
  options: RequestOptions = {},
): Promise<Image | null> {
  const { timeoutMs = DEFAULT_TIMEOUT_MS, ...init } = options;
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  if (response.status === 404) return null;
  if (!response.ok)
    throw new HttpError(response.status, `${response.status} ${response.statusText}`);
  const contentType = response.headers.get('content-type')?.split(';')[0]?.trim() ?? '';
  if (!contentType.startsWith('image/'))
    throw new Error(`Not an image: ${contentType || 'unknown type'}`);
  const data = new Uint8Array(await response.arrayBuffer());
  if (data.byteLength > MAX_IMAGE_BYTES) throw new Error('Image too large');
  return { contentType, data };
}

export function joinUrl(base: string, path: string): string {
  return `${base.replace(/\/+$/, '')}${path}`;
}
