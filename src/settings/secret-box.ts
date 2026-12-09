import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const ALGORITHM = 'aes-256-gcm';
const VERSION = 'v1';

/** Authenticated encryption for secrets stored in the database. */
export class SecretBox {
  private readonly key: Buffer;

  constructor(secret: string) {
    this.key = createHash('sha256').update(secret).digest();
  }

  encrypt(plain: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv(ALGORITHM, this.key, iv);
    const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    const parts = [iv, cipher.getAuthTag(), data].map((part) => part.toString('base64'));
    return [VERSION, ...parts].join('.');
  }

  decrypt(sealed: string): string {
    const parts = sealed.split('.');
    const [version, iv, tag, data] = parts;
    if (parts.length !== 4 || version !== VERSION || !iv || !tag || data === undefined)
      throw new Error('Unsupported secret format');
    const decipher = createDecipheriv(ALGORITHM, this.key, Buffer.from(iv, 'base64'));
    decipher.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()]).toString(
      'utf8',
    );
  }
}

/** Uses `APP_SECRET_KEY` when set, otherwise a key file generated once in the data directory. */
export async function loadSecretKey(
  explicit: string | undefined,
  dataDir: string,
): Promise<string> {
  if (explicit) return explicit;
  const file = path.join(dataDir, 'secret.key');
  try {
    return (await readFile(file, 'utf8')).trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const key = randomBytes(32).toString('base64');
  await mkdir(dataDir, { recursive: true });
  await writeFile(file, key, { mode: 0o600, flag: 'wx' });
  return key;
}
