import { randomUUID } from 'node:crypto';
import {
  CONTRACT_RANGE,
  errorEnvelope,
  itemPutResponse,
  platformResponse,
  previewLinkResponse,
  tenantPutResponse,
  tenantStateResponse,
} from '@tldr-feed/showcase-contract';
import { CONTRACT_FIXTURES } from '@tldr-feed/showcase-contract/fixtures';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Db } from '@/db/client';
import { readPreviewToken } from '@/preview/token';
import { itemByKey, listCards, tenantBySlug } from '@/site/queries';
import { closeTestDb, testDb } from './support/db';
import {
  type Harness,
  KEY,
  NEXT_KEY,
  PNG,
  PNG_2,
  ProbedAssetStore,
  digestOf,
  editorialSite,
  harness,
  plainItem,
  pngRef,
  sha256,
} from './support/ingest';

let db: Db;
let h: Harness;

beforeEach(async () => {
  db = await testDb();
  h = harness(db);
});
afterAll(closeTestDb);

const count = async (
  table: 'items' | 'assets' | 'item_assets' | 'site_configs',
  tenantId: string,
) =>
  Number(
    (
      await db
        .selectFrom(table)
        .select(({ fn }) => fn.countAll().as('n'))
        .where('tenant_id', '=', tenantId)
        .executeTakeFirstOrThrow()
    ).n,
  );

const platform = (on: Harness, authorization: string) =>
  on.call((r) => on.api.platform(r), { method: 'GET', headers: { authorization } });
const putTenant = (tenantId: string, body: unknown, on: Harness = h) =>
  on.call((r) => on.api.putTenant(r, { tenantId }), { body });
const putConfig = (tenantId: string, body: unknown) =>
  h.call((r) => h.api.putConfig(r, { tenantId }), { body });
const putAsset = (tenantId: string, name: string, bytes: Uint8Array, type = 'image/png') =>
  h.call((r) => h.api.putAsset(r, { tenantId, name }), {
    body: bytes,
    headers: { 'content-type': type },
  });

describe('authentication', () => {
  it('accepts the key, and refuses a missing, malformed or wrong one with the envelope', async () => {
    expect((await platform(h, `Bearer ${KEY}`)).status).toBe(200);
    for (const header of ['', 'Bearer', `Basic ${KEY}`, `Bearer ${KEY}x`, `bearer ${KEY}`, KEY]) {
      const refused = await platform(h, header);
      expect(refused.status, header).toBe(401);
      expect(errorEnvelope.parse(refused.body).error.code).toBe('unauthorized');
    }
  });

  it('accepts the next key during a rotation and neither once the digests are gone', async () => {
    const rotating = harness(db, { keyDigests: [digestOf(KEY), digestOf(NEXT_KEY)] });
    expect((await platform(rotating, `Bearer ${KEY}`)).status).toBe(200);
    expect((await platform(rotating, `Bearer ${NEXT_KEY}`)).status).toBe(200);
    const rotated = harness(db, { keyDigests: [digestOf(NEXT_KEY)] });
    expect((await platform(rotated, `Bearer ${KEY}`)).status).toBe(401);
    expect((await platform(rotated, `Bearer ${NEXT_KEY}`)).status).toBe(200);
    const unset = harness(db, { keyDigests: [] });
    expect((await platform(unset, `Bearer ${KEY}`)).status).toBe(401);
    // A digest that is not one never matches anything, not even an empty key.
    const broken = harness(db, { keyDigests: ['', 'not-a-digest'] });
    expect((await platform(broken, 'Bearer ')).status).toBe(401);
  });

  it('checks the key before anything else on every endpoint', async () => {
    const tenantId = randomUUID();
    const anonymous = { headers: { authorization: 'Bearer nope' }, body: {} };
    const calls = [
      h.call((r) => h.api.putTenant(r, { tenantId }), anonymous),
      h.call((r) => h.api.deleteTenant(r, { tenantId }), { ...anonymous, method: 'DELETE' }),
      h.call((r) => h.api.putConfig(r, { tenantId }), anonymous),
      h.call((r) => h.api.previewLink(r, { tenantId }), { ...anonymous, method: 'POST' }),
      h.call((r) => h.api.assetsMissing(r, { tenantId }), { ...anonymous, method: 'POST' }),
      h.call((r) => h.api.putAsset(r, { tenantId, name: 'x' }), anonymous),
      h.call((r) => h.api.putItem(r, { tenantId, itemKey: 'x' }), anonymous),
      h.call((r) => h.api.deleteItem(r, { tenantId, itemKey: 'x' }), anonymous),
      h.call((r) => h.api.state(r, { tenantId: 'not-a-uuid' }), {
        ...anonymous,
        method: 'GET',
        body: undefined,
      }),
    ];
    for (const answer of await Promise.all(calls)) expect(answer.status).toBe(401);
  });
});

