/**
 * Lightweight, zero-dependency seeded PRNG & property-based test harness.
 * Set `PROP_SEED=<int>` to replay any failure deterministically.
 */

export class Rng {
  private state: number;

  constructor(readonly seed: number) {
    this.state = seed >>> 0;
  }

  /** Uniform float in [0, 1). */
  next(): number {
    let t = (this.state += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  int(min: number, max: number): number {
    return min + Math.floor(this.next() * (max - min + 1));
  }

  bool(p = 0.5): boolean {
    return this.next() < p;
  }

  pick<T>(items: readonly T[]): T {
    return items[this.int(0, items.length - 1)]!;
  }

  array<T>(gen: (rng: Rng) => T, minLen = 0, maxLen = 12): T[] {
    const len = this.int(minLen, maxLen);
    return Array.from({ length: len }, () => gen(this));
  }

  string(alphabet: string, minLen = 0, maxLen = 32): string {
    const chars = [...alphabet];
    const len = this.int(minLen, maxLen);
    let out = '';
    for (let i = 0; i < len; i++) out += chars[this.int(0, chars.length - 1)];
    return out;
  }

  unicodeString(minLen = 0, maxLen = 40): string {
    const pool =
      'abcXYZ0123456789 _-.,:;!?/\\()[]{}<>"\'`*~@#%&+=\r\n\téüñßпривет日本語🚀🔥\u0000\u200b';
    return this.string(pool, minLen, maxLen);
  }

  hex(len: number): string {
    return this.string('0123456789abcdef', len, len);
  }

  jsonValue(depth = 0): unknown {
    if (depth >= 3) {
      return this.pick([null, true, false, 0, -1, 42.5, '', 'str', this.unicodeString(0, 10)]);
    }
    switch (this.int(0, 5)) {
      case 0:
        return null;
      case 1:
        return this.bool();
      case 2:
        return this.int(-1000, 1000) / (this.bool() ? 1 : 3);
      case 3:
        return this.unicodeString(0, 20);
      case 4:
        return this.array((r) => r.jsonValue(depth + 1), 0, 4);
      default: {
        const obj: Record<string, unknown> = {};
        for (let i = 0; i < this.int(0, 4); i++) {
          const key = this.pick([
            'kind',
            'article',
            'frames',
            'segments',
            'title',
            'sections',
            'id',
            'atMs',
            this.string('abc123', 1, 6),
          ]);
          obj[key] = this.jsonValue(depth + 1);
        }
        return obj;
      }
    }
  }
}

export function forAll<T>(
  gen: (rng: Rng) => T,
  check: (value: T, rng: Rng) => void,
  { runs = 150, seed = Number(process.env.PROP_SEED ?? 0x5eed1234) } = {},
): void {
  const rng = new Rng(seed);
  for (let i = 0; i < runs; i++) {
    const value = gen(rng);
    try {
      check(value, rng);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Property failed on run ${i + 1}/${runs} (PROP_SEED=${seed}): ${detail}\nInput: ${JSON.stringify(value)}`,
        { cause: error },
      );
    }
  }
}
