import { z } from 'zod';

/** A problem found by a validator that goes beyond what the schema's shape can express. */
export interface Issue {
  /** Dotted path into the validated value, e.g. `site.theme.color.muted`. */
  path: string;
  message: string;
}

/**
 * Plain text as the public site renders it: never HTML. NUL is refused because Postgres `text` and
 * `jsonb` cannot store it.
 */
export const plainText = (max: number, min = 0) =>
  z
    .string()
    .min(min)
    .max(max)
    .refine((value) => !value.includes('\u0000'), 'must not contain NUL characters');

/** A public `https:` link; nothing else may leave the private app as a URL. */
export const httpsUrl = z
  .string()
  .max(2000)
  .refine((value) => {
    try {
      const url = new URL(value);
      return url.protocol === 'https:' && !url.username && !url.password;
    } catch {
      return false;
    }
  }, 'must be an https URL without credentials');

export const hexColor = z.string().regex(/^#[0-9a-f]{6}$/, 'must be a lowercase #rrggbb color');
export type Hex = z.infer<typeof hexColor>;

export const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/, 'must be a lowercase SHA-256 digest');

/** Position in a video in milliseconds; fits a Postgres `integer`. */
export const milliseconds = z.number().int().min(0).max(2_000_000_000);

export const ASSET_EXTS = ['webp', 'jpg', 'png'] as const;
export type AssetExt = (typeof ASSET_EXTS)[number];
export const assetExt = z.enum(ASSET_EXTS);

export const ASSET_CONTENT_TYPES: Record<AssetExt, string> = {
  webp: 'image/webp',
  jpg: 'image/jpeg',
  png: 'image/png',
};

/** Largest image the ingest API stores; the publisher normalizes to at most half of it. */
export const MAX_ASSET_BYTES = 4 * 1024 * 1024;
export const MAX_ASSET_EDGE = 16_384;

const assetDimension = z.number().int().min(1).max(MAX_ASSET_EDGE);

/** An image stored under its content hash; the same bytes are stored once per showcase. */
export const assetRef = z.object({
  sha256: sha256Hex,
  ext: assetExt,
  width: assetDimension,
  height: assetDimension,
  alt: plainText(500).optional(),
  caption: plainText(1000).optional(),
});
export type AssetRef = z.infer<typeof assetRef>;

/** The object name of an asset inside its showcase: `<sha256>.<ext>`. */
export const assetName = (asset: Pick<AssetRef, 'sha256' | 'ext'>): string =>
  `${asset.sha256}.${asset.ext}`;

/** What `/assets/missing` is asked about: an image the publisher is ready to upload. */
export const assetUpload = z.object({
  sha256: sha256Hex,
  ext: assetExt,
  bytes: z.number().int().min(1).max(MAX_ASSET_BYTES),
  width: assetDimension,
  height: assetDimension,
});
export type AssetUpload = z.infer<typeof assetUpload>;
