import { afterEach, describe, expect, it, vi } from 'vitest';
import { isTransient } from '../../src/lib/errors.js';
import { HttpError, fetchImage, fetchJson } from '../../src/lib/http.js';

function respond(response: Response) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => response),
  );
}

describe('fetchJson', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('keeps the server’s retry verdict from a Media Ingest error body', async () => {
    respond(
      Response.json(
        { error: { code: 'source_not_configured', message: 'proxy token', retryable: false } },
        { status: 503 },
      ),
    );
    const error = await fetchJson('https://mi.test/v1/jobs').catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(HttpError);
    expect((error as HttpError).retryable).toBe(false);
    expect(isTransient(error)).toBe(false);
  });

  it('falls back to the status for bodies without a verdict', async () => {
    respond(new Response('<html>bad gateway</html>', { status: 502 }));
    const error = await fetchJson('https://mi.test/v1/jobs').catch((failure: unknown) => failure);
    expect((error as HttpError).retryable).toBeUndefined();
    expect(isTransient(error)).toBe(true);
  });
});

const wait = async (status: number, value?: string) => {
  respond(new Response('', { status, headers: value ? { 'retry-after': value } : {} }));
  const error = await fetchJson('https://s.test/').catch((failure: unknown) => failure);
  return (error as HttpError).retryAfterMs;
};

describe('Retry-After', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('reads seconds and dates of throttled answers, and nothing else', async () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 0, 1, 12) });
    expect(await wait(429, '30')).toBe(30_000);
    expect(await wait(429, '0.5')).toBe(500);
    expect(await wait(503, 'Thu, 01 Jan 2026 12:02:00 GMT')).toBe(120_000);
    expect(await wait(429, 'Thu, 01 Jan 2026 11:00:00 GMT')).toBeUndefined();
    expect(await wait(429, 'soon')).toBeUndefined();
    expect(await wait(429, '0')).toBeUndefined();
    expect(await wait(429)).toBeUndefined();
    expect(await wait(500, '30')).toBeUndefined();
  });
});

describe('fetchImage', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('stops reading an image body past the size limit', async () => {
    const chunk = new Uint8Array(400_000);
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        controller.enqueue(chunk);
      },
    });
    respond(new Response(body, { headers: { 'content-type': 'image/png' } }));
    await expect(fetchImage('https://img.test/a.png')).rejects.toThrow('Image too large');
    expect(pulled).toBeLessThan(10);
  });

  it('rejects a declared length over the limit without reading the body', async () => {
    respond(
      new Response('x', { headers: { 'content-type': 'image/png', 'content-length': '5000000' } }),
    );
    await expect(fetchImage('https://img.test/a.png')).rejects.toThrow('Image too large');
  });
});
