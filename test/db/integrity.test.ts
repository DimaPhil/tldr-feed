import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mediaJobKey } from '../../src/analysis/post-analyzer.js';
import type { AvatarService } from '../../src/channels/avatar-service.js';
import { ChannelService } from '../../src/channels/channel-service.js';
import { PostFeed } from '../../src/channels/post-feed.js';
import { CategoriesRepo } from '../../src/db/categories-repo.js';
import { ChannelsRepo } from '../../src/db/channels-repo.js';
import { type Sql, createSql } from '../../src/db/client.js';
import { migrate } from '../../src/db/migrate.js';
import { type PostClaim, PostsRepo } from '../../src/db/posts-repo.js';
import { SectionsRepo } from '../../src/db/sections-repo.js';
import type { Channel, FetchedMedia, FetchedPost, MediaSource } from '../../src/domain/models.js';
import { UserError } from '../../src/lib/errors.js';
import type { SourceProvider } from '../../src/sources/source-provider.js';
import { SourceRegistry } from '../../src/sources/source-registry.js';

const url =
  process.env.TEST_DATABASE_URL ?? 'postgres://postgres:test-only@127.0.0.1:54331/tldr_test';
if (!/^\/\w*_test$/.test(new URL(url).pathname))
  throw new Error('TEST_DATABASE_URL must name a database ending in "_test"');

let sql: Sql;
let posts: PostsRepo;
let channels: ChannelsRepo;
let categories: CategoriesRepo;

beforeAll(async () => {
  const admin = createSql(url, { max: 1 });
  await admin`drop schema public cascade`;
  await admin`create schema public`;
  await migrate(admin);
  await admin.end();
  sql = createSql(url);
});
afterAll(() => sql.end());
beforeEach(async () => {
  await sql`truncate categories, sections, channels, posts, post_media restart identity cascade`;
  posts = new PostsRepo(sql);
  channels = new ChannelsRepo(sql);
  categories = new CategoriesRepo(sql);
});

const LEASE = 60_000;
const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function post(id: string, fields: Partial<FetchedPost> = {}): FetchedPost {
  return {
    externalId: id,
    publishedAt: minutesAgo(1),
    text: `post ${id}`,
    url: `https://src.test/${id}`,
    links: [],
    media: [],
    ...fields,
  };
}

const item = (uri: string, kind: MediaSource['kind'] = 'http'): FetchedMedia => ({
  contentType: kind === 'youtube' ? 'video' : 'image',
  url: uri,
  source: { kind, uri },
});

async function channel(): Promise<Channel> {
  return channels.create({
    provider: 'x',
    externalId: `ext${Math.random()}`,
    handle: '@c',
    title: 'C',
    url: 'https://src.test',
    sectionId: null,
  });
}

async function claimed(id: number): Promise<PostClaim> {
  await posts.enqueue(id);
  const claim = await posts.claimNext();
  expect(claim?.id).toBe(id);
  return claim!;
}

const media = async (postId: number) =>
  sql<{ position: number; jobId: string | null; analysis: string | null; error: string | null }[]>`
    select position, job_id, analysis, error from post_media where post_id = ${postId} order by position`;

const timers = async (id: number) =>
  (
    await sql<{ status: string; claimed: boolean; retry: boolean; error: string | null }[]>`
      select status, claimed_at is not null as claimed, retry_at is not null as retry, error
      from posts where id = ${id}`
  )[0]!;

