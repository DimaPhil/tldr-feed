import { describe, expect, it } from 'vitest';
import { type StoredRevision, decideDelete, decidePut } from '../src/index.js';

const live = (revision: number): StoredRevision => ({ revision, deleted: false });
const tombstone = (revision: number): StoredRevision => ({ revision, deleted: true });
const stale = (currentRevision: number) => ({
  outcome: 'conflict',
  code: 'stale_revision',
  currentRevision,
});

describe('revision rules', () => {
  it('applies a put above what is stored, or onto nothing', () => {
    expect(decidePut(null, 1, false)).toEqual({ outcome: 'apply' });
    expect(decidePut(live(3), 4, false)).toEqual({ outcome: 'apply' });
    expect(decidePut(tombstone(3), 4, false)).toEqual({ outcome: 'apply' });
  });

  it('treats the stored revision with the same content as a replay, with other content as a conflict', () => {
    expect(decidePut(live(3), 3, true)).toEqual({ outcome: 'replay' });
    expect(decidePut(live(3), 3, false)).toEqual({
      outcome: 'conflict',
      code: 'digest_conflict',
      currentRevision: 3,
    });
  });

  it('refuses a put below what is stored, and one not above a tombstone', () => {
    expect(decidePut(live(3), 2, true)).toEqual(stale(3));
    expect(decidePut(tombstone(3), 3, true)).toEqual(stale(3));
    expect(decidePut(tombstone(3), 2, false)).toEqual(stale(3));
  });

  it('applies a delete at or above what is stored, also for an unknown key', () => {
    expect(decideDelete(null, 5)).toEqual({ outcome: 'apply' });
    expect(decideDelete(live(3), 3)).toEqual({ outcome: 'apply' });
    expect(decideDelete(live(3), 4)).toEqual({ outcome: 'apply' });
    expect(decideDelete(tombstone(3), 4)).toEqual({ outcome: 'apply' });
    expect(decideDelete(tombstone(3), 3)).toEqual({ outcome: 'replay' });
    expect(decideDelete(live(3), 2)).toEqual(stale(3));
  });

  it('never lets a sequence of writes lower the stored revision or revive a withdrawn entry', () => {
    let seed = 7;
    const random = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % n;
    };
    for (let run = 0; run < 200; run++) {
      let stored: StoredRevision | null = null;
      for (let step = 0; step < 30; step++) {
        const revision = 1 + random(8);
        const before: StoredRevision | null = stored;
        if (random(3) === 0) {
          if (decideDelete(stored, revision).outcome === 'apply') stored = tombstone(revision);
        } else if (decidePut(stored, revision, random(2) === 0).outcome === 'apply') {
          stored = live(revision);
        }
        if (before && stored) {
          expect(stored.revision).toBeGreaterThanOrEqual(before.revision);
          if (before.deleted && !stored.deleted)
            expect(stored.revision).toBeGreaterThan(before.revision);
        }
      }
    }
  });
});
