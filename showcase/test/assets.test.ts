import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createAssetStore } from '@/assets';
import { MemoryAssetStore } from '@/assets/memory';
import { R2AssetStore } from '@/assets/r2';
import { matchesMagic, objectKey, parseAssetName } from '@/assets/store';
import { bearerAuthorized } from '@/ingest/http';

const TENANT = '11111111-1111-4111-8111-111111111111';

describe('asset names and bytes', () => {
  it('reads <sha256>.<ext> and nothing else', () => {
    const sha = 'ab'.repeat(32);
    expect(parseAssetName(`${sha}.webp`)).toEqual({ sha256: sha, ext: 'webp' });
    for (const name of [
      `${sha}.svg`,
      `${sha}.gif`,
      `${sha.toUpperCase()}.png`,
      `${sha}`,
      `../${sha}.png`,
      `${sha}.png/x`,
      `${sha.slice(1)}.png`,
    ])
      expect(parseAssetName(name), name).toBeNull();
    expect(objectKey(TENANT, `${sha}.png`)).toBe(`${TENANT}/${sha}.png`);
  });

  it('tells images by their first bytes', () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
    const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]);
    const webp = Buffer.from('RIFF\0\0\0\0WEBPVP8 ', 'latin1');
    expect([
      matchesMagic('png', png),
      matchesMagic('jpg', jpg),
      matchesMagic('webp', webp),
    ]).toEqual([true, true, true]);
    expect(matchesMagic('png', jpg)).toBe(false);
    expect(matchesMagic('jpg', webp)).toBe(false);
    expect(matchesMagic('webp', png)).toBe(false);
    expect(matchesMagic('webp', Buffer.from('RIFF\0\0\0\0WAVE', 'latin1'))).toBe(false);
    expect(matchesMagic('png', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBe(
      false,
    );
    expect(matchesMagic('png', new Uint8Array())).toBe(false);
  });
});