describe('fenced media writes', () => {
  it('ignores a stalled run’s late callbacks and writes only the claimed post’s items', async () => {
    const ch = await channel();
    const { inserted } = await posts.insertMany(ch.id, [
      post('1', { media: [item('https://cdn.test/a'), item('https://cdn.test/b')] }),
      post('2', { media: [item('https://cdn.test/c')] }),
    ]);
    const p = inserted.find((row) => row.externalId === '1');
    const other = inserted.find((row) => row.externalId === '2');
    const [first, second] = p!.media;
    const stale = await claimed(p!.id);
    await posts.saveMediaResult(stale, first!.id, { jobId: 'job-1' });
    await posts.saveMediaResult(stale, first!.id, { analysis: 'first' });

    // The lease expires and another worker takes over.
    await sql`update posts set claimed_at = now() - interval '1 hour' where id = ${p!.id}`;
    await posts.requeueStale(LEASE, [], 4);
    const current = (await posts.claimNext())!;
    expect(current.claimToken).toBeGreaterThan(stale.claimToken);
    await posts.saveMediaResult(stale, first!.id, { jobId: 'stale-job' });
    await posts.saveMediaResult(stale, first!.id, { error: 'stale error' });
    await posts.saveMediaResult(stale, second!.id, { analysis: 'stale analysis' });
    // A claim on one post cannot write another post's media.
    await posts.saveMediaResult(current, other!.media[0]!.id, { analysis: 'foreign' });
    // A new job alone keeps the analysis an earlier job stored.
    await posts.saveMediaResult(current, first!.id, { jobId: 'job-2' });
    expect(await media(p!.id)).toEqual([
      { position: 0, jobId: 'job-2', analysis: 'first', error: null },
      { position: 1, jobId: null, analysis: null, error: null },
    ]);
    expect(await media(other!.id)).toMatchObject([{ analysis: null }]);

    // An error replaces the analysis; a finished run writes nothing more.
    await posts.saveMediaResult(current, first!.id, { error: 'failed' });
    await posts.complete(p!.id, 'Summary', [], null, current.claimToken);
    await posts.saveMediaResult(current, second!.id, { analysis: 'late' });
    expect(await media(p!.id)).toEqual([
      { position: 0, jobId: 'job-2', analysis: null, error: 'failed' },
      { position: 1, jobId: null, analysis: null, error: null },
    ]);
  });

  it('waits for a media write in flight before a new claim takes the post', async () => {
    const ch = await channel();
    const [p] = (
      await posts.insertMany(ch.id, [post('1', { media: [item('https://cdn.test/a')] })])
    ).inserted;
    const stale = await claimed(p!.id);
    await sql`update posts set claimed_at = now() - interval '1 hour' where id = ${p!.id}`;
    // A write holding the lock `saveMediaResult` takes finishes before requeue can change the post.
    let requeue: Promise<number> | undefined;
    await sql.begin(async (tx) => {
      await tx`select 1 from posts where id = ${p!.id} and claim_token = ${stale.claimToken} for share`;
      requeue = posts.requeueStale(LEASE, [], 4);
      await sleep(150);
      expect(await timers(p!.id)).toMatchObject({ status: 'running' });
      await tx`update post_media set analysis = 'in flight' where post_id = ${p!.id}`;
    });
    expect(await requeue).toBe(1);
    expect(await timers(p!.id)).toMatchObject({ status: 'queued', claimed: false });
    expect(await media(p!.id)).toMatchObject([{ analysis: 'in flight' }]);
  });
});

describe('queue transitions', () => {
  it('keeps a redo forced in the same run when its held-back retry is hurried', async () => {
    const ch = await channel();
    const [p] = (await posts.insertMany(ch.id, [post('1')])).inserted;
    const first = await claimed(p!.id);
    await posts.complete(p!.id, 'done', [], null, first.claimToken);
    const redo = await claimed(p!.id);
    const before = (await posts.get(p!.id))!;
    expect(before).toMatchObject({ forceFresh: true, analysisRun: 1 });
    await posts.retryLater(p!.id, '503', 60_000, redo.claimToken);
    expect(await timers(p!.id)).toEqual({
      status: 'queued',
      claimed: false,
      retry: true,
      error: '503',
    });
    await posts.enqueue(p!.id);
    const after = (await posts.get(p!.id))!;
    expect(after).toMatchObject({ status: 'queued', forceFresh: true, analysisRun: 1 });
    expect(await timers(p!.id)).toEqual({
      status: 'queued',
      claimed: false,
      retry: false,
      error: null,
    });
    // The same request, so Media Ingest replays the same job.
    const source = { kind: 'http', uri: 'https://cdn.test/a' } as const;
    const key = (of: typeof before) =>
      mediaJobKey(ch, of, source, 'codex', 'Describe', of.forceFresh, 'understanding');
    expect(key(after)).toBe(key(before));
  });

  it('clears timers and errors of the states a post leaves', async () => {
    const ch = await channel();
    const [p] = (await posts.insertMany(ch.id, [post('1')])).inserted;
    const first = await claimed(p!.id);
    expect(await timers(p!.id)).toMatchObject({ status: 'running', claimed: true, retry: false });
    await posts.retryLater(p!.id, '503', 0, first.claimToken);
    const second = (await posts.claimNext())!;
    // A due retry runs without its old retry time.
    expect(await timers(p!.id)).toMatchObject({ status: 'running', claimed: true, retry: false });
    await posts.fail(p!.id, 'broken', second.claimToken);
    expect(await timers(p!.id)).toEqual({
      status: 'failed',
      claimed: false,
      retry: false,
      error: 'broken',
    });
    const third = await claimed(p!.id);
    await posts.complete(p!.id, 'Summary', [], null, third.claimToken);
    expect(await timers(p!.id)).toEqual({
      status: 'done',
      claimed: false,
      retry: false,
      error: null,
    });
  });
});

