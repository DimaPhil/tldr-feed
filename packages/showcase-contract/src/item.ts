import { z } from 'zod';
import { itemExtraction } from './extraction.js';
import { type AssetRef, assetRef, httpsUrl, milliseconds, plainText } from './primitives.js';
import { ENTRY_SLUG_MAX, ENTRY_SLUG_PATTERN, ITEM_KEY_PATTERN } from './slug.js';

/** Largest JSON body of an entry the ingest API accepts. */
export const MAX_ITEM_BYTES = 1024 * 1024;

export const itemKey = z.string().regex(ITEM_KEY_PATTERN, 'must be 16 lowercase hex digits');
export const revision = z.number().int().min(1).max(2_000_000_000);

/**
 * A paragraph is plain text in which `backticks` mark inline code; there is no other markup, and
 * the public app never renders any of it as HTML.
 */
const paragraph = plainText(20_000);

const videoNumber = z.number().int().min(1).max(100);

export const itemSection = z.object({
  heading: plainText(300),
  /** Where the section starts in the video. */
  atMs: milliseconds.optional(),
  /** Which video of a post with several; absent for the only one. */
  videoNumber: videoNumber.optional(),
  paragraphs: z.array(paragraph).max(200),
  figure: assetRef.extend({ atMs: milliseconds.optional() }).optional(),
});
export type ItemSection = z.infer<typeof itemSection>;

export const itemTakeaway = z.object({
  label: plainText(120),
  text: plainText(2000, 1),
  atMs: milliseconds.optional(),
  videoNumber: videoNumber.optional(),
});

export const ITEM_KINDS = ['article', 'note'] as const;

/**
 * One published entry as the public app stores and renders it. It carries no private ids,
 * prompts, transcripts or raw source text: only what a reader may see.
 */
export const showcaseItemV1 = z.object({
  /** Grows with every change; the public app keeps the highest it has seen. */
  revision,
  /** Stable identity of the source post (see `itemKeyOf`). */
  key: itemKey,
  /** Readable URL part; the entry is found by `key`, so this may change. */
  slug: z.string().min(1).max(ENTRY_SLUG_MAX).regex(ENTRY_SLUG_PATTERN),
  /** `article`: has sections; `note`: a short text post. */
  kind: z.enum(ITEM_KINDS),
  title: plainText(300, 1),
  dek: plainText(4000),
  language: z.string().max(35),
  publishedAt: z.iso.datetime({ offset: true }),
  trackId: z.string().min(1).max(40),
  tags: z.array(plainText(40, 1)).max(20),
  featured: z.boolean(),
  source: z.object({
    provider: plainText(40, 1),
    /** Empty when the showcase does not name its sources. */
    channelTitle: plainText(200),
    url: httpsUrl.optional(),
    /** A public video the timestamps of the entry link into. */
    videoUrl: httpsUrl.optional(),
  }),
  cover: assetRef.nullable(),
  body: z.object({
    sections: z.array(itemSection).max(200),
    takeaways: z.array(itemTakeaway).max(50),
  }),
  /** Archetype data; null: the entry renders as a plain article. */
  extraction: itemExtraction,
  /** What full-text search matches besides the title. */
  searchText: plainText(200_000),
});
export type ShowcaseItemV1 = z.infer<typeof showcaseItemV1>;

/** Every image an entry shows; each must be stored before the entry is accepted. */
export function itemAssets(item: Pick<ShowcaseItemV1, 'cover' | 'body'>): AssetRef[] {
  const seen = new Map<string, AssetRef>();
  const refs = [item.cover, ...item.body.sections.map((section) => section.figure)];
  for (const ref of refs) if (ref) seen.set(`${ref.sha256}.${ref.ext}`, ref);
  return [...seen.values()];
}
