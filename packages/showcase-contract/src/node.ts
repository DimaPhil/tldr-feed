import { createHash } from 'node:crypto';
import type { ShowcaseItemV1 } from './item.js';

/**
 * Hashing helpers of the private app. They need `node:crypto`, so they live apart from the
 * schemas, which also load in a browser.
 */

/**
 * An entry's stable identity: the first 16 hex digits of
 * `sha256(provider \0 channelExternalId \0 postExternalId)`. It names the source post and not a
 * database row, so it survives renames, a rebuilt database and a re-added channel.
 */
export function itemKeyOf(
  provider: string,
  channelExternalId: string,
  postExternalId: string,
): string {
  return createHash('sha256')
    .update(provider, 'utf8')
    .update('\0')
    .update(channelExternalId, 'utf8')
    .update('\0')
    .update(postExternalId, 'utf8')
    .digest('hex')
    .slice(0, 16);
}

/** JSON with object keys in sorted order and `undefined` members left out, at every depth. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value))
    return `[${value.map((entry) => canonicalJson(entry ?? null)).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, member]) => member !== undefined)
      .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, member]) => `${JSON.stringify(key)}:${canonicalJson(member)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export const sha256Of = (data: string | Uint8Array): string =>
  createHash('sha256').update(data).digest('hex');

/**
 * Digest of what an entry says, whatever its revision: equal for a retry of the same content, and
 * the proof for the public app that a write at a revision it already holds is a replay.
 */
export function payloadHashOf(
  item: Omit<ShowcaseItemV1, 'revision'> & { revision?: number },
): string {
  const { revision: _revision, ...content } = item;
  return sha256Of(canonicalJson(content));
}
