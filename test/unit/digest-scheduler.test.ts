import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DigestsRepo } from '../../src/db/digests-repo.js';
import type { FrameId } from '../../src/article/article.js';
import { DigestImages } from '../../src/digest/digest-images.js';
import { DigestScheduler } from '../../src/digest/digest-scheduler.js';
import { DigestWriter } from '../../src/digest/digest-writer.js';
import type { DigestClaim, DigestPost, DigestSettings } from '../../src/domain/digest.js';
import { TransientError, UserError } from '../../src/lib/errors.js';
import type { SourceProvider } from '../../src/sources/source-provider.js';
import type { LlmRegistry } from '../../src/llm/llm-registry.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const settings: DigestSettings = {
  sectionId: 1,
  times: ['08:00', '20:00'],
  timeZone: 'UTC',
  provider: 'codex',
  model: 'm',
  prompt: null,
};

/** The repository's queue in memory, with the rules its SQL has (tested in `test/db`). */
function fakeDigests(stored: DigestSettings[] = [settings]) {
  const state = {
    settings: stored,
    through: new Map(stored.map((item) => [item.sectionId, Date.now()])),
    queries: 0,
    /** The posts a new digest would be given, by the earlier digest that had them. */
    posts: [{ coveredIn: null }] as { coveredIn: number | null }[],
    rows: [] as { claim: DigestClaim; status: string; retryAt: number; error: string | null }[],
  };
  const row = (claim: DigestClaim) => state.rows.find((item) => item.claim.id === claim.id)!;
  const add = (sectionId: number, windowEnd: Date) => {
    const claim = { id: state.rows.length + 1, sectionId, windowEnd, claimToken: 0, attempts: 0 };
    state.rows.push({ claim, status: 'queued', retryAt: 0, error: null });
    return claim.id;
  };
  const repo = {
    settings: async () => (state.queries++, state.settings),
    settingsOf: async (id: number) => state.settings.find((item) => item.sectionId === id) ?? null,
    latest: async (id: number) => {
      const last = state.rows.findLast((item) => item.claim.sectionId === id);
      return last ? { id: last.claim.id, status: last.status } : null;
    },
    posts: async () => state.posts,
    saveSettings: vi.fn(async (next: DigestSettings) => {
      state.settings = [...state.settings.filter((s) => s.sectionId !== next.sectionId), next];
      state.through.set(next.sectionId, Date.now());
    }),
    schedule: async (slots: { sectionId: number; at: Date }[]) => {
      const due = slots.filter((slot) => slot.at.getTime() > state.through.get(slot.sectionId)!);
      for (const slot of due) {
        state.through.set(slot.sectionId, slot.at.getTime());
        add(slot.sectionId, slot.at);
      }
      return due.length;
    },
    create: async (sectionId: number) => add(sectionId, new Date()),
    requeue: async (id: number) => {
      Object.assign(state.rows[id - 1]!, { status: 'queued', retryAt: 0, error: null });
      state.rows[id - 1]!.claim.attempts = 0;
    },
    claimNext: async () => {
      const next = state.rows.find((r) => r.status === 'queued' && r.retryAt <= Date.now());
      if (!next) return null;
      next.status = 'running';
      next.claim.attempts++;
      return { ...next.claim };
    },
    msUntilNext: async () => {
      const due = state.rows.filter((r) => r.status === 'queued').map((r) => r.retryAt);
      return due.length ? Math.max(0, Math.min(...due) - Date.now()) : null;
    },
    complete: vi.fn(async (claim: DigestClaim) => {
      row(claim).status = 'done';
      return true;
    }),
    fail: async (claim: DigestClaim, error: string) => {
      Object.assign(row(claim), { status: 'failed', error });
    },
    retryLater: async (claim: DigestClaim, error: string | null, ms: number) => {
      Object.assign(row(claim), { status: 'queued', error, retryAt: Date.now() + ms });
    },
  };
  return { state, repo: repo as unknown as DigestsRepo & typeof repo };
}

const result = {
  title: null,
  content: 'x',
  provider: 'codex',
  model: 'm',
  postIds: [1],
  images: [],
};
const llms = {
  get: (id: string) => {
    if (id !== 'codex') throw new UserError('Unknown LLM provider');
    return {};
  },
};

const setup = (fake = fakeDigests()) => {
  const write = vi.fn(async (_claim: DigestClaim, _signal: AbortSignal) => result);
  const scheduler = new DigestScheduler(fake.repo, { write }, llms);
  return { ...fake, write, scheduler };
};

