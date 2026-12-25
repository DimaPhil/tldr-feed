/**
 * The revision rules of the ingest API as one pure decision, shared by the public app (which
 * applies it under a row lock) and by the private app's tests (which model the public app with it).
 */

export interface StoredRevision {
  revision: number;
  /** A tombstone: the entry was withdrawn at `revision`. */
  deleted: boolean;
}

export type WriteDecision =
  | { outcome: 'apply' }
  /** The same write arrived again: answer as the first time and invalidate caches once more. */
  | { outcome: 'replay' }
  | { outcome: 'conflict'; code: 'stale_revision' | 'digest_conflict'; currentRevision: number };

/**
 * A `PUT` at `revision`. `sameContent`: the stored content equals the write's (for an entry: equal
 * `payloadHash`). A higher revision applies; the stored revision with the same content is a replay
 * and with other content a `digest_conflict`; a lower one, or one not above a tombstone, is stale.
 */
export function decidePut(
  stored: StoredRevision | null,
  revision: number,
  sameContent: boolean,
): WriteDecision {
  if (!stored || revision > stored.revision) return { outcome: 'apply' };
  if (revision < stored.revision || stored.deleted)
    return { outcome: 'conflict', code: 'stale_revision', currentRevision: stored.revision };
  return sameContent
    ? { outcome: 'replay' }
    : { outcome: 'conflict', code: 'digest_conflict', currentRevision: stored.revision };
}

/**
 * A `DELETE` at `revision`: applies at or above the stored revision, also for a key never seen, so
 * a late `PUT` of an older revision cannot bring the entry back.
 */
export function decideDelete(stored: StoredRevision | null, revision: number): WriteDecision {
  if (!stored || revision > stored.revision) return { outcome: 'apply' };
  if (revision < stored.revision)
    return { outcome: 'conflict', code: 'stale_revision', currentRevision: stored.revision };
  return stored.deleted ? { outcome: 'replay' } : { outcome: 'apply' };
}