describe('platform and contract versions', () => {
  it('describes the deployment in both routing modes', async () => {
    const sub = await h.call((r) => h.api.platform(r), { method: 'GET' });
    expect(platformResponse.parse(sub.body)).toMatchObject({
      baseDomain: 'example.test',
      routing: 'subdomain',
      contract: CONTRACT_RANGE,
      mediaBaseUrl: 'https://media.example.test',
      assetUpload: 'proxy',
    });
    expect(sub.body.archetypes.map((a: { id: string }) => a.id)).toEqual([
      'editorial',
      'cookbook',
      'academy',
    ]);
    const path = harness(db, { mode: 'path', baseDomain: undefined });
    const answer = await path.call((r) => path.api.platform(r), { method: 'GET' });
    // Without a configured host, the host the publisher called is the one that serves.
    expect(answer.body).toMatchObject({ baseDomain: 'ingest.example.test', routing: 'path' });
  });

  it('refuses a contract version outside its range, but still answers /platform', async () => {
    const tenantId = randomUUID();
    for (const version of [String(CONTRACT_RANGE.max + 1), '0', 'one', '1.0']) {
      const refused = await h.call((r) => h.api.putTenant(r, { tenantId }), {
        headers: { 'x-showcase-contract': version },
        body: { slug: 'skewed', status: 'draft', revision: 1 },
      });
      expect(refused.status, version).toBe(400);
      expect(refused.body.error.code).toBe('unsupported_contract');
    }
    const answered = await h.call((r) => h.api.platform(r), {
      method: 'GET',
      headers: { 'x-showcase-contract': '999' },
    });
    expect(answered.status).toBe(200);
  });

  // Contract skew: the app must keep reading every version in its range, as recorded.
  for (let version = CONTRACT_RANGE.min; version <= CONTRACT_RANGE.max; version++) {
    it(`accepts every recorded example of contract version ${version}`, async () => {
      const recorded = CONTRACT_FIXTURES[version]!;
      const headers = { 'x-showcase-contract': String(version) };
      const tenantId = randomUUID();
      const tenant = await h.call((r) => h.api.putTenant(r, { tenantId }), {
        headers,
        body: recorded.tenantPut,
      });
      expect(tenantPutResponse.parse(tenant.body).slug).toBe(recorded.tenantPut.slug);

      // Every image the examples show is stored first, as a publisher would.
      const refs = [
        ...Object.values(recorded.configs).flatMap((config) => config.site.logo ?? []),
        ...Object.values(recorded.items).flatMap((item) => [
          ...(item.cover ? [item.cover] : []),
          ...item.body.sections.flatMap((section) => section.figure ?? []),
        ]),
      ];
      for (const ref of refs)
        await h.assets.put(tenantId, `${ref.sha256}.${ref.ext}`, PNG, 'image/png');

      const config = await h.call((r) => h.api.putConfig(r, { tenantId }), {
        headers,
        body: recorded.configPut,
      });
      expect(config.status).toBe(200);
      let revision = recorded.configPut.revision;
      for (const [name, entry] of Object.entries(recorded.configs)) {
        const put = await h.call((r) => h.api.putConfig(r, { tenantId }), {
          headers,
          body: { revision: ++revision, channel: 'live', site: entry.site },
        });
        expect(put.status, name).toBe(200);
      }
      const first = await h.call(
        (r) => h.api.putItem(r, { tenantId, itemKey: recorded.itemPut.item.key }),
        { headers, body: recorded.itemPut },
      );
      expect(itemPutResponse.parse(first.body).applied).toBe(true);
      for (const [name, item] of Object.entries(recorded.items)) {
        const put = await h.call((r) => h.api.putItem(r, { tenantId, itemKey: item.key }), {
          headers,
          body: { payloadHash: sha256(Buffer.from(name)), item: { ...item, revision: 100 } },
        });
        expect(put.status, name).toBe(200);
      }
      const state = await h.call((r) => h.api.state(r, { tenantId }), { method: 'GET', headers });
      expect(tenantStateResponse.parse(state.body).items).toHaveLength(
        Object.keys(recorded.items).length,
      );
    });
  }

  it('speaks the oldest version to a request without the header', async () => {
    const tenantId = randomUUID();
    const put = await h.call((r) => h.api.putTenant(r, { tenantId }), {
      headers: { 'x-showcase-contract': '' },
      body: { slug: 'headerless', status: 'draft', revision: 1 },
    });
    expect(put.status).toBe(200);
  });
});

