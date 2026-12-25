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

/** A redirect to `location`. */
const to = (location: string, status = 302) =>
  new Response(null, { status, headers: { location } });

/** Every request gets this PNG; `declared` is the size its headers claim, when they claim one. */
const answerWith = (body: Uint8Array<ArrayBuffer>, declared?: number) =>
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () =>
        new Response(body, {
          headers: {
            'content-type': 'image/png',
            ...(declared === undefined ? {} : { 'content-length': String(declared) }),
          },
        }),
    ),
  );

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

  it('asks only public servers for a cover, on every redirect too', async () => {
    const { frames, assets } = await stores();
    const png = new Uint8Array(await solid(30, 20));
    const picture = () => new Response(png, { headers: { 'content-type': 'image/png' } });
    const images = new ShowcaseImages(frames, assets, registry());
    /** The cover of a post whose only picture is at `url`, with what was asked for it. */
    const cover = async (url: string, answer: (url: string) => Response = picture) => {
      const fetch = vi.fn(async (asked: string | URL, _init?: RequestInit) =>
        answer(String(asked)),
      );
      vi.stubGlobal('fetch', fetch);
      const video = media({ contentType: 'video', thumbnailUrl: url });
      const found = await images.cover(post([video]), channel, {});
      return { cover: found.cover, asked: fetch.mock.calls.map((call) => String(call[0])), fetch };
    };

    for (const url of [
      'http://localhost/t.jpg',
      'http://LOCALHOST:8080/t.jpg',
      'http://app.localhost/t.jpg',
      'http://localhost./t.jpg',
      'http://127.0.0.1/t.jpg',
      'http://127.8.9.10:4599/t.jpg',
      'http://2130706433/t.jpg',
      'http://0x7f.1/t.jpg',
      'http://0.0.0.0/t.jpg',
      'https://10.0.0.5/t.jpg',
      'https://172.16.0.1/t.jpg',
      'https://172.31.255.254/t.jpg',
      'https://192.168.1.1/t.jpg',
      'http://169.254.169.254/latest/meta-data',
      'http://100.64.0.7/t.jpg',
      'http://[::1]/t.jpg',
      'http://[::]/t.jpg',
      'http://[fc00::1]/t.jpg',
      'http://[fd12:3456::1]/t.jpg',
      'http://[fe80::1]/t.jpg',
      'http://[febf::1]/t.jpg',
      'http://[::ffff:127.0.0.1]/t.jpg',
      'http://[::ffff:10.0.0.5]/t.jpg',
      'http://[::ffff:c0a8:101]/t.jpg',
      'http://[::127.0.0.1]/t.jpg',
      'http://intranet/t.jpg',
      'http://metadata.google.internal/t.jpg',
      'http://printer.local/t.jpg',
      // Not http(s) at all.
      'ftp://cdn.example/t.jpg',
      'file:///etc/passwd',
      'data:image/png;base64,AAAA',
    ]) {
      const refused = await cover(url);
      expect(refused.cover, url).toBeNull();
      expect(refused.asked, url).toEqual([]);
    }
    for (const url of [
      'https://cdn.example/t.jpg',
      'http://cdn.example/t.jpg',
      'https://8.8.8.8/t.jpg',
      'https://172.32.0.1/t.jpg',
      'https://[2001:4860:4860::8888]/t.jpg',
      'https://[::ffff:8.8.8.8]/t.jpg',
      'https://localhost.example/t.jpg',
    ]) {
      const taken = await cover(url);
      expect(taken.cover, url).toMatchObject({ width: 30, height: 20 });
      expect(taken.asked, url).toEqual([new URL(url).href]);
    }

    // A public address that sends the request inside is followed no further than the check.
    for (const inside of [
      'http://169.254.169.254/latest/meta-data',
      'http://127.0.0.1:4599/t.jpg',
      'https://10.0.0.5/t.jpg',
      'http://[::1]/t.jpg',
      'http://[::ffff:192.168.1.1]/t.jpg',
      'file:///etc/passwd',
    ]) {
      const bounced = await cover('https://cdn.example/a.jpg', (url) =>
        url.startsWith('https://cdn.example/') ? to(inside) : picture(),
      );
      expect(bounced.cover, inside).toBeNull();
      expect(bounced.asked, inside).toEqual(['https://cdn.example/a.jpg']);
    }
    // Also at the second hop.
    const twice = await cover('https://cdn.example/a.jpg', (url) =>
      url.endsWith('/a.jpg') ? to('https://img.example/b.jpg', 301) : to('http://10.1.2.3/c.jpg'),
    );
    expect(twice.cover).toBeNull();
    expect(twice.asked).toEqual(['https://cdn.example/a.jpg', 'https://img.example/b.jpg']);

    // Redirects between public servers are followed, one checked hop at a time.
    const moved = await cover('https://cdn.example/a.jpg', (url) =>
      url.endsWith('/a.jpg')
        ? to('/b.jpg', 307)
        : url.endsWith('/b.jpg')
          ? to('https://img.example/c.jpg')
          : picture(),
    );
    expect(moved.cover).toMatchObject({ width: 30, height: 20 });
    expect(moved.asked).toEqual([
      'https://cdn.example/a.jpg',
      'https://cdn.example/b.jpg',
      'https://img.example/c.jpg',
    ]);
    for (const [, init] of moved.fetch.mock.calls)
      expect(init).toMatchObject({ redirect: 'manual' });
    // Not for ever.
    const circle = await cover('https://cdn.example/a.jpg', () => to('https://cdn.example/a.jpg'));
    expect(circle.cover).toBeNull();
    expect(circle.asked).toHaveLength(6);
  });

  it('takes an original of several megabytes for a cover, up to ten', async () => {
    const { frames, assets } = await stores();
    // Noise does not compress: almost 6 MB as stored, more than any channel picture may weigh.
    const large = await sharp({
      create: {
        width: 1400,
        height: 1400,
        channels: 3,
        background: { r: 128, g: 128, b: 128 },
        noise: { type: 'gaussian', mean: 128, sigma: 60 },
      },
    })
      .png({ compressionLevel: 0 })
      .toBuffer();
    expect(large.length).toBeGreaterThan(5 * 1024 * 1024);
    expect(large.length).toBeLessThan(10 * 1024 * 1024);
    const images = new ShowcaseImages(frames, assets, registry());
    const own = post([media({ source: { kind: 'http', uri: 'https://cdn.example/large.png' } })]);
    answerWith(new Uint8Array(large));
    const { cover } = await images.cover(own, channel, {});
    expect(cover).toMatchObject({ ext: 'webp', width: 1400, height: 1400 });
    // What is published is encoded again, within what the public app stores.
    expect((await images.read(cover!))!.upload.bytes).toBeLessThanOrEqual(2 * 1024 * 1024);

    // Past ten megabytes it is refused, by its declared size or while it is read.
    answerWith(new Uint8Array(await solid(8, 8)), 10 * 1024 * 1024 + 1);
    expect((await images.cover(own, channel, {})).cover).toBeNull();
    answerWith(new Uint8Array(10 * 1024 * 1024 + 1));
    expect((await images.cover(own, channel, {})).cover).toBeNull();
  }, 30_000);
});
