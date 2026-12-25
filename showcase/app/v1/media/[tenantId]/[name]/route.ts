import { assetStore } from '@/assets';
import { MemoryAssetStore } from '@/assets/memory';
import { assetStoreKind } from '@/env';

type Context = { params: Promise<{ tenantId: string; name: string }> };

/**
 * Serves the in-memory asset store, for local runs: point `MEDIA_PUBLIC_URL` at
 * `http://ingest.<domain>:<port>/v1/media`. With any other store there is nothing here.
 */
export async function GET(_request: Request, { params }: Context) {
  const { tenantId, name } = await params;
  const store = assetStoreKind() === 'memory' ? assetStore() : null;
  const found = store instanceof MemoryAssetStore ? store.get(tenantId, name) : null;
  if (!found) return new Response('Not found\n', { status: 404 });
  return new Response(found.bytes as BodyInit, {
    headers: { 'content-type': found.contentType, 'cache-control': 'public, max-age=3600' },
  });
}
