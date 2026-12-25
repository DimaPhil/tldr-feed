import type { AssetStore } from './store';

/**
 * Images in the process's memory: for tests and local runs, where `/v1/media/…` serves them.
 * Nothing survives a restart, and two server processes do not share it.
 */
export class MemoryAssetStore implements AssetStore {
  readonly kind = 'memory' as const;
  readonly upload = 'proxy' as const;
  readonly objects = new Map<string, { bytes: Uint8Array; contentType: string }>();

  async put(tenantId: string, name: string, bytes: Uint8Array, contentType: string) {
    this.objects.set(`${tenantId}/${name}`, { bytes, contentType });
  }

  async head(tenantId: string, name: string) {
    const found = this.objects.get(`${tenantId}/${name}`);
    return found ? { bytes: found.bytes.byteLength } : null;
  }

  async delete(tenantId: string, names: string[]) {
    for (const name of names) this.objects.delete(`${tenantId}/${name}`);
  }

  get(tenantId: string, name: string) {
    return this.objects.get(`${tenantId}/${name}`) ?? null;
  }
}
