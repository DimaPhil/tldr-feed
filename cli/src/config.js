import { randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const home = (env) => env.HOME || homedir();

export function configPath(env = process.env) {
  return join(home(env), '.config', 'tldr-feed', 'config.json');
}

/** The app's base URL without a trailing slash; only plain http(s) locations. */
export function normalizeUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('The URL is not valid; expected something like https://host:8448');
  }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash)
    throw new Error('The URL must be http(s) without credentials, query or fragment');
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

/**
 * Saved configuration, overridden by `TLDR_API_URL` / `TLDR_API_TOKEN`.
 * @returns {Promise<{ url: string, token: string }>}
 */
export async function loadConfig(env = process.env) {
  let saved = {};
  try {
    saved = JSON.parse(await readFile(configPath(env), 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT')
      throw new Error('Cannot read the tldr configuration; repair it with tldr setup', {
        cause: error,
      });
  }
  const url = env.TLDR_API_URL || saved.url;
  const token = env.TLDR_API_TOKEN || saved.token;
  if (typeof url !== 'string' || typeof token !== 'string' || !token.trim())
    throw new Error(
      'Not configured: run tldr setup --url <url> --token-stdin, or set TLDR_API_URL and TLDR_API_TOKEN',
    );
  const normalized = normalizeUrl(url);
  // The saved token belongs to the saved server: never send it somewhere else.
  if (env.TLDR_API_URL && !env.TLDR_API_TOKEN && normalized !== saved.url)
    throw new Error('Set TLDR_API_TOKEN when TLDR_API_URL differs from the saved URL');
  return { url: normalized, token: token.trim() };
}

/** Writes the configuration readable by the owner only; returns its path. */
export async function saveConfig({ url, token }, env = process.env) {
  const value = token.trim();
  if (!value || /\s/.test(value)) throw new Error('The token is empty or contains whitespace');
  const path = configPath(env);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const partial = `${path}.${randomUUID()}.tmp`;
  const body = `${JSON.stringify({ url: normalizeUrl(url), token: value }, null, 2)}\n`;
  await writeFile(partial, body, { mode: 0o600, flag: 'wx' });
  await rename(partial, path);
  await chmod(path, 0o600);
  return path;
}