describe('tenants', () => {
  it('creates, replays, conflicts and goes stale by revision', async () => {
    const tenantId = randomUUID();
    const body = { slug: 'cooking', status: 'draft', revision: 2 };
    const created = await putTenant(tenantId, body);
    expect(created.body).toEqual({
      tenantId,
      slug: 'cooking',
      status: 'draft',
      revision: 2,
      url: 'https://cooking.example.test/',
    });
    expect(h.expired.at(-1)).toEqual([`tenant:${tenantId}`, 'tenant:host:cooking']);

    const expiredBefore = h.expired.length;
    expect((await putTenant(tenantId, body)).status).toBe(200);
    expect(h.expired.length).toBe(expiredBefore + 1);

    const conflict = await putTenant(tenantId, { ...body, status: 'live' });
    expect(conflict.status).toBe(409);
    expect(conflict.body.error).toMatchObject({ code: 'digest_conflict', currentRevision: 2 });
    const stale = await putTenant(tenantId, { ...body, revision: 1 });
    expect(stale.body.error).toMatchObject({ code: 'stale_revision', currentRevision: 2 });

    const renamed = await putTenant(tenantId, { slug: 'kitchen', status: 'live', revision: 3 });
    expect(renamed.body.url).toBe('https://kitchen.example.test/');
    // The old name stops resolving at once, and is free for someone else.
    expect(h.expired.at(-1)).toEqual([
      `tenant:${tenantId}`,
      'tenant:host:kitchen',
      'tenant:host:cooking',
    ]);
    expect(
      (await putTenant(randomUUID(), { slug: 'cooking', status: 'draft', revision: 1 })).status,
    ).toBe(200);
  });

  it('answers with the address of the active routing mode', async () => {
    const path = harness(db, { mode: 'path', baseDomain: 'my-app.vercel.app' });
    const tenantId = await path.tenant('cooking');
    const again = await putTenant(tenantId, { slug: 'cooking', status: 'live', revision: 1 }, path);
    expect(again.body.url).toBe('https://my-app.vercel.app/s/cooking');
    const item = await path.putItem(tenantId, plainItem());
    expect(item.body.url).toBe(
      'https://my-app.vercel.app/s/cooking/p/how-the-workshop-runs-0123456789abcdef',
    );
    const link = await path.call((r) => path.api.previewLink(r, { tenantId }), { method: 'POST' });
    expect(link.body.url).toMatch(/^https:\/\/my-app\.vercel\.app\/s\/cooking\?preview=v1\./);
    const missing = await path.call((r) => path.api.assetsMissing(r, { tenantId }), {
      method: 'POST',
      body: { assets: [{ ...pngRef(), bytes: PNG.length }] },
    });
    expect(missing.body.missing[0].uploadUrl).toBe(
      `https://ingest.example.test/api/v1/tenants/${tenantId}/assets/${sha256(PNG)}.png`,
    );

    const item2 = await h.putItem(await h.tenant('garden'), plainItem());
    expect(item2.body.url).toBe(
      'https://garden.example.test/p/how-the-workshop-runs-0123456789abcdef',
    );
  });

  it('refuses a reserved slug, a malformed one and one that is taken', async () => {
    for (const slug of ['ingest', 'media', 'www', 'admin']) {
      const reserved = await putTenant(randomUUID(), { slug, status: 'draft', revision: 1 });
      expect(reserved.status, slug).toBe(409);
      expect(reserved.body.error.code).toBe('slug_reserved');
    }
    for (const slug of ['ab', 'Has-Caps', 'a.b', 'xn--abc', '-lead', 'a'.repeat(33)]) {
      const malformed = await putTenant(randomUUID(), { slug, status: 'draft', revision: 1 });
      expect(malformed.status, slug).toBe(400);
      expect(malformed.body.error.code).toBe('invalid_request');
    }
    await h.tenant('cooking');
    const taken = await putTenant(randomUUID(), { slug: 'cooking', status: 'draft', revision: 1 });
    expect(taken.status).toBe(409);
    expect(taken.body.error.code).toBe('slug_taken');
    expect(
      (await putTenant('not-a-uuid', { slug: 'fine', status: 'draft', revision: 1 })).status,
    ).toBe(400);
  });

  it('deletes: unmaps the host, keeps a tombstone, purges entries, configs and objects', async () => {
    const tenantId = await h.tenant('cooking');
    await h.upload(tenantId, PNG);
    await h.putItem(tenantId, plainItem({ cover: pngRef() }));
    expect(h.assets.objects.size).toBe(1);

    const remove = (revision: number) =>
      h.call((r) => h.api.deleteTenant(r, { tenantId }), {
        method: 'DELETE',
        path: `/v1/tenants/${tenantId}?revision=${revision}`,
      });
    expect((await remove(1)).status).toBe(200);
    expect(h.expired.at(-1)).toEqual([
      `tenant:${tenantId}`,
      `tenant:${tenantId}:lists`,
      'tenant:host:cooking',
    ]);
    expect(h.assets.objects.size).toBe(0);
    for (const table of ['items', 'assets', 'item_assets', 'site_configs'] as const)
      expect(await count(table, tenantId), table).toBe(0);
    const row = await db
      .selectFrom('tenants')
      .selectAll()
      .where('id', '=', tenantId)
      .executeTakeFirstOrThrow();
    expect(row).toMatchObject({ slug: null, deleted: true, revision: 1 });

    expect((await remove(1)).status).toBe(200);
    // Nothing reaches a deleted showcase, and an older or equal write cannot bring it back.
    expect((await h.putItem(tenantId, plainItem())).body.error.code).toBe('tenant_deleted');
    const state = await h.call((r) => h.api.state(r, { tenantId }), { method: 'GET' });
    expect(state.status).toBe(410);
    expect(
      (await putTenant(tenantId, { slug: 'cooking', status: 'live', revision: 1 })).body.error.code,
    ).toBe('stale_revision');
    expect(
      (await putTenant(tenantId, { slug: 'cooking', status: 'draft', revision: 2 })).status,
    ).toBe(200);

    // A showcase never seen is tombstoned too, and a missing revision is a bad request.
    const unknown = randomUUID();
    const first = await h.call((r) => h.api.deleteTenant(r, { tenantId: unknown }), {
      method: 'DELETE',
      path: `/v1/tenants/${unknown}?revision=5`,
    });
    expect(first.body).toEqual({ tenantId: unknown, deleted: true });
    expect((await putTenant(unknown, { slug: 'late', status: 'draft', revision: 5 })).status).toBe(
      409,
    );
    const bare = await h.call((r) => h.api.deleteTenant(r, { tenantId: unknown }), {
      method: 'DELETE',
    });
    expect(bare.status).toBe(400);
  });
});

