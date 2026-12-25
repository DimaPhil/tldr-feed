import { BlobNotFoundError, del, head, put } from '@vercel/blob';
import type { AssetStore } from './store';
import { OBJECT_MAX_AGE_SECONDS, objectKey } from './store';

/**
 * Vercel Blob (token in `BLOB_READ_WRITE_TOKEN`). Uploads go through the ingest API, so this
 * adapter costs function bandwidth and Blob operations that R2 does not; it is the fallback.
 */
export class VercelBlobAssetStore implements AssetStore {
  readonly kind = 'vercel-blob' as const;
  readonly upload = 'proxy' as const;

  async put(tenantId: string, name: string, bytes: Uint8Array, contentType: string) {
    await put(objectKey(tenantId, name), Buffer.from(bytes), {
      access: 'public',
      addRandomSuffix: false,
      allowOverwrite: true,
      cacheControlMaxAge: OBJECT_MAX_AGE_SECONDS,
      contentType,
    });
  }

  async head(tenantId: string, name: string) {
    try {
      const found = await head(objectKey(tenantId, name));
      return { bytes: found.size };
    } catch (error) {
      if (error instanceof BlobNotFoundError) return null;
      throw error;
    }
  }

  async delete(tenantId: string, names: string[]) {
    if (names.length > 0) await del(names.map((name) => objectKey(tenantId, name)));
  }
}
