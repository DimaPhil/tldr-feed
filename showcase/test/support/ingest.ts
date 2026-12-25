import { createHash, randomUUID } from 'node:crypto';
import {
  CONTRACT_HEADER,
  type ShowcaseItemV1,
  type SiteConfig,
} from '@tldr-feed/showcase-contract';
import { CONTRACT_FIXTURES } from '@tldr-feed/showcase-contract/fixtures';
import { payloadHashOf } from '@tldr-feed/showcase-contract/node';
import { MemoryAssetStore } from '@/assets/memory';
import type { Db } from '@/db/client';
import { IngestApi, type IngestDeps } from '@/ingest/api';

export const KEY = 'test-ingest-key';
export const NEXT_KEY = 'next-ingest-key';
export const digestOf = (key: string) => createHash('sha256').update(key).digest('hex');

export const fixtures = CONTRACT_FIXTURES[1]!;
export const editorialSite: SiteConfig = fixtures.configs.editorial!.site;
export const cookbookSite: SiteConfig = { ...fixtures.configs.cookbook!.site, logo: null };

/** A one-pixel PNG and a second, different one. */
export const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
export const PNG_2 = Buffer.concat([PNG, Buffer.from([0])]);
export const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
export const pngRef = (bytes: Uint8Array = PNG) => ({
  sha256: sha256(bytes),
  ext: 'png' as const,
  width: 1,
  height: 1,
});

/** An entry without images, so a test adds only the ones it is about. */
export function plainItem(patch: Partial<ShowcaseItemV1> = {}): ShowcaseItemV1 {
  const base = fixtures.items.editorial!;
  return {
    ...base,
    revision: 1,
    cover: null,
    body: {
      ...base.body,
      sections: base.body.sections.map(({ figure: _figure, ...section }) => section),
    },
    ...patch,
  };
}

export interface Harness {
  api: IngestApi;
  assets: MemoryAssetStore;
  /** Every batch of tags that was expired, in order. */
  expired: string[][];
  deps: IngestDeps;
  call: (
    endpoint: (request: Request) => Promise<Response>,
    init?: { method?: string; path?: string; body?: unknown; headers?: Record<string, string> },
  ) => Promise<{ status: number; body: any }>;
  /** Creates a showcase and gives it a live config. */
  tenant: (slug: string, status?: string, site?: SiteConfig) => Promise<string>;
  putItem: (tenantId: string, item: ShowcaseItemV1) => Promise<{ status: number; body: any }>;
  upload: (tenantId: string, bytes: Uint8Array) => Promise<void>;
}

/** A store that counts what it is asked, and can be made to fail or to wait. */
export class ProbedAssetStore extends MemoryAssetStore {
  readonly calls = { put: 0, head: 0, delete: 0 };
  /** While set, deleting objects fails as an unreachable storage would. */
  failDelete = false;
  /** Runs before each `head` answers. */
  beforeHead: () => Promise<void> = async () => {};

  override async put(tenantId: string, name: string, bytes: Uint8Array, contentType: string) {
    this.calls.put++;
    return super.put(tenantId, name, bytes, contentType);
  }

  override async head(tenantId: string, name: string) {
    this.calls.head++;
    await this.beforeHead();
    return super.head(tenantId, name);
  }

  override async delete(tenantId: string, names: string[]) {
    this.calls.delete++;
    if (this.failDelete) throw new Error('storage is down');
    return super.delete(tenantId, names);
  }
}

export function harness(db: Db, overrides: Partial<IngestDeps> = {}): Harness {
  const assets =
    overrides.assets instanceof MemoryAssetStore ? overrides.assets : new MemoryAssetStore();
  const expired: string[][] = [];
  const deps: IngestDeps = {
    db,
    expireTags: async (tags) => {
      expired.push(tags);
    },
    mode: 'subdomain',
    baseDomain: 'example.test',
    mediaBaseUrl: 'https://media.example.test',
    keyDigests: [digestOf(KEY)],
    previewSecret: 'test-preview-secret',
    ...overrides,
    assets,
  };
  const api = new IngestApi(deps);
  const call: Harness['call'] = async (endpoint, init = {}) => {
    const raw = init.body instanceof Uint8Array;
    const response = await endpoint(
      new Request(`https://ingest.example.test${init.path ?? '/v1/x'}`, {
        method: init.method ?? 'PUT',
        headers: {
          authorization: `Bearer ${KEY}`,
          [CONTRACT_HEADER]: '1',
          ...(raw ? {} : { 'content-type': 'application/json' }),
          ...init.headers,
        },
        body:
          init.body === undefined
            ? undefined
            : raw
              ? (init.body as BodyInit)
              : JSON.stringify(init.body),
      }),
    );
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };
  const tenant: Harness['tenant'] = async (slug, status = 'live', site = editorialSite) => {
    const tenantId = randomUUID();
    const made = await call((r) => api.putTenant(r, { tenantId }), {
      body: { slug, status, revision: 1 },
    });
    if (made.status !== 200) throw new Error(`tenant: ${JSON.stringify(made.body)}`);
    const configured = await call((r) => api.putConfig(r, { tenantId }), {
      body: { revision: 1, channel: 'live', site },
    });
    if (configured.status !== 200) throw new Error(`config: ${JSON.stringify(configured.body)}`);
    return tenantId;
  };
  const putItem: Harness['putItem'] = (tenantId, item) =>
    call((r) => api.putItem(r, { tenantId, itemKey: item.key }), {
      body: { payloadHash: payloadHashOf(item), item },
    });
  const upload: Harness['upload'] = async (tenantId, bytes) => {
    const stored = await call((r) => api.putAsset(r, { tenantId, name: `${sha256(bytes)}.png` }), {
      body: bytes,
      headers: { 'content-type': 'image/png' },
    });
    if (stored.status !== 200) throw new Error(`asset: ${JSON.stringify(stored.body)}`);
  };
  return { api, assets, expired, deps, call, tenant, putItem, upload };
}