describe('config', () => {
  it('keeps a revision per channel and follows the revision rules', async () => {
    const tenantId = await h.tenant('cooking');
    const preview = { revision: 1, channel: 'preview', site: editorialSite };
    expect((await putConfig(tenantId, preview)).body).toEqual({ channel: 'preview', revision: 1 });
    expect(h.expired.at(-1)).toEqual([`tenant:${tenantId}`]);
    expect((await putConfig(tenantId, preview)).status).toBe(200);
    const other = await putConfig(tenantId, {
      ...preview,
      site: { ...editorialSite, name: 'Other' },
    });
    expect(other.body.error).toMatchObject({ code: 'digest_conflict', currentRevision: 1 });
    expect((await putConfig(tenantId, { ...preview, revision: 3 })).status).toBe(200);
    expect((await putConfig(tenantId, { ...preview, revision: 2 })).body.error.code).toBe(
      'stale_revision',
    );
    const state = await h.call((r) => h.api.state(r, { tenantId }), { method: 'GET' });
    expect(state.body.tenant).toMatchObject({ liveConfigRevision: 1, previewConfigRevision: 3 });
  });

  it('refuses what the schema or siteIssues() refuse, and anything that is not declarative', async () => {
    const tenantId = await h.tenant('cooking');
    const cases: [string, unknown][] = [
      [
        'unreadable colors',
        {
          ...editorialSite,
          theme: {
            ...editorialSite.theme,
            color: { ...editorialSite.theme.color, muted: '#fbfaf7' },
          },
        },
      ],
      [
        'a rail of an unknown track',
        { ...editorialSite, home: [{ type: 'trackRail', trackId: 'nope', limit: 3 }] },
      ],
      [
        'duplicate track slugs',
        {
          ...editorialSite,
          tracks: [...editorialSite.tracks, { ...editorialSite.tracks[0]!, id: 'two' }],
        },
      ],
      [
        'an unknown font',
        {
          ...editorialSite,
          theme: { ...editorialSite.theme, font: { heading: 'comic-sans', body: 'inter' } },
        },
      ],
      [
        'a color that is CSS',
        {
          ...editorialSite,
          theme: {
            ...editorialSite.theme,
            color: { ...editorialSite.theme.color, bg: 'red;}body{display:none' },
          },
        },
      ],
      ['an unknown key', { ...editorialSite, customCss: 'body{}' }],
      ['an unknown block', { ...editorialSite, home: [{ type: 'html', html: '<script>' }] }],
    ];
    for (const [name, site] of cases) {
      const refused = await putConfig(tenantId, { revision: 9, channel: 'live', site });
      expect(refused.status, name).toBe(400);
      expect(refused.body.error.code, name).toBe('invalid_request');
    }
    expect(
      (await putConfig(randomUUID(), { revision: 1, channel: 'live', site: editorialSite })).status,
    ).toBe(404);
  });

  it('needs the logo stored, and deletes a logo nothing shows any more', async () => {
    const tenantId = await h.tenant('cooking');
    const withLogo = (bytes: Uint8Array, revision: number) =>
      putConfig(tenantId, {
        revision,
        channel: 'live',
        site: { ...editorialSite, logo: pngRef(bytes) },
      });
    const missing = await withLogo(PNG, 2);
    expect(missing.status).toBe(422);
    expect(missing.body.error.missing).toEqual([`${sha256(PNG)}.png`]);
    await h.upload(tenantId, PNG);
    await h.upload(tenantId, PNG_2);
    expect((await withLogo(PNG, 2)).status).toBe(200);
    expect((await withLogo(PNG_2, 3)).status).toBe(200);
    expect([...h.assets.objects.keys()]).toEqual([`${tenantId}/${sha256(PNG_2)}.png`]);
  });
});

