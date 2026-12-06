import { randomUUID } from 'node:crypto';
import { access, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isFrameId } from './article.js';

/**
 * Video frames on disk, one `<sha256>.webp` per frame. Content-addressed: a frame shared by
 * several analyses is stored once. Nothing deletes files, so frames of replaced articles stay.
 */
export class FrameStore {
  constructor(private readonly dir: string) {}

  async has(id: string): Promise<boolean> {
    return access(this.file(id)).then(
      () => true,
      () => false,
    );
  }

  /** Atomic: readers see the whole file or none. */
  async write(id: string, data: Uint8Array): Promise<void> {
    const file = this.file(id);
    await mkdir(this.dir, { recursive: true });
    const partial = `${file}.${randomUUID()}.tmp`;
    await writeFile(partial, data);
    await rename(partial, file);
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

  private file(id: string): string {
    if (!isFrameId(id)) throw new Error('Invalid frame id');
    return path.join(this.dir, `${id}.webp`);
  }
}
