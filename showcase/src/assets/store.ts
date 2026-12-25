import {
  ASSET_CONTENT_TYPES,
  ASSET_EXTS,
  type AssetExt,
  ITEM_KEY_PATTERN,
} from '@tldr-feed/showcase-contract';
import type { AssetStoreKind } from '@/env';

export interface PresignedUpload {
  url: string;
  /** Exactly the headers the upload must send; the signature covers each of them. */
  headers: Record<string, string>;
  expiresAt: Date;
}

/**
 * Where images are kept. An object's name is `<tenantId>/<sha256>.<ext>`: the tenant is part of
 * it, so equal bytes in two showcases are two objects and deleting one never touches the other.
 */
export interface AssetStore {
  readonly kind: AssetStoreKind;
  /** `presigned`: the publisher uploads straight to storage; `proxy`: through the ingest API. */
  readonly upload: 'presigned' | 'proxy';
  /** A short-lived upload URL bound to these exact bytes; only for `presigned` stores. */
  presign?(
    tenantId: string,
    asset: { sha256: string; ext: AssetExt; bytes: number },
  ): Promise<PresignedUpload>;
  put(tenantId: string, name: string, bytes: Uint8Array, contentType: string): Promise<void>;
  /** The stored size of an object, or null when there is none. */
  head(tenantId: string, name: string): Promise<{ bytes: number } | null>;
  delete(tenantId: string, names: string[]): Promise<void>;
}

/**
 * How long a CDN or a browser may keep a stored image, in seconds. An image is deleted from
 * storage when it is withdrawn; this is how long a copy can outlive that.
 */
export const OBJECT_MAX_AGE_SECONDS = 300;
export const OBJECT_CACHE_CONTROL = `public, max-age=${OBJECT_MAX_AGE_SECONDS}`;

export const objectKey = (tenantId: string, name: string): string => `${tenantId}/${name}`;

/** `<sha256>.<ext>` split into its parts, or null when it is not an asset name. */
export function parseAssetName(name: string): { sha256: string; ext: AssetExt } | null {
  const match = /^([0-9a-f]{64})\.([a-z]+)$/.exec(name);
  if (!match || !(ASSET_EXTS as readonly string[]).includes(match[2]!)) return null;
  return { sha256: match[1]!, ext: match[2] as AssetExt };
}

/** Whether `bytes` start as a file of type `ext` does. */
export function matchesMagic(ext: AssetExt, bytes: Uint8Array): boolean {
  const at = (index: number) => bytes[index];
  const ascii = (from: number, text: string) =>
    [...text].every((char, index) => at(from + index) === char.charCodeAt(0));
  if (ext === 'png')
    return [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((b, i) => at(i) === b);
  if (ext === 'jpg') return at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff;
  return bytes.length >= 12 && ascii(0, 'RIFF') && ascii(8, 'WEBP');
}

export const contentTypeOf = (ext: AssetExt): string => ASSET_CONTENT_TYPES[ext];

// Kept here so every module that names a tenant in a path uses one definition of a valid id.
export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export { ITEM_KEY_PATTERN };