describe('items', () => {
  it('applies, replays, conflicts and goes stale by revision', async () => {
    const tenantId = await h.tenant('cooking');
    const item = plainItem({ revision: 3 });
    const applied = await h.putItem(tenantId, item);
    expect(applied.body).toMatchObject({ key: item.key, revision: 3, applied: true });
    expect(h.expired.at(-1)).toEqual([`tenant:${tenantId}:lists`, `item:${tenantId}:${item.key}`]);

    const before = h.expired.length;
    const replay = await h.putItem(tenantId, item);
    expect(replay.body).toMatchObject({ applied: false, revision: 3 });
    expect(h.expired.length).toBe(before + 1);

    const conflict = await h.putItem(tenantId, { ...item, title: 'Another title' });
    expect(conflict.status).toBe(409);
    expect(conflict.body.error).toMatchObject({ code: 'digest_conflict', currentRevision: 3 });
    const stale = await h.putItem(tenantId, { ...item, revision: 2 });
    expect(stale.body.error).toMatchObject({ code: 'stale_revision', currentRevision: 3 });

    const next = await h.putItem(tenantId, { ...item, revision: 4, title: 'Another title' });
    expect(next.body.applied).toBe(true);
    const stored = await db
      .selectFrom('items')
      .select(['revision', 'slug', 'card'])
      .where('tenant_id', '=', tenantId)
      .executeTakeFirstOrThrow();
    expect(stored).toMatchObject({ revision: 4, card: { title: 'Another title' } });
  });

  it('withdraws with a tombstone that outlives late writes, also for a key never seen', async () => {
    const tenantId = await h.tenant('cooking');
    const item = plainItem({ revision: 2 });
    await h.putItem(tenantId, item);
    const remove = (key: string, revision: number) =>
      h.call((r) => h.api.deleteItem(r, { tenantId, itemKey: key }), {
        method: 'DELETE',
        path: `/v1/x?revision=${revision}`,
      });

    expect((await remove(item.key, 1)).body.error).toMatchObject({
      code: 'stale_revision',
      currentRevision: 2,
    });
    // A delete at the stored revision applies: withdrawing wins over the write it follows.
    expect((await remove(item.key, 2)).body).toEqual({ key: item.key, revision: 2, deleted: true });
    expect(h.expired.at(-1)).toEqual([`tenant:${tenantId}:lists`, `item:${tenantId}:${item.key}`]);
    const before = h.expired.length;
    expect((await remove(item.key, 2)).status).toBe(200);
    expect(h.expired.length).toBe(before + 1);

    for (const revision of [1, 2]) {
      const late = await h.putItem(tenantId, { ...item, revision });
      expect(late.body.error).toMatchObject({ code: 'stale_revision', currentRevision: 2 });
    }
    expect((await h.putItem(tenantId, { ...item, revision: 3 })).body.applied).toBe(true);
    expect((await remove(item.key, 7)).status).toBe(200);

    const unseen = 'ffffffffffffffff';
    expect((await remove(unseen, 5)).body).toEqual({ key: unseen, revision: 5, deleted: true });
    const late = await h.putItem(tenantId, plainItem({ key: unseen, revision: 5 }));
    expect(late.body.error).toMatchObject({ code: 'stale_revision', currentRevision: 5 });

    const state = await h.call((r) => h.api.state(r, { tenantId }), { method: 'GET' });
    expect(tenantStateResponse.parse(state.body).items).toEqual([
      { key: item.key, revision: 7, deleted: true, payloadHash: null },
      { key: unseen, revision: 5, deleted: true, payloadHash: null },
    ]);
    expect((await remove('nope', 1)).status).toBe(400);
    expect((await remove(item.key, 0)).status).toBe(400);
  });

  it('refuses an entry whose images are not stored, by name, and takes it once they are', async () => {
    const tenantId = await h.tenant('cooking');
    const base = plainItem();
    const item = plainItem({
      cover: pngRef(PNG),
      body: {
        ...base.body,
        sections: [{ heading: 'One', paragraphs: [], figure: pngRef(PNG_2) }],
      },
    });
    const refused = await h.putItem(tenantId, item);
    expect(refused.status).toBe(422);
    expect(refused.body.error.code).toBe('missing_assets');
    expect(refused.body.error.missing.toSorted()).toEqual(
      [`${sha256(PNG)}.png`, `${sha256(PNG_2)}.png`].toSorted(),
    );
    expect(await count('items', tenantId)).toBe(0);

    await h.upload(tenantId, PNG);
    expect((await h.putItem(tenantId, item)).body.error.missing).toEqual([`${sha256(PNG_2)}.png`]);
    await h.upload(tenantId, PNG_2);
    expect((await h.putItem(tenantId, item)).status).toBe(200);
    expect(await count('assets', tenantId)).toBe(2);
    expect(await count('item_assets', tenantId)).toBe(2);

    const asked = await h.call((r) => h.api.assetsMissing(r, { tenantId }), {
      method: 'POST',
      body: {
        assets: [
          { ...pngRef(PNG), bytes: PNG.length },
          { sha256: 'c'.repeat(64), ext: 'webp', bytes: 10, width: 1, height: 1 },
        ],
      },
    });
    expect(asked.body.missing).toEqual([
      {
        sha256: 'c'.repeat(64),
        ext: 'webp',
        via: 'proxy',
        uploadUrl: `https://ingest.example.test/v1/tenants/${tenantId}/assets/${'c'.repeat(64)}.webp`,
        headers: { 'content-type': 'image/webp' },
        expiresAt: null,
      },
    ]);
  });

  it('deletes an image only when the last entry that shows it is gone', async () => {
    const tenantId = await h.tenant('cooking');
    await h.upload(tenantId, PNG);
    await h.upload(tenantId, PNG_2);
    const one = plainItem({ key: '1111111111111111', cover: pngRef(PNG) });
    const two = plainItem({ key: '2222222222222222', cover: pngRef(PNG) });
    await h.putItem(tenantId, one);
    await h.putItem(tenantId, two);
    const remove = (key: string) =>
      h.call((r) => h.api.deleteItem(r, { tenantId, itemKey: key }), {
        method: 'DELETE',
        path: '/v1/x?revision=9',
      });
    const stored = () => [...h.assets.objects.keys()].toSorted();
    const shared = `${tenantId}/${sha256(PNG)}.png`;
    const loose = `${tenantId}/${sha256(PNG_2)}.png`;

    // An image that was uploaded but never shown by an accepted entry is not a registered one.
    expect(stored()).toEqual([shared, loose].toSorted());
    await remove(one.key);
    expect(stored()).toContain(shared);
    expect(await count('assets', tenantId)).toBe(1);
    await remove(two.key);
    expect(stored()).toEqual([loose]);
    expect(await count('assets', tenantId)).toBe(0);

    // A new revision that drops its image frees it too.
    const three = plainItem({ key: '3333333333333333', cover: pngRef(PNG_2) });
    await h.putItem(tenantId, three);
    await h.putItem(tenantId, { ...three, revision: 2, cover: null });
    expect(stored()).toEqual([]);
  });

  it('answers 5xx when the cache cannot be expired, and the retry finishes the withdrawal', async () => {
    const tenantId = await h.tenant('cooking');
    await h.putItem(tenantId, plainItem());
    let failing = true;
    const flaky = harness(db, {
      expireTags: async () => {
        if (failing) throw new Error('cache is down');
      },
    });
    const remove = () =>
      flaky.call((r) => flaky.api.deleteItem(r, { tenantId, itemKey: plainItem().key }), {
        method: 'DELETE',
        path: '/v1/x?revision=2',
      });
    const failed = await remove();
    expect(failed.status).toBe(503);
    expect(failed.body.error.code).toBe('invalidation_failed');
    failing = false;
    expect((await remove()).status).toBe(200);
  });

  it('limits and checks the body', async () => {
    const tenantId = await h.tenant('cooking');
    const item = plainItem();
    const big = await h.putItem(tenantId, {
      ...item,
      searchText: 'x'.repeat(199_000),
      dek: 'y'.repeat(4000),
      body: {
        takeaways: [],
        sections: Array.from({ length: 60 }, () => ({
          heading: 'h',
          paragraphs: ['z'.repeat(15_000)],
        })),
      },
    });
    expect(big.status).toBe(413);
    expect(big.body.error.code).toBe('payload_too_large');
    const otherKey = await h.call(
      (r) => h.api.putItem(r, { tenantId, itemKey: 'ffffffffffffffff' }),
      {
        body: { payloadHash: 'a'.repeat(64), item },
      },
    );
    expect(otherKey.body.error.code).toBe('invalid_request');
    const html = await h.call((r) => h.api.putItem(r, { tenantId, itemKey: item.key }), {
      body: {
        payloadHash: 'a'.repeat(64),
        item: { ...item, source: { ...item.source, url: 'javascript:alert(1)' } },
      },
    });
    expect(html.body.error.code).toBe('invalid_request');
    const notJson = await h.call((r) => h.api.putItem(r, { tenantId, itemKey: item.key }), {
      body: new TextEncoder().encode('{nope'),
    });
    expect(notJson.body.error.code).toBe('invalid_request');
    expect((await h.putItem(randomUUID(), item)).status).toBe(404);
  });

  it('pages the state manifest', async () => {
    const tenantId = await h.tenant('cooking');
    const keys = Array.from({ length: 3 }, (_, index) => `${index}`.repeat(16));
    for (const key of keys) await h.putItem(tenantId, plainItem({ key }));
    const all = await h.call((r) => h.api.state(r, { tenantId }), { method: 'GET' });
    expect(all.body.items.map((entry: { key: string }) => entry.key)).toEqual(keys);
    expect(all.body.nextCursor).toBeNull();
    const after = await h.call((r) => h.api.state(r, { tenantId }), {
      method: 'GET',
      path: `/v1/x?cursor=${keys[0]}`,
    });
    expect(after.body.items.map((entry: { key: string }) => entry.key)).toEqual(keys.slice(1));
    const bad = await h.call((r) => h.api.state(r, { tenantId }), {
      method: 'GET',
      path: '/v1/x?cursor=zzz',
    });
    expect(bad.status).toBe(400);
  });
});