describe('categories', () => {
  it('stores the names current at completion, in order, without deleted ones', async () => {
    for (const name of ['AI', 'Old', 'Gone', 'Held']) await categories.create(name, '');
    const ids = new Map((await categories.list()).map((c) => [c.name, c.id]));
    const ch = await channel();
    const [p] = (await posts.insertMany(ch.id, [post('1')])).inserted;
    const claim = await claimed(p!.id);
    await categories.update(ids.get('Old')!, 'New', '');
    await categories.delete(ids.get('Gone')!);

    // A rename and a delete still uncommitted when the run completes: it waits for them.
    let locked!: () => void;
    const taken = new Promise<void>((resolve) => (locked = resolve));
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const editing = sql.begin(async (tx) => {
      await tx`update categories set name = 'Renamed' where id = ${ids.get('Held')!}`;
      await tx`delete from categories where id = ${ids.get('AI')!}`;
      locked();
      await held;
    });
    await taken;
    let finished = false;
    const completing = posts
      .complete(
        p!.id,
        'Summary',
        ['Old', 'AI', 'Gone', 'Held', 'Old'].map((name) => ids.get(name)!),
        null,
        claim.claimToken,
      )
      .then(() => (finished = true));
    await sleep(150);
    expect(finished).toBe(false);
    release();
    await Promise.all([editing, completing]);
    expect((await posts.get(p!.id))?.categories).toEqual(['New', 'Renamed']);
  });

  it('refuses names that differ only in case, and keeps names trimmed and comma-free', async () => {
    await categories.create('AI', '');
    await categories.create('Finance', '');
    await expect(categories.create('ai', '')).rejects.toThrow(UserError);
    const [ai, finance] = await categories.list();
    await expect(categories.update(finance!.id, 'Ai', '')).rejects.toThrow(
      'A category with this name exists',
    );
    await categories.update(ai!.id, 'Ai', 'renamed in place');
    expect((await categories.list()).map((c) => c.name)).toEqual(['Ai', 'Finance']);
    for (const name of [' Padded', 'Padded ', '', 'A,B'])
      await expect(categories.create(name, '')).rejects.toMatchObject({ code: '23514' });
  });
});

const dated = (day: number) =>
  post(String(day), { publishedAt: new Date(Date.UTC(2026, 0, 1 + day)) });

describe('history of a source with pinned posts', () => {
  it('shows every post once, in order, though an old pinned one came first', async () => {
    // Days 100 to 40, 20 posts a page, with the pinned post of day 50 on top.
    const timeline = Array.from({ length: 61 }, (_, i) => 100 - i).filter((day) => day !== 50);
    const source = {
      id: 'instagram',
      resolve: async () => ({ externalId: '178', handle: '@c', title: 'C', url: 'u' }),
      fetchPage: async (_channel: unknown, cursor: string | null) => {
        const from = Number(cursor ?? 0);
        // The pinned post takes one of the newest page's 20 places.
        const size = cursor ? 20 : 19;
        const days = timeline.slice(from, from + size);
        return {
          posts: [...(cursor ? [] : [dated(50)]), ...days.map(dated)],
          boundary: days.map(String),
          nextCursor: from + size < timeline.length ? String(from + size) : null,
        };
      },
    } as unknown as SourceProvider;
    const avatars = { refresh: async () => {} } as unknown as AvatarService;
    const service = new ChannelService(new SourceRegistry([source]), channels, posts, avatars);
    const feed = new PostFeed(posts, channels, service);
    const { id } = await service.add('instagram', '@c');

    const shown: string[] = [];
    let cursor: string | null = null;
    do {
      const page = await feed.page((await channels.get(id))!, cursor);
      shown.push(...page.posts.map(({ externalId }) => externalId));
      cursor = page.next;
    } while (cursor !== null && shown.length < 200);
    expect(shown).toEqual(Array.from({ length: 61 }, (_, i) => String(100 - i)));
  });
});

