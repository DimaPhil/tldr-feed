import { CONTRACT_FIXTURES } from '@tldr-feed/showcase-contract/fixtures';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { UserError, isTransient } from '../../src/lib/errors.js';
import type { SettingsReader } from '../../src/settings/settings-store.js';
import {
  ShowcaseApiError,
  ShowcaseClient,
  ShowcaseUnreachableError,
  requireSecureUrl,
} from '../../src/showcase/showcase-client.js';

const TENANT = '00000000-0000-4000-8000-000000000001';
const fixtures = CONTRACT_FIXTURES[1]!;
const platform = {
  baseDomain: 'example.page',
  contract: { min: 1, max: 1 },
  archetypes: [{ id: 'editorial', version: 1 }],
  mediaBaseUrl: 'https://media.example.page',
  assetUpload: 'presigned',
  routing: 'path',
};

function client(url: string | null = 'https://ingest.example.page', key: string | null = 'k3y') {
  const values: Record<string, string | null> = { showcase_url: url, showcase_ingest_key: key };
  const settings: SettingsReader = {
    get: async (name) => values[name] ?? null,
    require: async (name, label) => {
      const value = values[name];
      if (!value) throw new UserError(`${label} is not configured (Admin → Integrations)`);
      return value;
    },
  };
  return new ShowcaseClient(settings);
}