/** Storage failures are logged; a test that provokes one keeps the log out of the output. */
const quiet = () => vi.spyOn(console, 'error').mockImplementation(() => {});

/** An image with a row and an object that nothing shows: only a collection removes it. */
const orphan = async (store: ProbedAssetStore, tenantId: string) => {
  const bytes = Buffer.concat([PNG, Buffer.from([7, 7])]);
  await store.put(tenantId, `${sha256(bytes)}.png`, bytes, 'image/png');
  await db
    .insertInto('assets')
    .values({ tenant_id: tenantId, sha256: sha256(bytes), ext: 'png', bytes: bytes.length })
    .execute();
  return `${tenantId}/${sha256(bytes)}.png`;
};

describe('storage failures and withdrawal', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('withdraws an entry although storage cannot delete its image, and a replay deletes it', async () => {
    const store = new ProbedAssetStore();
    const on = harness(db, { assets: store });
    const tenantId = await on.tenant('cooking');
    await on.upload(tenantId, PNG);
    const item = plainItem({ cover: pngRef() });
    await on.putItem(tenantId, item);
    const remove = () =>
      on.call((r) => on.api.deleteItem(r, { tenantId, itemKey: item.key }), {
        method: 'DELETE',
        path: '/v1/x?revision=2',
      });

    store.failDelete = true;
    const logged = quiet();
    const expiredBefore = on.expired.length;
    const withdrawn = await remove();
    expect(withdrawn.status).toBe(200);
    expect(withdrawn.body).toEqual({ key: item.key, revision: 2, deleted: true });
    // Gone for readers, and no cached page shows it any more.
    expect(await itemByKey(db, tenantId, item.key)).toBeNull();
    expect((await listCards(db, tenantId)).cards).toEqual([]);
    expect(on.expired.slice(expiredBefore)).toEqual([
      [`tenant:${tenantId}:lists`, `item:${tenantId}:${item.key}`],
    ]);
    // The tombstone stands; the object and its row wait for a collection that succeeds.
    const state = await on.call((r) => on.api.state(r, { tenantId }), { method: 'GET' });
    expect(state.body.items).toEqual([
      { key: item.key, revision: 2, deleted: true, payloadHash: null },
    ]);
    expect(store.objects.size).toBe(1);
    expect(await count('assets', tenantId)).toBe(1);
    expect(logged).toHaveBeenCalledTimes(1);

    store.failDelete = false;
    expect((await remove()).status).toBe(200);
    expect(store.objects.size).toBe(0);
    expect(await count('assets', tenantId)).toBe(0);
  });

  it('deletes a showcase although storage cannot delete its images, and a replay deletes them', async () => {
    const store = new ProbedAssetStore();
    const on = harness(db, { assets: store });
    const tenantId = await on.tenant('cooking');
    await on.upload(tenantId, PNG);
    await on.upload(tenantId, PNG_2);
    await on.putItem(tenantId, plainItem({ cover: pngRef() }));
    const withLogo = { ...editorialSite, logo: pngRef(PNG_2) };
    await on.call((r) => on.api.putConfig(r, { tenantId }), {
      body: { revision: 2, channel: 'live', site: withLogo },
    });
    expect(store.objects.size).toBe(2);
    const remove = () =>
      on.call((r) => on.api.deleteTenant(r, { tenantId }), {
        method: 'DELETE',
        path: `/v1/tenants/${tenantId}?revision=3`,
      });

    store.failDelete = true;
    const logged = quiet();
    const expiredBefore = on.expired.length;
    const deleted = await remove();
    expect(deleted.status).toBe(200);
    expect(deleted.body).toEqual({ tenantId, deleted: true });
    // The host is unmapped, nothing of the showcase is left to read, and the caches were told.
    expect(await tenantBySlug(db, 'cooking')).toBeNull();
    for (const table of ['items', 'item_assets', 'site_configs'] as const)
      expect(await count(table, tenantId), table).toBe(0);
    expect(on.expired.slice(expiredBefore)).toEqual([
      [`tenant:${tenantId}`, `tenant:${tenantId}:lists`, 'tenant:host:cooking'],
    ]);
    expect((await on.call((r) => on.api.state(r, { tenantId }), { method: 'GET' })).status).toBe(
      410,
    );
    expect(store.objects.size).toBe(2);
    expect(logged).toHaveBeenCalledTimes(1);

    store.failDelete = false;
    expect((await remove()).status).toBe(200);
    expect(store.objects.size).toBe(0);
    expect(await count('assets', tenantId)).toBe(0);
  });

  it('expires the caches before it asks storage to delete anything', async () => {
    const order: string[] = [];
    const store = new ProbedAssetStore();
    const on = harness(db, {
      assets: store,
      expireTags: async () => {
        order.push(`expire with ${store.objects.size} object(s)`);
      },
    });
    const tenantId = await on.tenant('cooking');
    await on.upload(tenantId, PNG);
    const item = plainItem({ cover: pngRef() });
    await on.putItem(tenantId, item);
    order.length = 0;
    await on.call((r) => on.api.deleteItem(r, { tenantId, itemKey: item.key }), {
      method: 'DELETE',
      path: '/v1/x?revision=2',
    });
    expect(order).toEqual(['expire with 1 object(s)']);
    expect(store.objects.size).toBe(0);

    // A withdrawal whose caches could not be told keeps the object, and the retry finishes both.
    await on.upload(tenantId, PNG);
    await on.putItem(tenantId, { ...item, revision: 3 });
    let failing = true;
    const flaky = harness(db, {
      assets: store,
      expireTags: async () => {
        if (failing) throw new Error('cache is down');
      },
    });
    const remove = () =>
      flaky.call((r) => flaky.api.deleteItem(r, { tenantId, itemKey: item.key }), {
        method: 'DELETE',
        path: '/v1/x?revision=4',
      });
    const logged = quiet();
    expect((await remove()).status).toBe(503);
    expect(store.objects.size).toBe(1);
    failing = false;
    expect((await remove()).status).toBe(200);
    expect(store.objects.size).toBe(0);
    expect(logged).toHaveBeenCalledTimes(1);
  });
});

