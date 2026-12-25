import { type AssetStoreKind, assetStoreKind } from '@/env';
import { MemoryAssetStore } from './memory';
import { R2AssetStore } from './r2';
import type { AssetStore } from './store';
import { VercelBlobAssetStore } from './vercel-blob';

const HANDLE = Symbol.for('tldr-feed.showcase.assets');
const globals = globalThis as { [HANDLE]?: AssetStore };

export function createAssetStore(kind: AssetStoreKind): AssetStore {
  if (kind === 'memory') return new MemoryAssetStore();
  if (kind === 'vercel-blob') return new VercelBlobAssetStore();
  return R2AssetStore.fromEnv();
}

/** The process-wide store named by `ASSET_STORE`. */
export function assetStore(): AssetStore {
  globals[HANDLE] ??= createAssetStore(assetStoreKind());
  return globals[HANDLE];
}