describe('media identity', () => {
  it('stores one row per media item within a post and across syncs, by kind and link', async () => {
    const ch = await channel();
    const [p] = (
      await posts.insertMany(ch.id, [
        post('1', {
          media: [
            item('https://cdn.test/a.png?sig=1'),
            item('https://cdn.test/a.png?sig=2'),
            item('https://cdn.test/a.png', 'youtube'),
          ],
        }),
      ])
    ).inserted;
    expect(p!.media.map((m) => [m.position, m.source.kind])).toEqual([
      [0, 'http'],
      [1, 'youtube'],
    ]);
    const again = await posts.insertMany(ch.id, [
      post('1', {
        media: [item('https://cdn.test/a.png?sig=3'), item('https://cdn.test/b.png')],
      }),
      post('1', { media: [item('https://cdn.test/b.png?sig=4')] }),
    ]);
    expect(again.changed).toEqual([p!.id]);
    expect((await media(p!.id)).map((m) => m.position)).toEqual([0, 1, 2]);
  });

  it('keeps every item of an Instagram carousel apart and unchanged across syncs', async () => {
    const ch = await channels.create({
      provider: 'instagram',
      externalId: '178',
      handle: '@c',
      title: 'C',
      url: 'https://www.instagram.com/c/',
      sectionId: null,
    });
    const [first, second] = [1, 2].map((index) =>
      item(`https://www.instagram.com/p/C9/?img_index=${index}`, 'instagram'),
    );
    const carousel = post('9', { media: [first!, second!] });
    const [p] = (await posts.insertMany(ch.id, [carousel])).inserted;
    expect(p!.media.map((m) => m.source)).toEqual([first!.source, second!.source]);
    expect(await posts.insertMany(ch.id, [carousel])).toEqual({ inserted: [], changed: [] });
  });

  it('appends media of concurrent syncs one at a time and locks posts in one order', async () => {
    const ch = await channel();
    const older = post('old', { publishedAt: minutesAgo(10) });
    const newer = post('new', { publishedAt: minutesAgo(5) });
    await posts.insertMany(ch.id, [newer, older]);
    for (let round = 0; round < 8; round++) {
      const add = (base: FetchedPost, tag: string) => ({
        ...base,
        media: [item(`https://cdn.test/${base.externalId}-${round}-${tag}`)],
      });
      // The same posts listed in opposite orders, each with new media.
      await Promise.all([
        posts.insertMany(ch.id, [add(older, 'a'), add(newer, 'a')]),
        posts.insertMany(ch.id, [add(newer, 'b'), add(older, 'b')]),
      ]);
    }
    const rows = await sql<{ externalId: string; positions: number[] }[]>`
      select p.external_id, array_agg(m.position order by m.position) as positions
      from posts p join post_media m on m.post_id = p.id group by p.external_id order by 1`;
    const sequence = Array.from({ length: 16 }, (_, i) => i);
    expect(rows).toEqual([
      { externalId: 'new', positions: sequence },
      { externalId: 'old', positions: sequence },
    ]);
  });
});

describe('sections', () => {
  it('keeps one distinct position per section under concurrent moves and creates', async () => {
    const sections = new SectionsRepo(sql);
    for (const name of ['A', 'B', 'C', 'D', 'E']) await sections.create(name);
    const ids = (await sections.list()).map((s) => s.id);
    const work: Promise<unknown>[] = [];
    for (let i = 0; i < 24; i++) {
      const id = ids[i % ids.length]!;
      const before = i % 3 === 0 ? null : ids[(i * 7 + 2) % ids.length]!;
      work.push(sections.move(id, before));
      if (i % 8 === 0) work.push(sections.create(`New ${i}`));
    }
    await Promise.all(work);
    const rows = await sql<{ id: number; position: number }[]>`select id, position from sections`;
    expect(rows).toHaveLength(8);
    expect(new Set(rows.map((row) => row.position)).size).toBe(8);
    await sections.move(ids[0]!, ids[0]!);
    await sections.move(999, ids[0]!);
    expect(await sql`select id, position from sections order by id`).toEqual(
      rows.toSorted((a, b) => a.id - b.id),
    );
  });
});

const webCollection = (externalId: string) =>
  channels.create({
    provider: 'web',
    externalId,
    handle: '',
    title: externalId,
    url: '',
    sectionId: null,
    historyExhausted: true,
  });
const linkPage = (link: string) =>
  post(link, { text: '', url: link, links: [link], media: [item(link)] });