describe('storage calls and garbage collection of a write', () => {
  it('asks storage only about images that are not registered yet', async () => {
    const store = new ProbedAssetStore();
    const on = harness(db, { assets: store });
    const tenantId = await on.tenant('cooking');
    await on.upload(tenantId, PNG);
    await on.upload(tenantId, PNG_2);
    const item = plainItem({ cover: pngRef(PNG) });

    store.calls.head = 0;
    expect((await on.putItem(tenantId, item)).body.applied).toBe(true);
    expect(store.calls.head).toBe(1);

    // Every image of these writes is registered: storage is not asked anything.
    const before = { ...store.calls };
    expect((await on.putItem(tenantId, { ...item, revision: 2, title: 'Retitled' })).status).toBe(
      200,
    );
    expect((await on.putItem(tenantId, { ...item, revision: 2, title: 'Retitled' })).status).toBe(
      200,
    );
    const other = plainItem({ key: '2222222222222222', cover: pngRef(PNG) });
    expect((await on.putItem(tenantId, other)).body.applied).toBe(true);
    expect(store.calls).toEqual(before);

    // One new image next to a registered one: one question.
    const base = plainItem();
    const withFigure = {
      ...item,
      revision: 3,
      body: {
        ...base.body,
        sections: [{ heading: 'One', paragraphs: [], figure: pngRef(PNG_2) }],
      },
    };
    expect((await on.putItem(tenantId, withFigure)).status).toBe(200);
    expect(store.calls).toEqual({ ...before, head: before.head + 1 });
    expect(await count('item_assets', tenantId)).toBe(3);

    // A write that will be refused for its revision is not refused for storage being down.
    store.beforeHead = async () => {
      throw new Error('storage is down');
    };
    const unseen = { sha256: 'e'.repeat(64), ext: 'png' as const, width: 1, height: 1 };
    const stale = await on.putItem(tenantId, { ...item, revision: 1, cover: unseen });
    expect(stale.body.error).toMatchObject({ code: 'stale_revision', currentRevision: 3 });
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await on.putItem(tenantId, { ...item, revision: 4, cover: unseen })).status).toBe(500);
    expect(logged).toHaveBeenCalledTimes(1);
    logged.mockRestore();
  });

  it('collects garbage only when a write took an image away from an entry or a config', async () => {
    const store = new ProbedAssetStore();
    const on = harness(db, { assets: store });
    const tenantId = await on.tenant('cooking');
    await on.upload(tenantId, PNG);
    await on.upload(tenantId, PNG_2);
    const left = await orphan(store, tenantId);
    const item = plainItem({ cover: pngRef(PNG) });
    const config = (revision: number, logo: ReturnType<typeof pngRef> | null, name = 'Site') =>
      on.call((r) => on.api.putConfig(r, { tenantId }), {
        body: { revision, channel: 'live', site: { ...editorialSite, name, logo } },
      });

    // None of these takes an image away, so none of them looks for images to delete.
    expect((await on.putItem(tenantId, item)).status).toBe(200);
    expect((await on.putItem(tenantId, { ...item, revision: 2, title: 'Retitled' })).status).toBe(
      200,
    );
    expect((await on.putItem(tenantId, plainItem({ key: '2222222222222222' }))).status).toBe(200);
    expect((await config(2, null, 'Renamed')).status).toBe(200);
    expect((await config(3, pngRef(PNG_2))).status).toBe(200);
    expect((await config(4, pngRef(PNG_2), 'Renamed again')).status).toBe(200);
    expect(store.calls.delete).toBe(0);
    expect(store.objects.has(left)).toBe(true);

    // An entry that drops its image does, and the collection takes everything nothing shows.
    expect((await on.putItem(tenantId, { ...item, revision: 3, cover: null })).status).toBe(200);
    expect(store.calls.delete).toBe(1);
    expect([...store.objects.keys()]).toEqual([`${tenantId}/${sha256(PNG_2)}.png`]);

    // So does a config that drops its logo.
    const again = await orphan(store, tenantId);
    expect((await config(5, null)).status).toBe(200);
    expect(store.calls.delete).toBe(2);
    expect(store.objects.has(again)).toBe(false);
    expect(store.objects.size).toBe(0);
  });

  it('holds no lock on the showcase while storage is asked', async () => {
    const store = new ProbedAssetStore();
    const on = harness(db, { assets: store });
    const tenantId = await on.tenant('cooking');
    await on.upload(tenantId, PNG);
    await on.upload(tenantId, PNG_2);

    // While storage is being asked about the entry's image, another write to the same showcase
    // runs to its end. It needs the lock of the showcase, so this never answers if the lock is held.
    let between: { status: number; body: any } | undefined;
    store.beforeHead = async () => {
      store.beforeHead = async () => {};
      between = await on.putItem(tenantId, plainItem({ key: '2222222222222222' }));
    };
    const applied = await on.putItem(tenantId, plainItem({ cover: pngRef(PNG) }));
    expect(between?.body.applied).toBe(true);
    expect(applied.body.applied).toBe(true);

    // The same for a logo.
    store.beforeHead = async () => {
      store.beforeHead = async () => {};
      between = await on.putItem(tenantId, plainItem({ key: '3333333333333333' }));
    };
    const configured = await on.call((r) => on.api.putConfig(r, { tenantId }), {
      body: { revision: 2, channel: 'live', site: { ...editorialSite, logo: pngRef(PNG_2) } },
    });
    expect(between?.body.key).toBe('3333333333333333');
    expect(configured.status).toBe(200);
    expect(await count('items', tenantId)).toBe(3);
  });
});

