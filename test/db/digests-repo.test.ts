import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { type Sql, createSql } from '../../src/db/client.js';
import { DigestsRepo } from '../../src/db/digests-repo.js';
import { migrate } from '../../src/db/migrate.js';
import type { DigestImage, DigestSettings } from '../../src/domain/digest.js';

const url =
  process.env.TEST_DATABASE_URL ?? 'postgres://postgres:test-only@127.0.0.1:54331/tldr_test';
if (!/^\/\w*_test$/.test(new URL(url).pathname))
  throw new Error('TEST_DATABASE_URL must name a database ending in "_test"');

const HOUR = 3_600_000;
const LEASE = 600_000;
const END = new Date('2026-12-22T16:00:00Z');
const at = (hours: number, from = END) => new Date(from.getTime() + hours * HOUR);

let sql: Sql;
let repo: DigestsRepo;

beforeAll(async () => {
  const admin = createSql(url, { max: 1 });
  await admin`drop schema public cascade`;
  await admin`create schema public`;
  await migrate(admin);
  await admin.end();
  sql = createSql(url);
  repo = new DigestsRepo(sql);
});
afterAll(() => sql.end());
beforeEach(async () => {
  await sql`truncate sections, channels, digests, digest_settings restart identity cascade`;
  await sql`insert into sections (name, position) values ('Trading', 1), ('AI', 2), ('Gym', 3)`;
  await sql`insert into channels (provider, external_id, handle, title, url, section_id) values
    ('youtube', 'a', 'a', 'Krown', 'u', 1), ('telegram', 'b', 'b', 'Dev', 'u', 2),
    ('instagram', 'c', 'c', 'Coach', 'u', 3), ('x', 'd', 'd', 'Unsorted', 'u', null)`;
  await repo.saveSettings(settings);
});

const settings: DigestSettings = {
  sectionId: 1,
  times: ['08:00', '20:00'],
  timeZone: 'Europe/Berlin',
  provider: 'codex',
  model: 'm',
  prompt: null,
};

async function addPost(channel: number, publishedAt: Date, summary: string | null = 'analysis') {
  const [row] = await sql<{ id: number }[]>`
    insert into posts (channel_id, external_id, published_at, text, url, status, summary)
    values (${channel}, gen_random_uuid(), ${publishedAt}, 'First line', 'https://x.test',
      ${summary === null ? 'new' : 'done'}, ${summary}) returning id`;
  return row!.id;
}

const written = (
  fields: { content?: string; postIds?: number[]; images?: DigestImage[] } = {},
) => ({
  title: 'Headline',
  content: 'text',
  provider: 'codex',
  model: 'm',
  postIds: [],
  images: [],
  ...fields,
});

async function write(windowEnd: Date, postIds: number[], sectionId = 1) {
  const [row] = await sql<{ id: number }[]>`
    insert into digests (section_id, window_end) values (${sectionId}, ${windowEnd}) returning id`;
  const claim = (await repo.claimNext(LEASE))!;
  expect(claim).toMatchObject({ id: row!.id, sectionId });
  await repo.complete(claim, written({ postIds }));
  return claim.id;
}

it('saves the settings of each section and lists the sections with digests', async () => {
  const other = { ...settings, sectionId: 3, times: [], prompt: 'Mine', timeZone: 'UTC' };
  await repo.saveSettings(other);
  expect(await repo.settings()).toEqual([settings, other]);
  await repo.saveSettings({ ...other, prompt: null });
  expect(await repo.settingsOf(3)).toEqual({ ...other, prompt: null, section: 'Gym' });
  expect(await repo.settingsOf(2)).toBeNull();

  await sql`update sections set position = 0 where id = 3`;
  const id = await write(END, []);
  await repo.create(3);
  expect(await repo.sections()).toEqual([
    { id: 3, name: 'Gym', settings: { times: [], timeZone: 'UTC' }, unread: false, writing: true },
    {
      id: 1,
      name: 'Trading',
      settings: { times: settings.times, timeZone: 'Europe/Berlin' },
      unread: true,
      writing: false,
    },
  ]);
  // Turned off, a section keeps the digests it has.
  await repo.markRead(id);
  await repo.removeSettings(1);
  expect((await repo.sections())[1]).toMatchObject({ id: 1, settings: null, unread: false });
  await sql`delete from sections where id = 1`;
  expect(await repo.get(id)).toBeNull();
});