describe('collections', () => {
  it('stores a saved link once per collection and never follows or pages a collection', async () => {
    const collection = await channels.create({
      provider: 'web',
      externalId: 'unsorted',
      handle: '',
      title: 'Unsorted',
      url: '',
      sectionId: null,
      historyExhausted: true,
    });
    const link = 'https://pages.test/talk';
    const page = post(link, { text: '', url: link, links: [link], media: [item(link)] });
    const { inserted } = await posts.insertMany(collection.id, [page]);
    expect(await posts.idOf(collection.id, link)).toBe(inserted[0]!.id);
    expect(await posts.insertMany(collection.id, [page])).toEqual({ inserted: [], changed: [] });
    expect(await posts.idOf(collection.id, 'https://pages.test/other')).toBeNull();

    await expect(channels.setFollowMode(collection.id, 'update')).rejects.toThrow(
      /channels_web_collection/,
    );
    await expect(channels.setHistoryCursor(collection.id, 'older')).rejects.toThrow(
      /channels_web_collection|channels_history/,
    );
    await expect(
      channels.create({
        provider: 'web',
        externalId: 'paged',
        handle: '',
        title: 'Paged',
        url: '',
        sectionId: null,
      }),
    ).rejects.toThrow(/channels_web_collection/);
  });

  it('names, groups by site, finds by name and moves saved links', async () => {
    const [unsorted, course] = await Promise.all([
      webCollection('unsorted'),
      webCollection('course'),
    ]);
    const links = [
      'https://www.school.test/day-1',
      'https://school.test/day-2',
      'http://blog.test:8080/talk?x=1',
    ];
    const { inserted } = await posts.insertMany(unsorted.id, links.map(linkPage));
    const [day1, , talk] = links.map(
      (link) => inserted.find((row) => row.externalId === link)!.id,
    ) as [number, number, number];

    expect(await posts.sites(unsorted.id)).toEqual([
      { site: 'school.test', posts: 2 },
      { site: 'blog.test', posts: 1 },
    ]);
    const bySite = await posts.page(unsorted.id, 10, null, { site: 'school.test' });
    expect(bySite.map((row) => row.url).toSorted()).toEqual(links.slice(0, 2).toSorted());
    expect(bySite[0]).toMatchObject({ channelProvider: 'web', title: null });

    await posts.setTitle(day1, 'Intensive day one');
    expect(await posts.preview(day1)).toMatchObject({ title: 'Intensive day one' });
    const found = await posts.page(unsorted.id, 10, null, { query: 'intensive' });
    expect(found.map((row) => row.id)).toEqual([day1]);
    await expect(posts.setTitle(day1, '')).rejects.toThrow(/posts_title/);

    expect(await posts.moveTo(talk, course.id)).toBe(true);
    expect(await posts.sites(course.id)).toEqual([{ site: 'blog.test', posts: 1 }]);
    await posts.insertMany(unsorted.id, [linkPage(links[2]!)]);
    // The copy left in Unsorted cannot join the one in the course.
    const copy = (await posts.idOf(unsorted.id, links[2]!))!;
    expect(await posts.moveTo(copy, course.id)).toBe(false);
  });
});

describe('channel options', () => {
  it('keeps inheritance, explicit off and named fallbacks distinct', async () => {
    const created = await channel();
    expect(created).toMatchObject({ writerFallback: null, transcriptionFallback: null });
    const { id } = created;
    for (const target of ['off', 'codex', 'claude-code', null] as const) {
      await channels.setWriterFallback(id, target);
      expect((await channels.get(id))?.writerFallback).toBe(target);
    }
    for (const target of ['off', 'auto', null] as const) {
      await channels.setTranscriptionFallback(id, target);
      expect((await channels.get(id))?.transcriptionFallback).toBe(target);
    }
    await expect(
      sql`update channels set writer_fallback = 'auto' where id = ${id}`,
    ).rejects.toThrow(/channel_writer_fallback/);
    await expect(
      sql`update channels set transcription_fallback = 'codex' where id = ${id}`,
    ).rejects.toThrow(/channel_transcription_fallback/);
  });

  it('defaults transcription to the global setting, stores an override and refuses anything else', async () => {
    const created = await channel();
    expect(created.transcription).toBeNull();
    expect((await channels.setTranscription(created.id, 'codex'))?.transcription).toBe('codex');
    expect((await channels.get(created.id))?.transcription).toBe('codex');
    expect((await channels.setTranscription(created.id, null))?.transcription).toBeNull();
    await expect(
      sql`update channels set transcription = 'local' where id = ${created.id}`,
    ).rejects.toThrow(/channel_transcription/);
  });
});
