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
