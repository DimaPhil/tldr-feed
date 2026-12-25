import {
  type AssetRef,
  MAX_ASSET_BYTES,
  MAX_ASSET_EDGE,
  type AssetUpload,
} from '@tldr-feed/showcase-contract';
import sharp from 'sharp';
import type { FrameStore } from '../article/frame-store.js';
import { type PostFrame, isFrameId } from '../article/article.js';
import { type MediaSource, type Post, mediaKey } from '../domain/models.js';
import type { AssetMap } from '../domain/showcase.js';
import { isTransient } from '../lib/errors.js';
import { type Image, fetchImage } from '../lib/http.js';
import { isHttpUrl } from '../lib/links.js';
import { errorFields, logEvent } from '../lib/log.js';
import type { ChannelRef } from '../sources/source-provider.js';
import type { SourceRegistry } from '../sources/source-registry.js';

/** Longest edge of a published image. */
const MAX_EDGE = 2048;
/** Largest published image; half of what the ingest API stores. */
const MAX_BYTES = 2 * 1024 * 1024;
/** Tried in order until the image fits `MAX_BYTES`. */
const ENCODINGS = [
  { edge: MAX_EDGE, quality: 82 },
  { edge: MAX_EDGE, quality: 68 },
  { edge: 1600, quality: 68 },
  { edge: 1280, quality: 60 },
  { edge: 960, quality: 50 },
] as const;
/** More pixels than any photo: refuses decompression bombs. */
const MAX_INPUT_PIXELS = 100_000_000;
/**
 * How a cover is downloaded. Its address comes from a post, so only public servers are asked, on
 * every redirect too; originals of up to 10 MB are taken, since they are encoded again to fit
 * `MAX_BYTES`.
 */
const COVER_DOWNLOAD = {
  service: 'showcase-image',
  maxBytes: 10 * 1024 * 1024,
  publicOnly: true,
} as const;

export interface NormalizedImage {
  data: Uint8Array<ArrayBuffer>;
  width: number;
  height: number;
}

const startsWith = (data: Uint8Array, text: string, offset = 0) =>
  [...text].every((char, index) => data[offset + index] === char.charCodeAt(0));

/** A WebP file, by its container header. */
export const isWebp = (data: Uint8Array): boolean =>
  data.length > 12 && startsWith(data, 'RIFF') && startsWith(data, 'WEBP', 8);

/** SVG is markup that can carry scripts: it is never published, whatever its declared type. */
function looksLikeSvg(data: Uint8Array): boolean {
  const head = new TextDecoder().decode(data.subarray(0, 512)).trimStart().toLowerCase();
  return head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'));
}

/**
 * An image as it is published: upright (its EXIF orientation applied), without metadata, at most
 * 2048 px on the long edge, WebP of at most 2 MB. Null for SVG and for anything that cannot be
 * decoded or made to fit.
 */
export async function normalizeImage(data: Uint8Array): Promise<NormalizedImage | null> {
  if (data.length === 0 || looksLikeSvg(data)) return null;
  try {
    const { format } = await sharp(data, { limitInputPixels: MAX_INPUT_PIXELS }).metadata();
    if (!format || format === 'svg') return null;
    for (const { edge, quality } of ENCODINGS) {
      // `rotate()` applies the EXIF orientation; metadata is left out unless asked for.
      const { data: encoded, info } = await sharp(data, { limitInputPixels: MAX_INPUT_PIXELS })
        .rotate()
        .resize({ width: edge, height: edge, fit: 'inside', withoutEnlargement: true })
        .webp({ quality })
        .toBuffer({ resolveWithObject: true });
      if (encoded.length <= MAX_BYTES)
        return { data: new Uint8Array(encoded), width: info.width, height: info.height };
    }
    return null;
  } catch {
    return null;
  }
}

/** Where a cover picture can come from, in the order tried. */
interface Candidate {
  /** Its entry in the asset map: what was prepared from it is reused. */
  key: string;
  load: () => Promise<Image | null | undefined>;
}

/**
 * Prepares the images of published entries: article frames as they are, pictures of posts
 * normalized and kept under `FRAMES_DIR/showcase-assets/`, so publishing again never depends on a
 * link that has expired since.
 */