describe('asset stores', () => {
  it('memory: objects of two tenants with the same name are two objects', async () => {
    const store = createAssetStore('memory') as MemoryAssetStore;
    const name = `${'c'.repeat(64)}.png`;
    await store.put(TENANT, name, new Uint8Array([1, 2, 3]), 'image/png');
    await store.put('other', name, new Uint8Array([9]), 'image/png');
    expect(await store.head(TENANT, name)).toEqual({ bytes: 3 });
    await store.delete(TENANT, [name]);
    expect(await store.head(TENANT, name)).toBeNull();
    expect(await store.head('other', name)).toEqual({ bytes: 1 });
    expect(store.upload).toBe('proxy');
  });

  it('r2: presigns a PUT bound to the exact length, type, SHA-256 and five-minute caching of the bytes', async () => {
    const now = new Date('2026-12-01T10:00:00Z');
    const store = new R2AssetStore(
      { accountId: 'acct', bucket: 'media', accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'secret' },
      () => now,
    );
    const bytes = Buffer.from('not really an image');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const upload = await store.presign(TENANT, { sha256, ext: 'webp', bytes: bytes.length });
    const url = new URL(upload.url);
    expect(url.origin + url.pathname).toBe(
      `https://acct.r2.cloudflarestorage.com/media/${TENANT}/${sha256}.webp`,
    );
    expect(url.searchParams.get('X-Amz-Expires')).toBe('600');
    expect(url.searchParams.get('X-Amz-Date')).toBe('20261201T100000Z');
    expect(url.searchParams.get('X-Amz-Algorithm')).toBe('AWS4-HMAC-SHA256');
    expect(url.searchParams.get('X-Amz-Credential')).toBe(
      'AKIDEXAMPLE/20261201/auto/s3/aws4_request',
    );
    // Each of them is part of what was signed: storage refuses an upload that differs in any, so
    // the object is those bytes and is stored with that `Cache-Control`.
    expect(url.searchParams.get('X-Amz-SignedHeaders')).toBe(
      'cache-control;content-length;content-type;host;x-amz-checksum-sha256',
    );
    expect(url.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/);
    expect(upload.headers).toEqual({
      // A withdrawn image lives at most five minutes in a CDN or a browser.
      'cache-control': 'public, max-age=300',
      'content-length': String(bytes.length),
      'content-type': 'image/webp',
      'x-amz-checksum-sha256': createHash('sha256').update(bytes).digest('base64'),
    });
    expect(upload.expiresAt.toISOString()).toBe('2026-12-01T10:10:00.000Z');
    expect(upload.url).not.toContain('secret');

    // Another length gives another signature: the URL cannot be reused for other bytes.
    const other = await store.presign(TENANT, { sha256, ext: 'webp', bytes: bytes.length + 1 });
    expect(new URL(other.url).searchParams.get('X-Amz-Signature')).not.toBe(
      url.searchParams.get('X-Amz-Signature'),
    );
    expect(store.upload).toBe('presigned');
  });

  it('r2: sends HeadObject, PutObject and DeleteObjects to the tenant’s own keys', async () => {
    const calls: { method: string; url: string; body: string; headers: Headers }[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: Request | string | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      calls.push({
        method: request.method,
        url: request.url,
        body: request.method === 'POST' ? await request.text() : '',
        headers: request.headers,
      });
      if (request.method === 'HEAD')
        return new Response(
          null,
          request.url.includes('missing')
            ? { status: 404 }
            : { headers: { 'content-length': '42' } },
        );
      return new Response(request.method === 'POST' ? '<DeleteResult/>' : '', { status: 200 });
    }) as typeof fetch;
    try {
      const store = new R2AssetStore({
        accountId: 'acct',
        bucket: 'media',
        accessKeyId: 'id',
        secretAccessKey: 'secret',
      });
      expect(await store.head(TENANT, 'a.png')).toEqual({ bytes: 42 });
      expect(await store.head(TENANT, 'missing.png')).toBeNull();
      await store.put(TENANT, 'a.png', new Uint8Array([1]), 'image/png');
      await store.delete(TENANT, ['a.png', 'b&<.png']);
      await store.delete(TENANT, []);
    } finally {
      globalThis.fetch = original;
    }
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      `HEAD https://acct.r2.cloudflarestorage.com/media/${TENANT}/a.png`,
      `HEAD https://acct.r2.cloudflarestorage.com/media/${TENANT}/missing.png`,
      `PUT https://acct.r2.cloudflarestorage.com/media/${TENANT}/a.png`,
      'POST https://acct.r2.cloudflarestorage.com/media?delete',
    ]);
    for (const call of calls)
      expect(call.headers.get('authorization')).toMatch(/^AWS4-HMAC-SHA256 /);
    expect(calls[2]!.headers.get('x-amz-checksum-sha256')).toBeTruthy();
    expect(calls[2]!.headers.get('cache-control')).toBe('public, max-age=300');
    expect(calls[3]!.body).toContain(`<Object><Key>${TENANT}/a.png</Key></Object>`);
    expect(calls[3]!.body).toContain(`<Key>${TENANT}/b&#38;&#60;.png</Key>`);
    expect(calls[3]!.headers.get('content-md5')).toBe(
      createHash('md5').update(calls[3]!.body).digest('base64'),
    );
  });
});

describe('bearer keys', () => {
  it('compares digests, not keys, and needs the Bearer scheme', () => {
    const digest = createHash('sha256').update('k1').digest('hex');
    expect(bearerAuthorized('Bearer k1', [digest])).toBe(true);
    expect(bearerAuthorized('Bearer k1', ['f'.repeat(64), digest])).toBe(true);
    expect(bearerAuthorized('Bearer k2', [digest])).toBe(false);
    expect(bearerAuthorized(`Bearer ${digest}`, [digest])).toBe(false);
    expect(bearerAuthorized('k1', [digest])).toBe(false);
    expect(bearerAuthorized(null, [digest])).toBe(false);
    expect(bearerAuthorized('Bearer ', [createHash('sha256').update('').digest('hex')])).toBe(
      false,
    );
  });
});
