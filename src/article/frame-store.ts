import { createHash, randomUUID } from 'node:crypto';
import { access, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { invariant } from '../lib/invariant.js';
import { type FrameId, isFrameId, parseFrameId } from './article.js';

/** Whether `data` is the image a frame id names: the id is the SHA-256 of the bytes. */
export function matchesFrameId(id: FrameId, data: Uint8Array): boolean {
  return createHash('sha256').update(data).digest('hex') === id;
}

/**
 * Images on disk, one `<sha256>.<extension>` each: video frames (WebP) and, in stores of their
 * own, channel pictures and the pictures of posts that digests show (JPEG). Content-addressed: a frame shared by several analyses is stored
 * once. Nothing deletes files, so frames of replaced articles stay.
 */
export class FrameStore {
  constructor(
    private readonly dir: string,
    private readonly extension: 'webp' | 'jpg' = 'webp',
  ) {}

  /** Stores an image under the id of its content, and returns that id. */
  async add(data: Uint8Array): Promise<FrameId> {
    const id = parseFrameId(createHash('sha256').update(data).digest('hex'));
    if (!(await this.has(id))) await this.write(id, data);
    return id;
  }

  async has(id: FrameId): Promise<boolean> {
    return access(this.file(id)).then(
      () => true,
      () => false,
    );
  }

  /** Atomic: readers see the whole file or none. Enforces content-addressing integrity. */
  async write(id: FrameId, data: Uint8Array): Promise<void> {
    const file = this.file(id);
    invariant(matchesFrameId(id, data), `frame ${id} content does not match its SHA-256 id`);
    await mkdir(this.dir, { recursive: true });
    const partial = `${file}.${randomUUID()}.tmp`;
    try {
      await writeFile(partial, data);
      await rename(partial, file);
    } catch (error) {
      await rm(partial, { force: true });
      throw error;
    }
  }

  /** The frame's bytes, or null when the id is malformed or unknown. */
  async read(id: string): Promise<Uint8Array<ArrayBuffer> | null> {
    if (!isFrameId(id)) return null;
    try {
      return new Uint8Array(await readFile(this.file(id)));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  private file(id: FrameId): string {
    return path.join(this.dir, `${parseFrameId(id)}.${this.extension}`);
  }
}
