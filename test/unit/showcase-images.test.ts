import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { FrameStore } from '../../src/article/frame-store.js';
import type { Post, PostMedia } from '../../src/domain/models.js';
import { TransientError } from '../../src/lib/errors.js';
import { ShowcaseImages, isWebp, normalizeImage } from '../../src/showcase/showcase-images.js';
import type { Picture, SourceProvider } from '../../src/sources/source-provider.js';

const solid = (width: number, height: number, format: 'png' | 'jpeg' | 'webp' = 'png') =>
  sharp({ create: { width, height, channels: 3, background: { r: 200, g: 40, b: 40 } } })
    .toFormat(format)
    .toBuffer();

async function stores() {
  const dir = await mkdtemp(path.join(tmpdir(), 'showcase-images-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return {
    frames: new FrameStore(dir),
    assets: new FrameStore(path.join(dir, 'showcase-assets')),
  };
}

const media = (fields: Partial<PostMedia>): PostMedia => ({
  id: 1,
  position: 0,
  contentType: 'image',
  url: 'https://src.example/1',
  source: { kind: 'http', uri: 'https://cdn.example/1.png?sig=a' },
  jobId: null,
  analysis: null,
  error: null,
  ...fields,
});
const post = (items: PostMedia[], provider = 'x') =>
  ({ id: 1, channelProvider: provider, media: items }) as Post;
const channel = { externalId: 'c', handle: '@c', url: 'https://src.example' };

describe('normalizeImage', () => {
  it('shrinks to 2048 px, encodes WebP and keeps small pictures as they are', async () => {
    const wide = (await normalizeImage(await solid(3000, 1000)))!;
    expect(wide).toMatchObject({ width: 2048, height: 683 });
    expect(isWebp(wide.data)).toBe(true);
    expect(await sharp(wide.data).metadata()).toMatchObject({ format: 'webp', width: 2048 });
    const small = (await normalizeImage(await solid(40, 30, 'jpeg')))!;
    expect(small).toMatchObject({ width: 40, height: 30 });
    expect(isWebp(await solid(4, 4))).toBe(false);
  });

  it('applies the EXIF orientation and strips the metadata', async () => {
    const tagged = await sharp(await solid(60, 20, 'jpeg'))
      .withExif({ IFD0: { Copyright: 'PRIVATE_OWNER', Artist: 'PRIVATE_ARTIST' } })
      .withMetadata({ orientation: 6 })
      .jpeg()
      .toBuffer();
    const before = await sharp(tagged).metadata();
    expect(before).toMatchObject({ width: 60, height: 20, orientation: 6 });
    expect(before.exif).toBeDefined();
    const image = (await normalizeImage(tagged))!;
    // Turned upright: the long edge is the height now.
    expect(image).toMatchObject({ width: 20, height: 60 });
    const after = await sharp(image.data).metadata();
    expect(after.exif).toBeUndefined();
    expect(after.xmp).toBeUndefined();
    expect(after.orientation).toBeUndefined();
    expect(Buffer.from(image.data).includes('PRIVATE_')).toBe(false);
  });

  it('keeps a noisy photo under 2 MB by encoding it harder', async () => {
    const noisy = await sharp({
      create: {
        width: 2600,
        height: 2600,
        channels: 3,
        background: { r: 128, g: 128, b: 128 },
        noise: { type: 'gaussian', mean: 128, sigma: 80 },
      },
    })
      .png({ compressionLevel: 0 })
      .toBuffer();
    const image = (await normalizeImage(noisy))!;
    expect(image.data.length).toBeLessThanOrEqual(2 * 1024 * 1024);
    expect(Math.max(image.width, image.height)).toBeLessThanOrEqual(2048);
    expect(isWebp(image.data)).toBe(true);
  }, 30_000);

  it('drops SVG and whatever does not decode', async () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><script>x</script></svg>';
    expect(await normalizeImage(Buffer.from(svg))).toBeNull();
    expect(await normalizeImage(Buffer.from(`<?xml version="1.0"?>\n${svg}`))).toBeNull();
    expect(await normalizeImage(Buffer.from('not an image at all'))).toBeNull();
    expect(await normalizeImage(new Uint8Array())).toBeNull();
    expect(await normalizeImage((await solid(8, 8)).subarray(0, 30))).toBeNull();
  });
});

const registry = (provider: Partial<SourceProvider> = {}) => ({
  get: () => provider as SourceProvider,
});