describe('asset upload through the API', () => {
  it('stores bytes that are what their name says', async () => {
    const tenantId = await h.tenant('cooking');
    const stored = await putAsset(tenantId, `${sha256(PNG)}.png`, PNG);
    expect(stored.body).toEqual({ sha256: sha256(PNG), ext: 'png', bytes: PNG.length });
    expect(h.assets.get(tenantId, `${sha256(PNG)}.png`)?.contentType).toBe('image/png');
  });

  it('refuses a wrong hash, wrong magic bytes, a wrong type, a bad name and too many bytes', async () => {
    const tenantId = await h.tenant('cooking');
    const text = new TextEncoder().encode('<svg onload=alert(1)>');
    const jpegLike = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
    const cases: [string, Promise<{ status: number; body: any }>, number, string][] = [
      ['wrong hash', putAsset(tenantId, `${'d'.repeat(64)}.png`, PNG), 422, 'asset_invalid'],
      ['not an image', putAsset(tenantId, `${sha256(text)}.png`, text), 422, 'asset_invalid'],
      [
        'png bytes named webp',
        putAsset(tenantId, `${sha256(PNG)}.webp`, PNG, 'image/webp'),
        422,
        'asset_invalid',
      ],
      [
        'jpeg bytes named png',
        putAsset(tenantId, `${sha256(jpegLike)}.png`, jpegLike),
        422,
        'asset_invalid',
      ],
      [
        'wrong content type',
        putAsset(tenantId, `${sha256(PNG)}.png`, PNG, 'image/webp'),
        422,
        'asset_invalid',
      ],
      [
        'empty',
        putAsset(tenantId, `${sha256(new Uint8Array())}.png`, new Uint8Array()),
        422,
        'asset_invalid',
      ],
      [
        'svg',
        putAsset(tenantId, `${sha256(text)}.svg`, text, 'image/svg+xml'),
        400,
        'invalid_request',
      ],
      [
        'path in the name',
        putAsset(tenantId, `../${sha256(PNG)}.png`, PNG),
        400,
        'invalid_request',
      ],
      ['unknown tenant', putAsset(randomUUID(), `${sha256(PNG)}.png`, PNG), 404, 'not_found'],
    ];
    for (const [name, answer, status, code] of cases) {
      const got = await answer;
      expect(got.status, name).toBe(status);
      expect(got.body.error.code, name).toBe(code);
    }
    const large = new Uint8Array(4 * 1024 * 1024 + 1);
    large.set(PNG);
    const tooLarge = await putAsset(tenantId, `${sha256(large)}.png`, large);
    expect(tooLarge.status).toBe(413);
    expect(tooLarge.body.error.code).toBe('payload_too_large');
    expect(h.assets.objects.size).toBe(0);
  });
});

describe('preview links', () => {
  it('mints a 24-hour token bound to the tenant', async () => {
    const now = new Date('2026-12-01T00:00:00Z');
    const fixed = harness(db, { now: () => now });
    const tenantId = await fixed.tenant('cooking', 'draft');
    const other = await fixed.tenant('garden', 'draft');
    const link = await fixed.call((r) => fixed.api.previewLink(r, { tenantId }), {
      method: 'POST',
    });
    const { url, expiresAt } = previewLinkResponse.parse(link.body);
    expect(expiresAt).toBe('2026-12-02T00:00:00.000Z');
    expect(url.startsWith('https://cooking.example.test/?preview=')).toBe(true);
    const token = new URL(url).searchParams.get('preview');
    const secret = fixed.deps.previewSecret;
    expect(readPreviewToken(secret, token, now)?.tenantId).toBe(tenantId);
    expect(readPreviewToken(secret, token, now)?.tenantId).not.toBe(other);
    expect(readPreviewToken(secret, token, new Date('2026-12-01T23:59:59Z'))).not.toBeNull();
    expect(readPreviewToken(secret, token, new Date('2026-12-02T00:00:00Z'))).toBeNull();
    expect(readPreviewToken('another-secret', token, now)).toBeNull();
    expect(readPreviewToken(undefined, token, now)).toBeNull();
    const unknown = await fixed.call((r) => fixed.api.previewLink(r, { tenantId: randomUUID() }), {
      method: 'POST',
    });
    expect(unknown.status).toBe(404);
  });
});