it('schedules each time of each section once, and none from before it was saved', async () => {
  await repo.saveSettings({ ...settings, sectionId: 2 });
  const [past, first, second] = [-1, 1, 2].map((hours) => at(hours, new Date()));
  expect(await repo.schedule([])).toBe(0);
  expect(await repo.schedule([{ sectionId: 1, at: past! }])).toBe(0);
  const slots = [
    { sectionId: 1, at: first! },
    { sectionId: 2, at: second! },
    { sectionId: 3, at: second! },
  ];
  const both = await Promise.all([repo.schedule(slots), repo.schedule(slots)]);
  expect(both.toSorted()).toEqual([0, 2]);
  expect(await repo.latest(1)).toMatchObject({ windowEnd: first, status: 'queued' });
  expect(await repo.latest(2)).toMatchObject({ windowEnd: second, sectionId: 2 });
  // Deleting a digest does not bring it back.
  await repo.delete((await repo.latest(1))!.id);
  expect(await repo.schedule(slots)).toBe(0);
  expect(await repo.latest(1)).toBeNull();
});

it('claims a digest once, holds back retries and takes over expired leases', async () => {
  const id = await repo.create(1);
  const claims = await Promise.all([repo.claimNext(LEASE), repo.claimNext(LEASE)]);
  const claim = claims.find((item) => item !== null)!;
  expect(claims).toContain(null);
  expect(claim).toMatchObject({ id, attempts: 1 });
  expect(await repo.msUntilNext(LEASE)).toBeGreaterThan(LEASE - 60_000);

  await repo.retryLater(claim, 'busy', 60_000);
  expect(await repo.claimNext(LEASE)).toBeNull();
  const wait = (await repo.msUntilNext(LEASE))!;
  expect(wait).toBeGreaterThan(50_000);
  expect(wait).toBeLessThanOrEqual(60_000);
  expect(await repo.get(id)).toMatchObject({ status: 'queued', error: 'busy' });

  await repo.requeue(id);
  const stalled = (await repo.claimNext(LEASE))!;
  expect(stalled.attempts).toBe(1);
  await repo.requeue(id); // running: nothing to do
  expect(await repo.claimNext(LEASE)).toBeNull();
  await sql`update digests set claimed_at = now() - interval '1 hour'`;
  const taken = (await repo.claimNext(LEASE))!;
  expect(taken.attempts).toBe(2);
  // The stalled run's writes no longer count.
  const result = written({ content: 'x' });
  expect(await repo.complete(stalled, result)).toBe(false);
  await repo.fail(stalled, 'late');
  expect(await repo.get(id)).toMatchObject({ status: 'running', content: null });
  expect(await repo.complete(taken, result)).toBe(true);
  expect(await repo.msUntilNext(LEASE)).toBeNull();
  expect(await repo.get(id)).toMatchObject({ status: 'done', content: 'x', error: null });
});

it('keeps the text while a digest is written again, and replaces its sources', async () => {
  const [a, b] = [await addPost(1, at(-3)), await addPost(1, at(-2))];
  const id = await write(END, [b, a, 999]);
  expect((await repo.sources([id])).map((source) => source.id)).toEqual([a, b]);
  await repo.requeue(id);
  expect(await repo.get(id)).toMatchObject({ status: 'queued', content: 'text' });
  const claim = (await repo.claimNext(LEASE))!;
  await repo.fail(claim, 'no quota');
  expect(await repo.get(id)).toMatchObject({ status: 'failed', content: 'text' });
  await repo.requeue(id);
  await repo.complete((await repo.claimNext(LEASE))!, written({ content: 'new', postIds: [b] }));
  expect(await repo.sources([id])).toEqual([
    expect.objectContaining({
      id: b,
      title: 'First line',
      channel: 'Krown',
      provider: 'youtube',
      hasArticle: false,
    }),
  ]);
});