describe('ShowcaseImages', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('passes article frames through after checking the file', async () => {
    const { frames, assets } = await stores();
    const images = new ShowcaseImages(frames, assets, registry());
    const good = await frames.add(await solid(64, 36, 'webp'));
    const notWebp = await frames.add(await solid(8, 8, 'png'));
    const size = { atMs: 0, width: 64, height: 36 };
    const ref = (await images.frame({ frameId: good, ...size }))!;
    expect(ref).toEqual({ sha256: good, ext: 'webp', width: 64, height: 36 });
    expect(await images.frame({ frameId: notWebp, ...size })).toBeNull();
    expect(await images.frame({ frameId: 'f'.repeat(64) as never, ...size })).toBeNull();
    expect(await images.frame({ frameId: good, atMs: 0, width: 20_000, height: 10 })).toBeNull();
    // What is uploaded is the stored file, byte for byte.
    const file = (await images.read(ref))!;
    expect(file.upload).toEqual({ ...ref, bytes: file.data.length });
    expect(await images.read({ ...ref, sha256: 'e'.repeat(64) })).toBeNull();
  });

  it('takes a cover from a Telegram photo first, and keeps it for later publications', async () => {
    const { frames, assets } = await stores();
    const picture: Picture = {
      contentType: 'image/jpeg',
      data: new Uint8Array(await solid(3000, 2000, 'jpeg')),
      width: 3000,
      height: 2000,
    };
    const postPicture = vi.fn(async () => picture);
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const images = new ShowcaseImages(frames, assets, registry({ postPicture }));
    const album = post(
      [
        media({ contentType: 'video', thumbnailUrl: 'https://cdn.example/thumb.jpg' }),
        media({ id: 2, position: 1, source: { kind: 'telegram', uri: 'tg://chat/-100/7' } }),
      ],
      'telegram',
    );
    const first = await images.cover(album, channel, {});
    expect(first.cover).toMatchObject({ ext: 'webp', width: 2048, height: 1365 });
    expect(first.assetMap).toEqual({ 'picture:tg://chat/-100/7': first.cover });
    expect((await images.read(first.cover!))!.upload.bytes).toBeGreaterThan(0);
    // Published again: the stored copy is used, the source is not asked.
    const again = await images.cover(album, channel, first.assetMap);
    expect(again).toEqual(first);
    expect(postPicture).toHaveBeenCalledTimes(1);
    expect(fetch).not.toHaveBeenCalled();
    const uploaded = (await images.add(await solid(10, 10)))!;
    expect(uploaded).toMatchObject({ ext: 'webp', width: 10, height: 10 });
    expect(await images.add(Buffer.from('<svg></svg>'))).toBeNull();
  });

  it('falls back to the post’s own image with a fresh link, then to a thumbnail', async () => {
    const { frames, assets } = await stores();
    const png = new Uint8Array(await solid(30, 20));
    const fetch = vi.fn(async (url: string | URL) =>
      String(url).includes('expired')
        ? new Response('gone', { status: 404 })
        : new Response(png, { headers: { 'content-type': 'image/png' } }),
    );
    vi.stubGlobal('fetch', fetch);
    const source = { kind: 'http' as const, uri: 'https://cdn.example/expired.png?sig=old' };
    const refreshMedia = vi.fn(
      async () =>
        new Map([
          [
            'http:https://cdn.example/expired.png',
            { kind: 'http' as const, uri: 'https://cdn.example/fresh.png?sig=new' },
          ],
        ]),
    );
    const images = new ShowcaseImages(frames, assets, registry({ refreshMedia }));
    const own = await images.cover(post([media({ source })]), channel, {});
    expect(own.cover).toMatchObject({ width: 30, height: 20 });
    expect(Object.keys(own.assetMap)).toEqual(['image:http:https://cdn.example/expired.png']);
    expect(fetch.mock.calls.map((call) => String(call[0]))).toEqual([
      'https://cdn.example/fresh.png?sig=new',
    ]);

    // No usable image of its own: the thumbnail; a picture that is gone is skipped, not fatal.
    const plain = new ShowcaseImages(frames, assets, registry());
    const video = media({ contentType: 'video', thumbnailUrl: 'https://i.example/t.jpg?x=1' });
    const thumb = await plain.cover(post([media({ source }), video]), channel, {});
    expect(Object.keys(thumb.assetMap)).toEqual(['thumbnail:https://i.example/t.jpg']);
    expect(await plain.cover(post([media({ source })]), channel, {})).toEqual({
      cover: null,
      assetMap: {},
    });
    expect(await plain.cover(post([]), channel, {})).toEqual({ cover: null, assetMap: {} });
    // A source that is briefly down fails the run, so the entry is tried again with its picture.
    const down = new ShowcaseImages(
      frames,
      assets,
      registry({
        postPicture: async () => {
          throw new TransientError('proxy busy');
        },
      }),
    );
    const telegram = post(
      [media({ source: { kind: 'telegram', uri: 'tg://chat/1/2' } })],
      'telegram',
    );
    await expect(down.cover(telegram, channel, {})).rejects.toThrow('proxy busy');
  });
});