describe('DigestScheduler', () => {
  beforeEach(() => vi.useFakeTimers({ now: Date.UTC(2026, 11, 22, 9) }));
  afterEach(() => vi.useRealTimers());

  it('writes one digest at each time and is silent in between', async () => {
    const { state, write, scheduler } = setup();
    scheduler.start();
    await vi.advanceTimersByTimeAsync(0);
    const idle = state.queries;
    await vi.advanceTimersByTimeAsync(11 * HOUR - 1);
    expect(write).not.toHaveBeenCalled();
    expect(state.queries).toBe(idle);
    await vi.advanceTimersByTimeAsync(1);
    expect(write).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(24 * HOUR);
    expect(state.rows.map((row) => [row.claim.windowEnd.toISOString(), row.status])).toEqual([
      ['2026-12-22T20:00:00.000Z', 'done'],
      ['2026-12-23T08:00:00.000Z', 'done'],
      ['2026-12-23T20:00:00.000Z', 'done'],
    ]);
    await scheduler.stop();
    await vi.advanceTimersByTimeAsync(24 * HOUR);
    expect(write).toHaveBeenCalledTimes(3);
  });

  it('keeps the schedules of several sections apart, in their own zones', async () => {
    const { state, scheduler } = setup(
      fakeDigests([
        settings,
        { ...settings, sectionId: 2, times: ['06:30'], timeZone: 'America/New_York' },
        { ...settings, sectionId: 3, times: [] },
      ]),
    );
    scheduler.start();
    await vi.advanceTimersByTimeAsync(24 * HOUR);
    expect(
      state.rows.map((row) => [row.claim.sectionId, row.claim.windowEnd.toISOString()]),
    ).toEqual([
      [2, '2026-12-22T11:30:00.000Z'],
      [1, '2026-12-22T20:00:00.000Z'],
      [1, '2026-12-23T08:00:00.000Z'],
    ]);
    await scheduler.stop();
  });

  it('makes up for the latest time missed while the app was down, once', async () => {
    const fake = fakeDigests();
    fake.state.through.set(1, Date.now() - 3 * 24 * HOUR);
    const first = setup(fake);
    first.scheduler.start();
    await vi.advanceTimersByTimeAsync(0);
    await first.scheduler.stop();
    const second = setup(fake);
    second.scheduler.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.state.rows.map((row) => row.claim.windowEnd.toISOString())).toEqual([
      '2026-12-22T08:00:00.000Z',
    ]);
    expect(second.write).not.toHaveBeenCalled();
    await second.scheduler.stop();
  });

  it('applies a new schedule at once and validates it', async () => {
    const { state, repo, write, scheduler } = setup(fakeDigests([]));
    scheduler.start();
    await vi.advanceTimersByTimeAsync(48 * HOUR);
    expect(write).not.toHaveBeenCalled();
    await expect(scheduler.create(1)).rejects.toThrow('Set up this digest first');

    await scheduler.configure({ ...settings, times: ['21:00', '10:00', '21:00'] });
    expect(repo.saveSettings.mock.lastCall![0].times).toEqual(['10:00', '21:00']);
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(state.rows).toHaveLength(1);

    for (const [bad, message] of [
      [{ times: ['25:00'] }, 'not a time'],
      [{ timeZone: 'Mars/Base' }, 'not a time zone'],
      [{ provider: 'gpt' }, 'Unknown LLM provider'],
      [{ model: '' }, 'Choose a model'],
    ] as const)
      await expect(scheduler.configure({ ...settings, ...bad } as DigestSettings)).rejects.toThrow(
        message,
      );
    expect(repo.saveSettings).toHaveBeenCalledTimes(1);
    await scheduler.stop();
  });

  it('retries what may pass after 1, 5 and 30 minutes, and fails the rest', async () => {
    const { state, write, scheduler } = setup();
    write.mockRejectedValue(new TransientError('busy'));
    scheduler.start();
    await scheduler.create(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(state.rows[0]).toMatchObject({ status: 'queued', error: 'busy' });
    for (const [minutes, calls] of [
      [1, 2],
      [5, 3],
      [30, 4],
    ] as const) {
      await vi.advanceTimersByTimeAsync(minutes * MINUTE - 1);
      expect(write).toHaveBeenCalledTimes(calls - 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(write).toHaveBeenCalledTimes(calls);
    }
    expect(state.rows[0]).toMatchObject({ status: 'failed', error: 'busy' });

    write.mockRejectedValueOnce(new Error('no quota')).mockResolvedValue(result);
    await scheduler.rewrite(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(state.rows[0]).toMatchObject({ status: 'failed', error: 'no quota' });
    await scheduler.rewrite(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(state.rows[0]).toMatchObject({ status: 'done' });
    await scheduler.stop();
  });

  it('writes a digest asked for while another is written, and requeues one cut short', async () => {
    const { state, write, scheduler } = setup(
      fakeDigests([settings, { ...settings, sectionId: 2 }]),
    );
    const { promise, resolve } = Promise.withResolvers<typeof result>();
    write.mockImplementationOnce(() => promise);
    scheduler.start();
    await scheduler.create(1);
    await vi.advanceTimersByTimeAsync(0);
    await scheduler.create(2);
    expect(write).toHaveBeenCalledTimes(1);
    write.mockImplementationOnce(
      (_claim, signal) =>
        new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason))),
    );
    resolve(result);
    await vi.advanceTimersByTimeAsync(0);
    expect(write).toHaveBeenCalledTimes(2);
    await scheduler.stop();
    expect(state.rows.map((row) => row.status)).toEqual(['done', 'queued']);
  });

  it('starts a digest by hand only when there is something new and none is being written', async () => {
    const { state, write, scheduler } = setup();
    state.posts = [];
    await expect(scheduler.create(1)).rejects.toThrow('No analyzed posts');
    state.posts = [{ coveredIn: null }];
    expect(await scheduler.create(1)).toBe(1);
    expect(await scheduler.create(1)).toBe(1);
    scheduler.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(write).toHaveBeenCalledTimes(1);

    state.posts = [{ coveredIn: 1 }];
    await expect(scheduler.create(1)).rejects.toThrow('use Regenerate');
    await scheduler.rewrite(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(write).toHaveBeenCalledTimes(2);

    state.posts = [{ coveredIn: 1 }, { coveredIn: null }];
    expect(await scheduler.create(1)).toBe(2);
    await scheduler.stop();
  });

  it('survives a database that is away', async () => {
    const { repo, write, scheduler } = setup();
    vi.spyOn(repo, 'claimNext').mockRejectedValueOnce(new Error('gone'));
    scheduler.start();
    await scheduler.create(1);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(write).toHaveBeenCalledTimes(1);
    await scheduler.stop();
  });
});

const post = (id: number, coveredIn: number | null): DigestPost => ({
  id,
  title: 't',
  url: 'u',
  publishedAt: new Date(),
  channel: 'c',
  provider: 'telegram',
  hasArticle: false,
  text: '',
  analysis: 'a',
  coveredIn,
});

const setupWriter = (
  posts: DigestPost[],
  answer = '# Big **news** [P1]\n\nText ![c](I2) [P1]\n',
) => {
  const complete = vi.fn(
    async (_request: { model: string; system: string; prompt: string }) => answer,
  );
  const transcripts = vi.fn(async (_ids: number[]) => new Map());
  const imageCandidates = vi.fn(async (_ids: number[]) => []);
  const collect = vi.fn(async () => []);
  const writer = new DigestWriter(
    {
      settingsOf: async () => ({ ...settings, section: 'Trading' }),
      posts: async () => posts,
      previous: async () => [],
      transcripts,
      imageCandidates,
    },
    { get: () => ({ complete }) } as unknown as LlmRegistry,
    { collect },
  );
  return { writer, complete, transcripts, imageCandidates, collect };
};

describe('DigestWriter', () => {
  const claim = { id: 5, sectionId: 1, windowEnd: new Date(), claimToken: 1, attempts: 1 };
  const signal = new AbortController().signal;

  it('asks the chosen agent, with speech and images only of posts no digest had', async () => {
    const { writer, complete, transcripts, imageCandidates, collect } = setupWriter([
      post(1, 4),
      post(2, null),
    ]);
    expect(await writer.write(claim, signal)).toEqual({
      title: 'Big news',
      content: 'Text ![c](I2) [P1]',
      provider: 'codex',
      model: 'm',
      postIds: [1, 2],
      images: [],
    });
    expect(transcripts).toHaveBeenCalledWith([2]);
    expect(imageCandidates).toHaveBeenCalledWith([2]);
    expect(collect).toHaveBeenCalledWith([], [2]);
    expect(complete.mock.lastCall![0]).toMatchObject({ model: 'm', signal });
    expect(complete.mock.lastCall![0].system).toContain('## Setups');
    expect(complete.mock.lastCall![0].prompt).toContain('Digest of "Trading"');
  });

  it('refuses a headline without a digest', async () => {
    const { writer } = setupWriter([post(1, null)], '# Only this');
    await expect(writer.write(claim, signal)).rejects.toThrow('only a headline');
  });

  it('asks nobody when there is nothing to write about', async () => {
    for (const posts of [[], [post(1, 4)]]) {
      const { writer, complete } = setupWriter(posts);
      expect(await writer.write(claim, signal)).toMatchObject({ provider: null, postIds: [] });
      expect(complete).not.toHaveBeenCalled();
    }
  });
});

describe('DigestImages', () => {
  it('uses stored frames, copies pictures, and leaves out what it cannot have', async () => {
    const jpeg = { contentType: 'image/jpeg', data: new Uint8Array([1]), width: 3, height: 2 };
    const postPicture = vi
      .fn()
      .mockResolvedValueOnce(jpeg)
      .mockResolvedValueOnce({ ...jpeg, contentType: 'image/png' })
      .mockRejectedValueOnce(new Error('gone'));
    const images = new DigestImages(
      { get: () => ({ postPicture }) as unknown as SourceProvider },
      { add: async () => 'f'.repeat(64) as FrameId },
    );
    const picture = {
      kind: 'picture',
      postId: 7,
      description: '',
      source: { kind: 'telegram', uri: 'tg://chat/-1/2' },
    } as const;
    const frame = { path: '/frames/x.webp', width: 9, height: 8, atMs: 5 };
    expect(
      await images.collect(
        [{ kind: 'frame', postId: 6, description: '', ...frame }, picture, picture, picture],
        [2, 1, 3, 4, 9],
      ),
    ).toEqual([
      {
        ref: 2,
        postId: 7,
        path: `/pictures/${'f'.repeat(64)}.jpg`,
        width: 3,
        height: 2,
        atMs: null,
      },
      { ref: 1, postId: 6, ...frame },
    ]);
  });
});