it('gives a digest the analyzed posts of its sections and hours', async () => {
  const inside = await addPost(1, at(-23.9));
  const last = await addPost(1, END);
  await addPost(1, at(-24)); // the day before
  await addPost(1, at(0.1)); // after
  await addPost(1, at(-1), null); // not analyzed
  await addPost(2, at(-1)); // another section
  await addPost(4, at(-1)); // no section
  const redone = await addPost(1, at(-1));
  await sql`update posts set status = 'queued', queued_at = now() where id = ${redone}`;
  const posts = await repo.posts({ id: 0, sectionId: 1, windowEnd: END });
  expect(posts.map((post) => post.id)).toEqual([inside, redone, last]);
  expect(posts[0]).toMatchObject({ analysis: 'analysis', text: 'First line', coveredIn: null });
});

it('marks what an earlier digest had and brings in what it missed', async () => {
  const morning = at(-12);
  const covered = await addPost(1, at(-20));
  const missed = await addPost(1, at(-30), null);
  const dayBefore = await addPost(1, at(-29));
  const old = await addPost(1, at(-80));
  const first = await write(morning, [covered, dayBefore]);
  await sql`update posts set summary = 'late', status = 'done' where id in (${missed}, ${old})`;

  const next = await repo.posts({ id: 0, sectionId: 1, windowEnd: END });
  expect(next.map((post) => [post.id, post.coveredIn])).toEqual([
    [missed, null],
    [covered, first],
  ]);
  // Another section's digest counts for nothing here.
  await write(at(-1), [missed], 2);
  expect(await repo.posts({ id: 0, sectionId: 1, windowEnd: END })).toEqual(next);
  // Written again, the first digest is not its own past.
  const again = await repo.posts({ id: first, sectionId: 1, windowEnd: morning });
  expect(again.map((post) => [post.id, post.coveredIn])).toEqual([
    [missed, null],
    [dayBefore, null],
    [covered, null],
  ]);
  // Once the next digest had it, the missed post is done with.
  await write(END, [covered, missed]);
  expect(await repo.posts({ id: 0, sectionId: 1, windowEnd: at(12) })).toEqual([]);
});

it('returns previous digests oldest first and the history newest first', async () => {
  const ids = [await write(at(-72), []), await write(at(-48), []), await write(at(-24), [])];
  const other = await write(at(-20), [], 2);
  const empty = await repo.create(1);
  await repo.complete((await repo.claimNext(LEASE))!, {
    ...written(),
    provider: null,
    model: null,
  });
  const previous = async (windowEnd: Date, limit: number) =>
    (await repo.previous({ sectionId: 1, windowEnd }, limit)).map((digest) => digest.id);
  expect(await previous(new Date(Date.now() + HOUR), 2)).toEqual(ids.slice(1));
  expect(await previous(at(-24), 5)).toEqual(ids.slice(0, 2));
  expect((await repo.latestWritten()).map((digest) => digest.id)).toEqual([
    (await repo.latest(1))!.id,
    other,
  ]);

  const history = async (windowEnd: Date, limit: number) =>
    (await repo.history({ sectionId: 1, windowEnd }, limit)).map((digest) => digest.id);
  const all = (await repo.history({ sectionId: 1, windowEnd: at(-72) }, 1)).map((d) => d.id);
  expect(all.toSorted()).toEqual([...ids, empty].toSorted());
  expect(await history(at(-24), 2)).toEqual(all);
  await sql`insert into digests (section_id, window_end)
    select 1, ${at(-100)}::timestamptz - n * interval '1 day' from generate_series(1, 30) n`;
  // Newest first down to the limit, or to ten past an older one.
  expect(await history((await repo.latest(1))!.windowEnd, 12)).toHaveLength(12);
  expect(await history(at(-48), 2)).toHaveLength(13);
});

