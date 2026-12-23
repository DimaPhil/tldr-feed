import type { FrameStore } from '../article/frame-store.js';
import type { DigestImage, ImageCandidate } from '../domain/digest.js';
import { errorFields, logEvent } from '../lib/log.js';
import type { SourceRegistry } from '../sources/source-registry.js';

/** Turns the images a digest chose into ones the app can serve. */
export class DigestImages {
  constructor(
    private readonly sources: Pick<SourceRegistry, 'get'>,
    private readonly pictures: Pick<FrameStore, 'add'>,
  ) {}

  /**
   * The chosen images, by number. Frames are stored already; a post's picture is copied from its
   * source now. One that cannot be had is left out: the digest reads well without it.
   */
  async collect(candidates: readonly ImageCandidate[], refs: number[]): Promise<DigestImage[]> {
    const images: DigestImage[] = [];
    for (const ref of refs) {
      const candidate = candidates[ref - 1];
      if (!candidate) continue;
      const { postId } = candidate;
      if (candidate.kind === 'frame') {
        const { path, width, height, atMs } = candidate;
        images.push({ ref, postId, path, width, height, atMs });
        continue;
      }
      try {
        const picture = await this.sources
          .get(candidate.source.kind)
          .postPicture?.(candidate.source);
        // Stored and served as JPEG, which is what Telegram makes of every photo.
        if (picture?.contentType !== 'image/jpeg') continue;
        const { width, height } = picture;
        const path = `/pictures/${await this.pictures.add(picture.data)}.jpg`;
        images.push({ ref, postId, path, width, height, atMs: null });
      } catch (error) {
        logEvent('warn', 'digest.image_failed', { postId, ...errorFields(error) });
      }
    }
    return images;
  }
}