function respond(...responses: (Response | Error)[]) {
  const fetch = vi.fn(async (_url: string | URL, _init?: RequestInit) => {
    const next = responses.shift();
    if (!next) throw new Error('no response scripted');
    if (next instanceof Error) throw next;
    return next;
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

const failure = async (run: Promise<unknown>) =>
  (await run.then(
    () => {
      throw new Error('expected a failure');
    },
    (error: unknown) => error,
  )) as ShowcaseApiError;

const envelope = (status: number, error: object, headers: Record<string, string> = {}) =>
  Response.json({ error }, { status, headers });

const put = () => failure(client().putTenant(TENANT, fixtures.tenantPut));

/** Where `/assets/missing` says to send an image: straight to storage, at `uploadUrl`. */
const presigned = (uploadUrl: string) => ({
  sha256: 'a'.repeat(64),
  ext: 'webp' as const,
  via: 'presigned' as const,
  uploadUrl,
  headers: { 'content-type': 'image/webp' },
  expiresAt: '2026-12-25T00:00:00Z',
});

describe('ShowcaseClient', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('sends the key and the contract version, and keeps a path prefix of the URL', async () => {
    const fetch = respond(Response.json(platform), Response.json(platform));
    expect(await client('https://x.vercel.app/api/').platform()).toMatchObject({
      routing: 'path',
      contract: { min: 1, max: 1 },
    });
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe('https://x.vercel.app/api/v1/platform');
    expect(init).toMatchObject({
      method: 'GET',
      redirect: 'manual',
      headers: { authorization: 'Bearer k3y', 'x-showcase-contract': '1' },
    });
    await client().platform();
    expect(fetch.mock.calls[1]![0]).toBe('https://ingest.example.page/v1/platform');
    expect(await client().isConfigured()).toBe(true);
    expect(await client(null).isConfigured()).toBe(false);
  });

  it('checks what it sends and what it gets against the contract', async () => {
    const answer = {
      key: fixtures.itemPut.item.key,
      revision: 3,
      applied: true,
      url: 'https://x/p/a',
    };
    const fetch = respond(Response.json(answer), Response.json({ nonsense: true }));
    expect(await client().putItem(TENANT, fixtures.itemPut)).toEqual(answer);
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe(`https://ingest.example.page/v1/tenants/${TENANT}/items/0123456789abcdef`);
    expect(init!.method).toBe('PUT');
    expect(JSON.parse(init!.body as string)).toEqual(fixtures.itemPut);
    // An entry the contract does not allow never leaves.
    const broken = { ...fixtures.itemPut, item: { ...fixtures.itemPut.item, title: '' } };
    await expect(client().putItem(TENANT, broken)).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(1);
    const strange = await failure(client().putItem(TENANT, fixtures.itemPut));
    expect(strange).toMatchObject({ code: 'invalid_response' });
    expect(isTransient(strange)).toBe(false);
  });

  it('turns the error envelope into typed errors', async () => {
    respond(
      envelope(409, { code: 'stale_revision', message: 'older', currentRevision: 7 }),
      envelope(422, { code: 'missing_assets', message: 'upload first', missing: ['a.webp'] }),
      envelope(429, { code: 'internal', message: 'slow down' }, { 'retry-after': '120' }),
      envelope(503, { code: 'invalidation_failed', message: 'cache' }),
      new Response('nope', { status: 401, statusText: 'Unauthorized' }),
      new Response('<html>bad gateway</html>', { status: 502 }),
      envelope(409, { code: 'slug_taken', message: 'taken' }),
    );
    const stale = await put();
    expect(stale).toBeInstanceOf(ShowcaseApiError);
    expect(stale).toMatchObject({
      status: 409,
      code: 'stale_revision',
      currentRevision: 7,
      message: 'stale_revision: older',
    });
    expect(isTransient(stale)).toBe(false);
    expect(await put()).toMatchObject({ code: 'missing_assets', missing: ['a.webp'] });
    const busy = await put();
    expect(busy).toMatchObject({ status: 429, retryAfterMs: 120_000 });
    expect(isTransient(busy)).toBe(true);
    expect(isTransient(await put())).toBe(true);
    expect(await put()).toMatchObject({ status: 401, code: 'unauthorized' });
    const gateway = await put();
    expect(gateway).toMatchObject({ status: 502, code: 'http_502' });
    expect(isTransient(gateway)).toBe(true);
    expect(await put()).toMatchObject({ code: 'slug_taken', message: 'slug_taken: taken' });
  });

  it('refuses redirects instead of following them with the key', async () => {
    const fetch = respond(
      new Response(null, {
        status: 302,
        headers: { location: 'https://evil.example/v1/platform' },
      }),
    );
    const refused = await failure(client().platform());
    expect(refused).toMatchObject({ status: 302, code: 'redirect' });
    expect(isTransient(refused)).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]![1]).toMatchObject({ redirect: 'manual' });
  });

  it('talks only over https, except to this machine', async () => {
    const fetch = respond(Response.json(platform), Response.json(platform));
    for (const url of [
      'http://ingest.example.page',
      'ftp://x',
      'https://user:pw@ingest.example',
      'nope',
    ])
      await expect(client(url).platform()).rejects.toThrow(UserError);
    await expect(client(null).platform()).rejects.toThrow(/Showcase URL is not configured/);
    await expect(client('https://a.example', null).platform()).rejects.toThrow(/ingest key/);
    expect(fetch).not.toHaveBeenCalled();
    await client('http://localhost:3000/api').platform();
    await client('http://127.0.0.1:3000').platform();
    expect(fetch.mock.calls.map((call) => call[0])).toEqual([
      'http://localhost:3000/api/v1/platform',
      'http://127.0.0.1:3000/v1/platform',
    ]);
    expect(requireSecureUrl('https://a.example/x', 'It').href).toBe('https://a.example/x');
    expect(() => requireSecureUrl('http://localhost.evil.example', 'It')).toThrow(/https/);
  });

  it('tells a public app it cannot reach from one that answered', async () => {
    const down = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    respond(down, new DOMException('timed out', 'TimeoutError'), new Error('a bug'));
    const unreachable = await failure(client().platform());
    expect(unreachable).toBeInstanceOf(ShowcaseUnreachableError);
    expect(isTransient(unreachable)).toBe(true);
    expect(await failure(client().platform())).toBeInstanceOf(ShowcaseUnreachableError);
    await expect(client().platform()).rejects.toThrow('a bug');
  });

  it('uploads straight to storage without the key, or through the ingest API with it', async () => {
    const fetch = respond(
      Response.json({
        missing: [
          {
            sha256: 'a'.repeat(64),
            ext: 'webp',
            via: 'presigned',
            uploadUrl: 'https://bucket.r2.example/a.webp?sig=1',
            headers: { 'content-type': 'image/webp', 'x-amz-checksum-sha256': 'abc' },
            expiresAt: '2026-12-25T00:00:00Z',
          },
        ],
      }),
      new Response(null, { status: 200 }),
      Response.json({ sha256: 'a'.repeat(64), ext: 'webp', bytes: 3 }),
      new Response('denied', { status: 403 }),
    );
    const asset = { sha256: 'a'.repeat(64), ext: 'webp' as const, bytes: 3, width: 1, height: 1 };
    const [target] = await client().assetsMissing(TENANT, [asset]);
    const data = new Uint8Array([1, 2, 3]);
    await client().uploadAsset(TENANT, target!, data);
    expect(fetch.mock.calls[1]).toEqual([
      new URL('https://bucket.r2.example/a.webp?sig=1'),
      expect.objectContaining({
        method: 'PUT',
        redirect: 'manual',
        headers: { 'content-type': 'image/webp', 'x-amz-checksum-sha256': 'abc' },
        body: data,
      }),
    ]);
    await client().uploadAsset(TENANT, { ...target!, via: 'proxy' }, data);
    expect(fetch.mock.calls[2]![0]).toBe(
      `https://ingest.example.page/v1/tenants/${TENANT}/assets/${'a'.repeat(64)}.webp`,
    );
    expect(fetch.mock.calls[2]![1]).toMatchObject({
      headers: { authorization: 'Bearer k3y', 'content-type': 'image/webp' },
    });
    expect(await failure(client().uploadAsset(TENANT, target!, data))).toMatchObject({
      status: 403,
    });
    await expect(
      client().uploadAsset(TENANT, { ...target!, uploadUrl: 'http://bucket.example/a' }, data),
    ).rejects.toThrow(UserError);
  });

  it('uploads only to public https storage, unless the public app is on this machine', async () => {
    const data = new Uint8Array([1, 2, 3]);
    const inside = [
      'http://bucket.r2.example/a.webp?sig=1',
      'http://127.0.0.1:9000/bucket/a.webp',
      'https://127.0.0.1:9000/bucket/a.webp',
      'http://localhost:9000/bucket/a.webp',
      'https://localhost/bucket/a.webp',
      'https://10.0.0.5/bucket/a.webp',
      'https://172.16.4.1/a.webp',
      'https://192.168.1.10/a.webp',
      'https://169.254.169.254/latest/meta-data',
      'https://[::1]/a.webp',
      'https://[fd00::5]/a.webp',
      'https://[fe80::1]/a.webp',
      'https://[::ffff:10.0.0.5]/a.webp',
      'https://2130706433/a.webp',
      'https://minio/a.webp',
      'https://storage.internal/a.webp',
    ];
    const fetch = respond();
    for (const url of inside)
      await expect(client().uploadAsset(TENANT, presigned(url), data), url).rejects.toThrow(
        UserError,
      );
    for (const url of ['ftp://bucket.example/a', 'https://user:pw@bucket.example/a', 'nope'])
      for (const base of ['https://ingest.example.page', 'http://localhost:3000/api'])
        await expect(client(base).uploadAsset(TENANT, presigned(url), data), url).rejects.toThrow(
          UserError,
        );
    expect(fetch).not.toHaveBeenCalled();

    // Development and tests: a public app on this machine keeps its storage wherever it likes.
    const local = [...inside, 'https://bucket.r2.example/a.webp?sig=1'];
    for (const base of ['http://localhost:3000/api', 'http://127.0.0.1:3000']) {
      const sent = respond(...local.map(() => new Response(null, { status: 200 })));
      for (const url of local) await client(base).uploadAsset(TENANT, presigned(url), data);
      expect(sent.mock.calls.map((call) => String(call[0]))).toEqual(
        local.map((url) => new URL(url).href),
      );
      // Straight to storage: the ingest key stays home.
      expect(JSON.stringify(sent.mock.calls.map((call) => call[1]))).not.toContain('k3y');
    }
    // A public https address is taken as before.
    const stored = respond(new Response(null, { status: 200 }));
    await client().uploadAsset(TENANT, presigned('https://bucket.r2.example/a.webp?sig=1'), data);
    expect(stored).toHaveBeenCalledTimes(1);
  });

  it('withdraws, pages through the state and asks a public page for its status', async () => {
    const key = 'fedcba9876543210';
    const state = {
      tenant: {
        slug: 's',
        status: 'live',
        revision: 1,
        liveConfigRevision: 1,
        previewConfigRevision: null,
      },
      items: [{ key, revision: 2, deleted: true, payloadHash: null }],
      nextCursor: null,
    };
    const fetch = respond(
      Response.json({ key, revision: 5, deleted: true }),
      Response.json(state),
      Response.json({
        url: 'https://s.example.page/?preview=t',
        expiresAt: '2026-12-25T00:00:00Z',
      }),
      Response.json({ channel: 'preview', revision: 1 }),
      Response.json({ tenantId: TENANT, deleted: true }),
      new Response('gone', { status: 410 }),
    );
    await client().deleteItem(TENANT, key, 5);
    expect(await client().state(TENANT, 'a b')).toEqual(state);
    expect((await client().previewLink(TENANT)).url).toContain('preview=');
    await client().putConfig(TENANT, fixtures.configPut);
    await client().deleteTenant(TENANT, 9);
    expect(await client().publicStatus('https://x.vercel.app/s/site/p/a-0123456789abcdef')).toBe(
      410,
    );
    expect(
      fetch.mock.calls.map(([url, init]) => `${init?.method ?? 'GET'} ${String(url)}`),
    ).toEqual([
      `DELETE https://ingest.example.page/v1/tenants/${TENANT}/items/${key}?revision=5`,
      `GET https://ingest.example.page/v1/tenants/${TENANT}/state?cursor=a%20b`,
      `POST https://ingest.example.page/v1/tenants/${TENANT}/preview-links`,
      `PUT https://ingest.example.page/v1/tenants/${TENANT}/config`,
      `DELETE https://ingest.example.page/v1/tenants/${TENANT}?revision=9`,
      'GET https://x.vercel.app/s/site/p/a-0123456789abcdef',
    ]);
    // A reader's request: no key, no following of redirects.
    expect(fetch.mock.calls[5]![1]).toMatchObject({ redirect: 'manual' });
    expect(JSON.stringify(fetch.mock.calls[5]![1])).not.toContain('k3y');
  });
});