it('is unread from the time it is written until it is opened', async () => {
  const id = await write(END, []);
  const first = (await repo.get(id))!;
  expect(first).toMatchObject({ readAt: null, title: 'Headline' });
  await repo.markRead(id);
  const read = (await repo.get(id))!.readAt;
  expect(read).not.toBeNull();
  await repo.markRead(id);
  expect((await repo.get(id))!.readAt).toEqual(read);
  await repo.requeue(id);
  await repo.complete((await repo.claimNext(LEASE))!, written());
  expect((await repo.get(id))!.readAt).toBeNull();
  // One with nothing to read yet cannot be read.
  const pending = await repo.create(1);
  await repo.markRead(pending);
  expect((await repo.get(pending))!.readAt).toBeNull();
});

it('offers article frames and analyzed Telegram pictures, and keeps the chosen ones', async () => {
  const [a, b] = [await addPost(1, at(-3)), await addPost(2, at(-2))];
  const frame = 'a'.repeat(64);
  await sql.begin(async (tx) => {
    await tx`insert into post_articles (post_id, title, dek, audience, language)
      values (${a}, 'T', '', '', 'en')`;
    await tx`insert into post_frames (post_id, position, frame_id, at_ms, width, height)
      values (${a}, 0, ${frame}, 5000, 640, 360)`;
    await tx`insert into post_article_sections
        (post_id, position, heading, at_ms, paragraphs, frame_id, figure_at_ms, caption, alt)
      values (${a}, 0, 'H', 0, '{}', ${frame}, 5000, 'The chart', 'Lines'),
        (${a}, 1, 'I', 0, '{}', null, null, null, null)`;
    await tx`insert into post_media
        (post_id, position, content_type, url, source_kind, source_uri, analysis)
      values (${b}, 0, 'image', 'u', 'telegram', 'tg://chat/-1/2', 'A table'),
        (${b}, 1, 'image', 'u', 'telegram', 'tg://chat/-1/3', null),
        (${b}, 2, 'video', 'u', 'telegram', 'tg://chat/-1/4', 'A video'),
        (${b}, 3, 'image', 'u', 'http', 'https://x.test/a.png', 'Elsewhere')`;
  });
  const path = `/frames/${frame}.webp`;
  expect(await repo.imageCandidates([a, b])).toEqual([
    {
      kind: 'frame',
      postId: a,
      path,
      width: 640,
      height: 360,
      atMs: 5000,
      description: 'The chart — Lines',
    },
    {
      kind: 'picture',
      postId: b,
      source: { kind: 'telegram', uri: 'tg://chat/-1/2' },
      description: 'A table',
    },
  ]);
  const image = { ref: 2, postId: a, path, width: 640, height: 360, atMs: 5000 };
  const id = await repo.create(1);
  await repo.complete(
    (await repo.claimNext(LEASE))!,
    written({ postIds: [a], images: [image, { ...image, ref: 3, postId: 999 }] }),
  );
  expect(await repo.images([id])).toEqual([{ digestId: id, ...image }]);
  await repo.requeue(id);
  await repo.complete((await repo.claimNext(LEASE))!, written({ postIds: [a] }));
  expect(await repo.images([id])).toEqual([]);
});

it('reads the speech of several posts at once', async () => {
  const [a, b] = [await addPost(1, at(-3)), await addPost(1, at(-2))];
  await sql.begin(async (tx) => {
    await tx`insert into post_transcripts (post_id, duration_ms, writer, writer_model, engine)
      select id, 1, '', '', '' from posts`;
    await tx`insert into post_transcript_segments (post_id, position, start_ms, end_ms, text, video_number)
      values (${b}, 1, 5, 6, 'two', null), (${b}, 0, 0, 1, 'one', null), (${a}, 0, 0, 1, 'hi', 1)`;
  });
  const transcripts = await repo.transcripts([a, b]);
  expect(transcripts.get(a)).toEqual([{ startMs: 0, endMs: 1, text: 'hi', videoNumber: 1 }]);
  expect(transcripts.get(b)!.map((segment) => segment.text)).toEqual(['one', 'two']);
  expect(await repo.transcripts([])).toEqual(new Map());
});