export class ShowcaseImages {
  constructor(
    private readonly frames: Pick<FrameStore, 'read'>,
    private readonly assets: Pick<FrameStore, 'add' | 'read' | 'has'>,
    private readonly sources: Pick<SourceRegistry, 'get'>,
  ) {}

  /**
   * An article frame as an asset. Frames are WebP already and stored under the hash of their
   * bytes, so they pass through once the file is checked; null when it is missing, is not WebP or
   * is larger than the public app stores.
   */
  async frame(frame: PostFrame): Promise<AssetRef | null> {
    const data = await this.frames.read(frame.frameId);
    if (!data || !isWebp(data) || data.length > MAX_ASSET_BYTES) return null;
    if (Math.max(frame.width, frame.height) > MAX_ASSET_EDGE) return null;
    return { sha256: frame.frameId, ext: 'webp', width: frame.width, height: frame.height };
  }

  /** Normalizes an uploaded picture (a logo, a cover chosen by hand) and keeps it. */
  async add(data: Uint8Array): Promise<AssetRef | null> {
    const image = await normalizeImage(data);
    if (!image) return null;
    const sha256 = await this.assets.add(image.data);
    return { sha256, ext: 'webp', width: image.width, height: image.height };
  }

  /**
   * A cover for a post without article frames: the first of its Telegram photos, its own images
   * and its thumbnails that can be had. `known` holds what earlier runs prepared, by source; what
   * this run prepared is added to the returned map. A failure that may pass is thrown, so the
   * entry is tried again instead of being published bare.
   */
  async cover(
    post: Post,
    channel: ChannelRef,
    known: AssetMap,
  ): Promise<{ cover: AssetRef | null; assetMap: AssetMap }> {
    for (const candidate of this.candidates(post, channel)) {
      const kept = known[candidate.key];
      if (kept && isFrameId(kept.sha256) && (await this.assets.has(kept.sha256)))
        return { cover: kept, assetMap: { [candidate.key]: kept } };
      let image: Image | null | undefined;
      try {
        image = await candidate.load();
      } catch (error) {
        if (isTransient(error)) throw error;
        logEvent('warn', 'showcase.image_failed', errorFields(error));
        continue;
      }
      const cover = image ? await this.add(image.data) : null;
      if (cover) return { cover, assetMap: { [candidate.key]: cover } };
    }
    return { cover: null, assetMap: {} };
  }

  /** The bytes of a prepared asset with what `/assets/missing` asks about it. */
  async read(
    ref: AssetRef,
  ): Promise<{ data: Uint8Array<ArrayBuffer>; upload: AssetUpload } | null> {
    if (ref.ext !== 'webp') return null;
    const data = (await this.assets.read(ref.sha256)) ?? (await this.frames.read(ref.sha256));
    if (!data) return null;
    const { sha256, ext, width, height } = ref;
    return { data, upload: { sha256, ext, bytes: data.length, width, height } };
  }

  private *candidates(post: Post, channel: ChannelRef): Generator<Candidate> {
    const provider = this.sources.get(post.channelProvider);
    const images = post.media.filter((media) => media.contentType === 'image');
    // Telegram has no link that lasts: the proxy hands out the photo itself.
    for (const { source } of images) {
      if (source.kind !== 'telegram' || !provider.postPicture) continue;
      yield { key: `picture:${source.uri}`, load: () => provider.postPicture!(source) };
    }
    // Links of other sources expire: the source is asked for fresh ones first.
    let fresh: Promise<Map<string, MediaSource>> | null = null;
    for (const { source } of images) {
      if (source.kind !== 'http') continue;
      yield {
        key: `image:${mediaKey(source)}`,
        load: async () => {
          fresh ??= provider.refreshMedia?.(channel, post) ?? Promise.resolve(new Map());
          const uri = (await fresh).get(mediaKey(source))?.uri ?? source.uri;
          return isHttpUrl(uri) ? fetchImage(uri, COVER_DOWNLOAD) : null;
        },
      };
    }
    for (const { thumbnailUrl } of post.media) {
      if (!thumbnailUrl || !isHttpUrl(thumbnailUrl)) continue;
      yield {
        key: `thumbnail:${thumbnailUrl.split('?')[0]}`,
        load: () => fetchImage(thumbnailUrl, COVER_DOWNLOAD),
      };
    }
  }
}
