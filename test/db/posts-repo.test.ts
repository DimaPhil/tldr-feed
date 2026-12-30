import { readFile } from 'node:fs/promises';
import path from 'node:path';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import { parseFrameId, storedArticle, storedSegments } from '../../src/article/article.js';
import { type Sql, createSql } from '../../src/db/client.js';
import { ChannelsRepo } from '../../src/db/channels-repo.js';
import { MIGRATIONS_DIR, migrate } from '../../src/db/migrate.js';
import { type PostArticle, PostsRepo } from '../../src/db/posts-repo.js';
import { type FetchedMedia, type FetchedPost, STOPPED_ERROR } from '../../src/domain/models.js';

const url =
  process.env.TEST_DATABASE_URL ?? 'postgres://postgres:test-only@127.0.0.1:54331/tldr_test';
// Never print the URL: it may carry credentials.
if (!/^\/\w*_test$/.test(new URL(url).pathname))
  throw new Error('TEST_DATABASE_URL must name a database ending in "_test"');

let sql: Sql;
let posts: PostsRepo;
let channels: ChannelsRepo;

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
  await sql`truncate categories, channels, posts, post_media restart identity cascade`;
  posts = new PostsRepo(sql);
  channels = new ChannelsRepo(sql);
});

it('reconnects after the server closed an idle connection', async () => {
  const client = createSql(url, { max: 1 });
  onTestFinished(() => client.end());
  const repo = new ChannelsRepo(client);
  await repo.list();
  const [backend] = await client<{ pid: number }[]>`select pg_backend_pid() as pid`;
  await sql`select pg_terminate_backend(${backend!.pid})`;
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(await repo.list()).toEqual([]);
});

const LEASE = 60_000;
const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000);
const published = (m: number) => ({ publishedAt: minutesAgo(m) });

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

const image = (uri: string): FetchedMedia => ({
  contentType: 'image',
  url: uri,
  source: { kind: 'http', uri },
});

/** A post linking a signed CDN URL under another signature. */
const withLink = (sig: string) => post('1', { links: [`https://cdn.test/f.png?ex=${sig}`] });

/** The same Discord attachment under another CDN signature. */
const signed = (sig: string) => post('1', { media: [image(`https://cdn.test/f.png?ex=${sig}`)] });

async function channel(follow = false) {
  const created = await channels.create({
    provider: 'x',
    externalId: `ext${Math.random()}`,
    handle: '@c',
    title: 'C',
    url: 'https://src.test',
    sectionId: null,
  });
  if (follow)
    await sql`update channels set auto_follow = true, auto_follow_since = now() - interval '1 hour' where id = ${created.id}`;
  return created.id;
}

const status = async (id: number) =>
  (
    await sql<{ status: string; attempts: number; error: string | null }[]>`
    select status, attempts, error from posts where id = ${id}`
  )[0]!;

describe('PostsRepo.insertMany', () => {
  it('converts stored posts without invalidating analysis and scopes topic names to the chat', async () => {
    const a = await channel(),
      b = await channel();
    const { inserted } = await posts.insertMany(a, [post('1')]);
    const id = inserted[0]!.id;
    const topic = { id: 7, title: 'Seven' };
    await posts.insertMany(b, [post('1', { topicId: 7 })], [{ id: 7, title: 'Other' }]);
    const result = await posts.insertMany(
      a,
      [post('1', { topicId: 7 }), post('2', { topicId: 1 })],
      [topic, { id: 1, title: 'General' }, { id: 8, title: 'Empty' }],
    );
    expect(result.changed).toEqual([]);
    expect(await posts.get(id)).toMatchObject({ topic });
    expect(await posts.page(a, 20, null, { topicId: 7 })).toMatchObject([{ id, topic }]);
    expect(await posts.topics(a)).toEqual(
      expect.arrayContaining([
        { ...topic, count: 1 },
        { id: 8, title: 'Empty', count: 0 },
        { id: 1, title: 'General', count: 1 },
      ]),
    );
    await posts.insertMany(a, [], [{ id: 7, title: 'Renamed' }]);
    await posts.insertMany(a, [post('1', { topicId: 7 })]);
    expect((await posts.get(id))?.topic?.title).toBe('Renamed');
    expect(await posts.topics(a)).toEqual([{ id: 7, title: 'Renamed', count: 1 }]);
    await posts.insertMany(a, [post('2', { topicId: 1 })], []);
    expect(await posts.topics(a)).toEqual([]);
    expect((await posts.get(id))?.topic?.title).toBe('Renamed');
    expect(await posts.topics(b)).toEqual([{ id: 7, title: 'Other', count: 1 }]);
    await sql`delete from channels where id=${a}`;
    expect(await posts.topics(a)).toEqual([]);
  });

  it('lists posts with ordered media in one query and retains an existing job id', async () => {
    const media = [image('https://cdn.test/b'), image('https://cdn.test/a')];
    const { inserted } = await posts.insertMany(await channel(), [
      post('2', { media }),
      post('1', { publishedAt: minutesAgo(2) }),
    ]);
    const mediaId = inserted[0]!.media[0]!.id;
    await posts.enqueue(inserted[0]!.id);
    const claim = (await posts.claimNext())!;
    await posts.saveMediaResult(claim, mediaId, { jobId: 'job' });
    await posts.saveMediaResult(claim, mediaId, { error: 'retry' });
    await posts.saveMediaResult(claim, mediaId, { analysis: 'done' });
    let calls = 0;
    const counted = postgres(url, { max: 1, prepare: false, debug: () => calls++ });
    onTestFinished(() => counted.end());
    await counted`select 1`;
    calls = 0;
    const page = await new PostsRepo(counted).list(10, null);
    expect(calls).toBe(1);
    expect(page[0]?.media).toMatchObject([
      { ...media[0], jobId: 'job', analysis: 'done', error: null, position: 0 },
      { ...media[1], position: 1 },
    ]);
    expect(page[1]?.media).toEqual([]);
  });

  it('reports new posts once, then only real changes', async () => {
    const id = await channel();
    const first = await posts.insertMany(id, [post('2'), post('1')]);
    expect(first.inserted.map((p) => p.externalId)).toEqual(['2', '1']);
    expect(await posts.insertMany(id, [post('2'), post('1')])).toEqual({
      inserted: [],
      changed: [],
    });

    const [two] = first.inserted;
    const grown = await posts.insertMany(id, [
      post('2', { text: 'post 2\n\nand the thread grew', links: ['https://l.test'] }),
      post('1', { media: [image('https://cdn.test/a.png')] }),
    ]);
    expect(grown.inserted).toEqual([]);
    expect(grown.changed.toSorted()).toEqual([two!.id, first.inserted[1]!.id].toSorted());
    expect((await posts.get(two!.id))?.text).toContain('thread grew');
    expect((await posts.get(two!.id))?.links).toEqual(['https://l.test']);
  });

  it('does not count a re-signed link alone as a change', async () => {
    const id = await channel();
    await posts.insertMany(id, [withLink('a')]);
    expect(await posts.insertMany(id, [withLink('b')])).toEqual({ inserted: [], changed: [] });
  });

  it('does not store a re-signed media link as another item', async () => {
    const id = await channel();
    const [stored] = (await posts.insertMany(id, [signed('a')])).inserted;
    expect(await posts.insertMany(id, [signed('b')])).toEqual({ inserted: [], changed: [] });
    expect((await posts.get(stored!.id))?.media).toHaveLength(1);
  });

  it('skips a post with an invalid date instead of failing the batch', async () => {
    const id = await channel();
    const result = await posts.insertMany(id, [
      post('1', { publishedAt: new Date('nope') }),
      post('2'),
    ]);
    expect(result.inserted.map((p) => p.externalId)).toEqual(['2']);
  });
});

describe('PostsRepo queue', () => {
  it('queues waiting posts of followed channels since following, and changed ones', async () => {
    const followed = await channel(true);
    const other = await channel(false);
    const { inserted } = await posts.insertMany(followed, [
      post('new'),
      post('old', { publishedAt: minutesAgo(120) }),
    ]);
    await posts.insertMany(other, [post('x')]);
    expect(await posts.queueFollowed()).toBe(1);
    const [fresh, old] = inserted;
    expect((await status(fresh!.id)).status).toBe('queued');
    expect((await status(old!.id)).status).toBe('new');

    await sql`update posts set status = 'done' where id = ${fresh!.id}`;
    expect(await posts.queueFollowed(followed)).toBe(0);
    // Its content grows: flagged with the change, so even a later sweep (after a crash) queues it.
    await posts.insertMany(followed, [post('new', { text: 'post new, and more' })]);
    expect(await posts.queueFollowed()).toBe(1);
  });

  it('never queues what a channel published while it was only kept up to date', async () => {
    const id = await channel();
    expect(await channels.setFollowMode(id, 'update')).toMatchObject({
      autoFollow: true,
      autoFollowSince: null,
    });
    const { inserted } = await posts.insertMany(id, [post('earlier')]);
    expect(await posts.queueFollowed()).toBe(0);

    const analyzing = await channels.setFollowMode(id, 'analyze');
    expect(analyzing?.autoFollowSince).toBeInstanceOf(Date);
    // An edit of an earlier post does not queue it either.
    await posts.insertMany(id, [post('earlier', { text: 'post earlier, and more' })]);
    expect(await posts.queueFollowed()).toBe(0);
    await posts.insertMany(id, [post('later', { publishedAt: new Date(Date.now() + 1000) })]);
    expect(await posts.queueFollowed()).toBe(1);
    expect((await status(inserted[0]!.id)).status).toBe('new');

    // Choosing it again keeps the start; going back to updates only clears it.
    expect((await channels.setFollowMode(id, 'analyze'))?.autoFollowSince).toEqual(
      analyzing?.autoFollowSince,
    );
    expect((await channels.setFollowMode(id, 'update'))?.autoFollowSince).toBeNull();
    expect(await channels.setFollowMode(id, 'off')).toMatchObject({ autoFollow: false });
  });

  it('joins the captions of album parts fetched separately', async () => {
    const id = await channel();
    await posts.insertMany(id, [post('album:9', { text: 'After' })]);
    await posts.insertMany(id, [post('album:9', { text: 'Before' })]);
    const [stored] = await posts.page(id, 1, null);
    expect(stored?.text).toBe('After\n\nBefore');
    // Fetched again whole, nothing changes.
    expect((await posts.insertMany(id, [post('album:9', { text: 'Before' })])).changed).toEqual([]);
  });

  it('starts a new run when analyzing again by hand, forcing it only for a finished one', async () => {
    const id = await channel();
    const [p] = (await posts.insertMany(id, [post('1')])).inserted;
    const run = async () => {
      const { analysisRun, forceFresh } = (await posts.get(p!.id))!;
      return { analysisRun, forceFresh };
    };
    await posts.enqueue(p!.id);
    expect(await run()).toEqual({ analysisRun: 0, forceFresh: false });
    await sql`update posts set status = 'failed' where id = ${p!.id}`;
    await posts.enqueue(p!.id);
    expect(await run()).toEqual({ analysisRun: 1, forceFresh: false });
    await sql`update posts set status = 'done' where id = ${p!.id}`;
    await posts.enqueue(p!.id);
    expect(await run()).toEqual({ analysisRun: 2, forceFresh: true });
  });

  it('keeps typed prompts through retries, and drops them for the next analysis by hand', async () => {
    const id = await channel();
    const [p] = (await posts.insertMany(id, [post('1')])).inserted;
    const custom = async () => (await posts.get(p!.id))!.customPrompts;
    const prompts = { video: 'Quotes "and"\nlines' };
    expect(await posts.enqueue(p!.id, prompts)).toBe(true);
    expect(await custom()).toEqual(prompts);
    // Already queued: nothing changes, and the caller is told.
    expect(await posts.enqueue(p!.id, { video: 'late' })).toBe(false);
    const claim = (await posts.claimNext())!;
    expect(await posts.enqueue(p!.id, { video: 'late' })).toBe(false);
    await posts.retryLater(p!.id, '503', 60_000, claim.claimToken);
    expect(await posts.enqueue(p!.id)).toBe(true);
    expect(await custom()).toEqual(prompts);
    await sql`update posts set status = 'failed', finished_at = now() where id = ${p!.id}`;
    expect(await posts.retryFailed({ postId: p!.id }, minutesAgo(5))).toBe(1);
    expect(await custom()).toEqual(prompts);
    await sql`update posts set status = 'done' where id = ${p!.id}`;
    expect(await posts.enqueue(p!.id)).toBe(true);
    expect(await custom()).toBeNull();
  });

  it('holds a retry back until it is due', async () => {
    const id = await channel();
    const [p] = (await posts.insertMany(id, [post('1')])).inserted;
    await posts.enqueue(p!.id);
    const firstClaim = await posts.claimNext();
    expect(firstClaim).toEqual({ id: p!.id, claimToken: 1, waitMs: expect.any(Number) });
    expect(firstClaim!.waitMs).toBeGreaterThanOrEqual(0);
    await posts.retryLater(p!.id, '503', 60_000, firstClaim!.claimToken);
    expect(await status(p!.id)).toMatchObject({ status: 'queued', attempts: 1, error: '503' });
    expect(await posts.claimNext()).toBeNull();
    const ms = await posts.msUntilNextWork(LEASE, []);
    expect(ms).toBeGreaterThan(50_000);
    expect(ms).toBeLessThanOrEqual(60_000);
    // Analyzing by hand skips the wait and starts a fresh retry budget.
    await posts.enqueue(p!.id);
    expect(await posts.claimNext()).toEqual({
      id: p!.id,
      claimToken: 2,
      waitMs: expect.any(Number),
    });
    expect((await status(p!.id)).attempts).toBe(1);
  });

  it('holds a post that is not ready with a fresh retry budget, fenced on its claim', async () => {
    const id = await channel();
    const [p] = (await posts.insertMany(id, [post('1')])).inserted;
    await posts.enqueue(p!.id);
    const first = (await posts.claimNext())!;
    await posts.retryLater(p!.id, '503', 0, first.claimToken);
    const second = (await posts.claimNext())!;
    await posts.hold(p!.id, 'Late', 60_000, first.claimToken);
    expect(await status(p!.id)).toMatchObject({ status: 'running', attempts: 2 });
    await posts.hold(p!.id, 'The stream is live.', 60_000, second.claimToken);
    expect(await status(p!.id)).toEqual({
      status: 'queued',
      attempts: 0,
      error: 'The stream is live.',
    });
    expect(await posts.claimNext()).toBeNull();
    expect(await posts.msUntilNextWork(LEASE, [])).toBeGreaterThan(50_000);
    // A channel sync leaves it waiting.
    expect(await posts.queueFollowed(id)).toBe(0);
    await posts.enqueue(p!.id);
    expect(await posts.claimNext()).toMatchObject({ id: p!.id });
  });

  it('recovers stale runs except its own, and fails one that keeps dying', async () => {
    const id = await channel();
    const [a, b] = (await posts.insertMany(id, [post('a'), post('b')])).inserted;
    for (const p of [a!, b!]) {
      await posts.enqueue(p.id);
      await posts.claimNext();
    }
    await sql`update posts set claimed_at = now() - interval '1 hour'`;
    expect(await posts.requeueStale(LEASE, [a!.id], 4)).toBe(1);
    expect((await status(a!.id)).status).toBe('running');
    expect((await status(b!.id)).status).toBe('queued');

    await sql`update posts set attempts = 4, status = 'running', claimed_at = now() where id = ${b!.id}`;
    await sql`update posts set claimed_at = now() - interval '1 hour'`;
    await posts.requeueStale(LEASE, [a!.id], 4);
    expect(await status(b!.id)).toMatchObject({
      status: 'failed',
      error: 'Analysis did not finish after 4 runs (last one interrupted)',
    });
  });

  it('ignores results of a run that no longer owns the post (including a zombie worker)', async () => {
    const id = await channel();
    const [p] = (await posts.insertMany(id, [post('1')])).inserted;
    await posts.enqueue(p!.id);
    const claim1 = (await posts.claimNext())!;
    await posts.complete(p!.id, 'Summary', [], null, claim1.claimToken);
    await posts.fail(p!.id, 'late failure of a stale run', claim1.claimToken);
    expect(await status(p!.id)).toMatchObject({ status: 'done', error: null });

    // Zombie worker: claim2 stalls past its lease, claim3 takes over; claim2's late writes cannot
    // overwrite, fail, retry or extend the lease of claim3.
    await posts.enqueue(p!.id);
    const claim2 = (await posts.claimNext())!;
    await sql`update posts set claimed_at = now() - interval '1 hour' where id = ${p!.id}`;
    await posts.requeueStale(LEASE, [], 4);
    const claim3 = (await posts.claimNext())!;
    expect(claim3.claimToken).toBeGreaterThan(claim2.claimToken);
    await posts.complete(p!.id, 'Zombie summary', [], null, claim2.claimToken);
    await posts.fail(p!.id, 'Zombie error', claim2.claimToken);
    await posts.retryLater(p!.id, 'Zombie retry', 60_000, claim2.claimToken);
    expect(await status(p!.id)).toMatchObject({ status: 'running', error: null });
    await posts.complete(p!.id, 'Fresh summary', [], null, claim3.claimToken);
    expect(await posts.get(p!.id)).toMatchObject({ status: 'done', summary: 'Fresh summary' });
  });

  it('queues a post again with a fresh retry budget when its content grew while it was analyzed', async () => {
    const id = await channel();
    const [p] = (await posts.insertMany(id, [post('1')])).inserted;
    await posts.enqueue(p!.id);
    const claim = (await posts.claimNext())!;
    await sql`update posts set attempts = 4, force_fresh = true where id = ${p!.id}`;
    const analyzed = (await posts.get(p!.id))!;
    await posts.insertMany(id, [post('1', { text: 'post 1, and the thread grew' })]);
    await posts.complete(analyzed.id, 'Summary of the first part', [], null, claim.claimToken);
    expect(await posts.get(p!.id)).toMatchObject({
      status: 'queued',
      summary: 'Summary of the first part',
      attempts: 0,
      forceFresh: false,
    });
  });
});

describe('PostsRepo stop and jobs dashboard', () => {
  it('stops queued, held-back and running posts, fencing the running one, and keeps others', async () => {
    const id = await channel();
    const other = await channel();
    const { inserted } = await posts.insertMany(id, [
      post('q'),
      post('h'),
      post('r', { media: [image('https://m.test/1'), image('https://m.test/2')] }),
      post('d'),
    ]);
    const [queued, held, active, done] = ['q', 'h', 'r', 'd'].map((key) =>
      inserted.find((p) => p.externalId === key),
    );
    const [elsewhere] = (await posts.insertMany(other, [post('e')])).inserted;
    for (const p of [active!, held!, done!, queued!, elsewhere!]) await posts.enqueue(p.id);
    const run = (await posts.claimNext())!;
    expect(run.id).toBe(active!.id);
    const [first, second] = (await posts.get(active!.id))!.media;
    await posts.saveMediaResult(run, first!.id, { jobId: 'job-done' });
    await posts.saveMediaResult(run, first!.id, { analysis: 'ok' });
    // The previous run's error stays until a new job starts for the item, which clears it.
    await sql`update post_media set error = 'previous run failed' where id = ${second!.id}`;
    await posts.saveMediaResult(run, second!.id, { jobId: 'job-open' });
    expect((await posts.get(active!.id))!.media[1]).toMatchObject({
      jobId: 'job-open',
      error: null,
    });
    const heldRun = (await posts.claimNext())!;
    await posts.retryLater(held!.id, '503', 60_000, heldRun.claimToken);
    const doneRun = (await posts.claimNext())!;
    expect(doneRun.id).toBe(done!.id);
    await posts.complete(done!.id, 'Summary', [], null, doneRun.claimToken);

    const stopped = await posts.stop({ channelId: id });
    expect(stopped.ids.toSorted()).toEqual([queued!.id, held!.id, active!.id].toSorted());
    expect(stopped.jobIds).toEqual(['job-open']);
    for (const p of [queued!, held!, active!])
      expect(await status(p.id)).toMatchObject({ status: 'failed', error: STOPPED_ERROR });
    expect((await status(done!.id)).status).toBe('done');
    expect((await status(elsewhere!.id)).status).toBe('queued');
    // The stopped run's late writes change nothing, and its heartbeat reports the lost claim.
    expect(await posts.heartbeat(active!.id, run.claimToken)).toBe(false);
    await posts.complete(active!.id, 'Late summary', [], null, run.claimToken);
    expect(await posts.get(active!.id)).toMatchObject({ status: 'failed', summary: null });
    expect(await posts.stop({ postId: active!.id })).toEqual({ ids: [], jobIds: [] });
  });

  it('stops a re-analysis: cancels its new job although the earlier analysis is kept', async () => {
    const id = await channel();
    const [p] = (await posts.insertMany(id, [post('1', { media: [image('https://m.test/v')] })]))
      .inserted;
    await posts.enqueue(p!.id);
    const first = (await posts.claimNext())!;
    const [item] = (await posts.get(p!.id))!.media;
    await posts.saveMediaResult(first, item!.id, { jobId: 'job-1' });
    await posts.saveMediaResult(first, item!.id, { analysis: 'Findings' });
    await posts.complete(p!.id, 'Summary', [], null, first.claimToken);
    await posts.enqueue(p!.id);
    const redo = (await posts.claimNext())!;
    await sql`update posts set claimed_at = now() - interval '1 minute' where id = ${p!.id}`;
    const { startedAt } = (await posts.activity(minutesAgo(60)))[0]!;
    await posts.saveMediaResult(redo, item!.id, { jobId: 'job-2' });
    expect((await posts.get(p!.id))!.media[0]).toMatchObject({
      jobId: 'job-2',
      jobPending: true,
      analysis: 'Findings',
    });
    // The lease renewal moves claimed_at, not when the run started.
    await posts.heartbeat(p!.id, redo.claimToken);
    expect((await posts.activity(minutesAgo(60)))[0]!.startedAt).toEqual(startedAt);
    expect(await posts.stop({ postId: p!.id })).toEqual({ ids: [p!.id], jobIds: ['job-2'] });
  });

  it('clears pending-job flags of earlier runs when a run is claimed', async () => {
    const id = await channel();
    const [p] = (await posts.insertMany(id, [post('1', { media: [image('https://m.test/v')] })]))
      .inserted;
    await posts.enqueue(p!.id);
    const run = (await posts.claimNext())!;
    const [item] = (await posts.get(p!.id))!.media;
    await posts.saveMediaResult(run, item!.id, { jobId: 'job-1' });
    await posts.stop({ postId: p!.id });
    expect((await posts.get(p!.id))!.media[0]!.jobPending).toBe(true);
    await posts.enqueue(p!.id);
    await posts.claimNext();
    expect((await posts.get(p!.id))!.media[0]).toMatchObject({ jobId: 'job-1', jobPending: false });
    expect(await posts.stop({ postId: p!.id })).toEqual({ ids: [p!.id], jobIds: [] });
  });

  it('lists running, queued and recently failed posts, and retries failed ones by scope', async () => {
    const id = await channel();
    const { inserted } = await posts.insertMany(
      id,
      ['a', 'b', 'c', 'd'].map((key) => post(key)),
    );
    const [a, b, c, d] = ['a', 'b', 'c', 'd'].map((key) =>
      inserted.find((p) => p.externalId === key),
    );
    for (const p of [a!, b!, c!, d!]) await posts.enqueue(p.id);
    const claim = (await posts.claimNext())!;
    expect(claim.id).toBe(a!.id);
    await posts.stop({ postId: c!.id });
    await posts.stop({ postId: d!.id });
    await sql`update posts set finished_at = now() - interval '2 days' where id = ${d!.id}`;
    const since = minutesAgo(60);
    const board = await posts.activity(since);
    expect(board.map((p) => [p.id, p.status])).toEqual([
      [a!.id, 'running'],
      [b!.id, 'queued'],
      [c!.id, 'failed'],
    ]);
    expect(board[0]!.startedAt).toBeInstanceOf(Date);
    expect(board[2]!.finishedAt).toBeInstanceOf(Date);
    // Complete counts, also beyond what a limited listing shows.
    expect(await posts.activity(since, 1)).toHaveLength(1);
    expect(await posts.activityCounts(since)).toEqual([
      { channelId: id, running: 1, queued: 1, failed: 1 },
    ]);

    expect(await posts.retryFailed({ channelId: id }, since)).toBe(1);
    expect(await posts.get(c!.id)).toMatchObject({ status: 'queued', error: null, analysisRun: 1 });
    expect((await status(d!.id)).status).toBe('failed');
    expect(await posts.retryFailed({}, minutesAgo(60 * 24 * 3))).toBe(1);
    expect((await status(d!.id)).status).toBe('queued');
  });

  it('records when a run finished, and clears it when the post is queued again', async () => {
    const id = await channel();
    const [p] = (await posts.insertMany(id, [post('1')])).inserted;
    const finishedAt = async () =>
      (await sql<{ f: Date | null }[]>`select finished_at f from posts where id = ${p!.id}`)[0]!.f;
    await posts.enqueue(p!.id);
    const claim = (await posts.claimNext())!;
    await posts.fail(p!.id, 'boom', claim.claimToken);
    expect(await finishedAt()).toBeInstanceOf(Date);
    await posts.enqueue(p!.id);
    expect(await finishedAt()).toBeNull();
    const again = (await posts.claimNext())!;
    await posts.complete(p!.id, 'Summary', [], null, again.claimToken);
    expect(await finishedAt()).toBeInstanceOf(Date);
  });
});

describe('migrations', () => {
  it('readdresses Telegram media stored under bare chat ids (009)', async () => {
    // Replays 009 against the schema it ran on: before media identity was unique (019).
    await sql`drop index post_media_identity_key`;
    onTestFinished(async () => {
      await sql`create unique index post_media_identity_key on post_media (post_id, source_kind,
          md5(case when source_kind = 'http' then split_part(source_uri, '?', 1) else source_uri end))`;
    });
    const [created] = await sql<{ id: number }[]>`
      insert into channels (provider, external_id, handle, title, url)
      values ('telegram', '-1001234', '@t', 'T', 'https://t.me/t') returning id`;
    const id = created!.id;
    const { inserted } = await posts.insertMany(id, [
      post('7', {
        media: [
          { contentType: 'image', url: 'u', source: { kind: 'telegram', uri: 'tg://chat/1234/7' } },
        ],
      }),
      post('8', {
        media: [
          {
            contentType: 'image',
            url: 'u',
            source: { kind: 'telegram', uri: 'tg://chat/-1001234/8' },
          },
        ],
      }),
    ]);
    // Synced against the new proxy before the migration: one item under both ids.
    await posts.insertMany(id, [
      post('7', {
        media: [
          {
            contentType: 'image',
            url: 'u',
            source: { kind: 'telegram', uri: 'tg://chat/-1001234/7' },
          },
        ],
      }),
    ]);
    await sql`update post_media set analysis = 'kept' where source_uri = 'tg://chat/1234/7'`;
    await sql.unsafe(
      await readFile(path.join(MIGRATIONS_DIR, '009_telegram_marked_chat_ids.sql'), 'utf8'),
    );
    const rows = await sql<{ sourceUri: string; analysis: string | null }[]>`
      select source_uri, analysis from post_media order by source_uri`;
    expect(rows).toEqual([
      { sourceUri: 'tg://chat/-1001234/7', analysis: 'kept' },
      { sourceUri: 'tg://chat/-1001234/8', analysis: null },
    ]); // Re-synced with the marked id, the post gains no duplicate.
    const resync = await posts.insertMany(id, [
      post('7', {
        media: [
          {
            contentType: 'image',
            url: 'u',
            source: { kind: 'telegram', uri: 'tg://chat/-1001234/7' },
          },
        ],
      }),
    ]);
    expect(resync.changed).toEqual([]);
    expect(inserted).toHaveLength(2);
  });
});

describe('repos: reads', () => {
  it('filters by category and counts failures per channel', async () => {
    const id = await channel();
    const { inserted } = await posts.insertMany(id, [post('1'), post('2')]);
    await sql`update posts set status = 'done', categories = '{Node.js}' where id = ${inserted[0]!.id}`;
    await sql`update posts set status = 'failed' where id = ${inserted[1]!.id}`;
    const page = await posts.page(id, 10, null, { category: 'Node.js' });
    expect(page.map((p) => p.id)).toEqual([inserted[0]!.id]);
    const [stats] = await channels.listWithStats();
    expect(stats).toMatchObject({ posts: 2, analyzed: 1, failed: 1 });
  });
});

describe('PostsRepo.list', () => {
  it('pages newest first across channels and filters by channel, status, time and text', async () => {
    const [a, b] = [await channel(), await channel()];
    const at = (m: number) => ({ publishedAt: minutesAgo(m) });
    const first = (await posts.insertMany(a, [post('new', at(1)), post('old', at(30))])).inserted;
    const second = (await posts.insertMany(b, [post('mid widgets', at(10))])).inserted;
    const [fresh, old, mid] = [first[0]!.id, first[1]!.id, second[0]!.id];
    await sql`update posts set status = 'done' where id in ${sql([old, mid])}`;

    const ids = async (...args: Parameters<PostsRepo['list']>) =>
      (await posts.list(...args)).map((p) => p.id);
    expect(await ids(10, null)).toEqual([fresh, mid, old]);
    expect(await ids(10, null, { status: 'done' })).toEqual([mid, old]);
    expect(await ids(10, null, { channelId: a })).toEqual([fresh, old]);
    expect(await ids(10, null, { since: minutesAgo(20) })).toEqual([fresh, mid]);
    expect(await ids(10, null, { query: 'widgets', status: 'done' })).toEqual([mid]);
    const [top] = await posts.list(1, null);
    expect(await ids(1, { publishedAt: top!.publishedAt, id: top!.id })).toEqual([mid]);
    expect((await channels.list()).map((c) => c.id)).toEqual([a, b]);
  });

  it('filters the feed by several statuses, content type and section', async () => {
    const [a, b] = [await channel(), await channel()];
    const [section] = await sql<{ id: number }[]>`
      insert into sections (name, position) values (${`AI ${Math.random()}`}, 0) returning id`;
    await sql`update channels set section_id = ${section!.id} where id = ${b}`;
    const [photo, plain] = (
      await posts.insertMany(a, [
        post('photo', { ...published(1), text: '', media: [image('https://cdn.test/p.png')] }),
        post('plain', published(2)),
      ])
    ).inserted.map((p) => p.id);
    const [sectioned] = (await posts.insertMany(b, [post('b', published(3))])).inserted.map(
      (p) => p.id,
    );
    await posts.enqueue(plain!);
    await sql`update posts set status = 'failed', finished_at = now() where id = ${sectioned!}`;

    const ids = async (filter: Parameters<PostsRepo['list']>[2]) =>
      (await posts.list(10, null, filter)).map((p) => p.id);
    expect(await ids({ statuses: ['queued', 'running'] })).toEqual([plain]);
    expect(await ids({ statuses: ['queued', 'failed'] })).toEqual([plain, sectioned]);
    expect(await ids({ contentType: 'image' })).toEqual([photo]);
    expect(await ids({ contentType: 'video' })).toEqual([]);
    expect(await ids({ contentType: 'text' })).toEqual([plain, sectioned]);
    expect(await ids({ sectionId: section!.id })).toEqual([sectioned]);
  });

  it("finds a post's newer and older neighbours within its channel", async () => {
    const [a, b] = [await channel(), await channel()];
    const [newest, middle, oldest] = (
      await posts.insertMany(a, [
        post('1', published(1)),
        post('2', published(5)),
        post('3', published(9)),
      ])
    ).inserted;
    await posts.insertMany(b, [post('other', published(3))]);
    expect(await posts.neighbors(middle!)).toEqual({ newer: newest!.id, older: oldest!.id });
    expect(await posts.neighbors(newest!)).toEqual({ newer: null, older: middle!.id });
    expect(await posts.neighbors(oldest!)).toEqual({ newer: middle!.id, older: null });
  });

  it('pages finished posts by when their run ended, of all channels or one', async () => {
    const [a, b] = [await channel(), await channel()];
    const inserted = [
      ...(await posts.insertMany(a, [post('1'), post('2'), post('3')])).inserted,
      ...(await posts.insertMany(b, [post('4')])).inserted,
    ].map((p) => p.id);
    const [early, late, waiting, other] = inserted as [number, number, number, number];
    await sql`update posts set status = 'done', finished_at = now() - interval '2 hours'
      where id = ${early}`;
    await sql`update posts set status = 'failed', error = 'x', finished_at = now() - interval '1 hour'
      where id = ${late}`;
    await sql`update posts set status = 'done', finished_at = now() where id = ${other}`;
    await posts.enqueue(waiting);

    const ids = async (...args: Parameters<PostsRepo['finished']>) =>
      (await posts.finished(...args)).map((p) => p.id);
    expect(await ids(10, null)).toEqual([other, late, early]);
    expect(await ids(10, null, a)).toEqual([late, early]);
    const [first] = await posts.finished(1, null);
    expect(first!.finishedAt).toBeInstanceOf(Date);
    expect(await ids(10, { finishedAt: first!.finishedAt!, id: first!.id })).toEqual([late, early]);
  });
});

const frame = (char: string, atMs: number) => ({
  frameId: parseFrameId(char.repeat(64)),
  atMs,
  width: 640,
  height: 360,
});
const article = (title: string, frameId?: string) => ({
  title,
  dek: 'Dek',
  takeaways: [{ label: 'One', text: 'First', atMs: 1000 }],
  sections: [
    {
      heading: 'Intro',
      atMs: 0,
      paragraphs: ['A `snake_case` word.'],
      ...(frameId
        ? { figure: { frameId: parseFrameId(frameId), atMs: 2000, caption: 'Cap', alt: 'Alt' } }
        : {}),
    },
  ],
  audience: 'Everyone',
  categories: [] as string[],
  language: 'en',
});

/** Completes the post's current run. */
async function finish(
  id: number,
  summary: string,
  result: PostArticle | null = null,
  categoryIds: number[] = [],
) {
  const [row] = await sql<{ claimToken: number }[]>`select claim_token from posts where id = ${id}`;
  await posts.complete(id, summary, categoryIds, result, row!.claimToken);
}

async function running() {
  const [p] = (await posts.insertMany(await channel(), [post('1')])).inserted;
  await posts.enqueue(p!.id);
  await posts.claimNext();
  return p!.id;
}

describe('PostsRepo articles', () => {
  it('rejects malformed articles in both the storage parser and PostgreSQL', async () => {
    const id = await running();
    const valid = article('Title', 'a'.repeat(64));
    const section = valid.sections[0]!;
    for (const doc of [
      null,
      { ...valid, title: '  ' },
      { ...valid, title: '\u00a0\ufeff' },
      { ...valid, extra: true },
      { ...valid, categories: [null] },
      { ...valid, takeaways: [{ label: 'L', atMs: 1 }] },
      { ...valid, sections: [] },
      { ...valid, sections: [{ ...section, atMs: 0.5 }] },
      { ...valid, sections: [{ ...section, paragraphs: [1] }] },
      { ...valid, sections: [{ ...section, figure: null }] },
      { ...valid, sections: [{ ...section, figure: { ...section.figure, frameId: 'bad' } }] },
    ]) {
      expect(storedArticle.safeParse(doc).success).toBe(false);
    }
    for (const title of ['  ', '\u00a0\ufeff'])
      await expect(sql`insert into post_articles(post_id,title,dek,audience,language)
        values (${id},${title},'','','')`).rejects.toMatchObject({ code: '23514' });
    await expect(sql`insert into post_articles(post_id,title,dek,audience,language)
      values (${id},'Title','','','')`).rejects.toMatchObject({
      code: '23503',
      constraint_name: 'article_requires_section',
    });
    await finish(id, 'original', { article: valid, frames: [frame('a', 1)] });
    await expect(sql`update post_article_sections set caption=null`).rejects.toMatchObject({
      code: '23514',
    });
    await expect(
      sql`update post_article_sections set paragraphs=array[null]::text[]`,
    ).rejects.toMatchObject({ code: '23514' });
    await expect(sql`update post_article_takeaways set at_ms=-1`).rejects.toMatchObject({
      code: '23514',
    });
  });

  it('rolls back replacement when a figure belongs to another post', async () => {
    const id = await running();
    const original = { article: article('Original', 'a'.repeat(64)), frames: [frame('a', 1)] };
    await finish(id, 'original', original);
    const other = await running();
    const replacement = { article: article('Other', 'b'.repeat(64)), frames: [frame('b', 1)] };
    await finish(other, 'other', replacement);
    await posts.enqueue(id);
    await posts.claimNext();
    await expect(finish(id, 'new', { ...replacement, frames: [] })).rejects.toMatchObject({
      code: '23503',
    });
    expect(await posts.get(id)).toMatchObject({
      ...original,
      status: 'running',
      summary: 'original',
    });
  });

  it('rejects malformed segments, out-of-range durations and invalid frame dimensions', async () => {
    const id = await running();
    const segment = { startMs: 0, endMs: 1, text: 'Hi' };
    // A transcript holds speech: one without segments is refused at commit.
    await expect(sql`insert into post_transcripts (post_id,duration_ms,writer,writer_model,engine)
      values (${id}, 0, '', '', '')`).rejects.toMatchObject({
      constraint_name: 'transcript_requires_segment',
    });
    await sql.begin(async (tx) => {
      await tx`insert into post_transcripts (post_id,duration_ms,writer,writer_model,engine)
        values (${id}, 0, '', '', '')`;
      await tx`insert into post_transcript_segments (post_id,position,start_ms,end_ms,text)
        values (${id}, 0, 0, 1, 'Hi')`;
    });
    for (const segments of [
      {},
      [null],
      [{ startMs: 0, text: 'Hi' }],
      [{ ...segment, startMs: -1 }],
      [{ ...segment, endMs: 2_000_000_001 }],
      [{ ...segment, startMs: 2 }],
      [{ ...segment, speaker: null }],
      [{ ...segment, extra: true }],
    ]) {
      expect(storedSegments.safeParse(segments).success).toBe(false);
    }
    for (const [start, end] of [
      [-1, 1],
      [2, 1],
      [0, 2_000_000_001],
    ] as const)
      await expect(sql`insert into post_transcript_segments(post_id,position,start_ms,end_ms,text)
        values (${id},1,${start},${end},'Hi')`).rejects.toMatchObject({ code: '23514' });
    await expect(sql`update post_transcripts set duration_ms = -1`).rejects.toMatchObject({
      code: '23514',
    });
    await expect(sql`insert into post_frames (post_id,position,frame_id,at_ms,width,height)
      values (${id},0,${'a'.repeat(64)},0,0,1)`).rejects.toMatchObject({ code: '23514' });
  });

  it('stores an article with its frames in order and finds it by its summary', async () => {
    const [video] = (
      await posts.insertMany(await channel(), [
        post('1', {
          media: [
            { ...image('https://src.test/v.mp4'), contentType: 'video' },
            image('https://src.test/image'),
          ],
        }),
      ])
    ).inserted;
    const id = video!.id;
    await posts.enqueue(id);
    const claim = (await posts.claimNext())!;
    await posts.saveMediaResult(claim, video!.media[0]!.id, { analysis: 'full analysis' });
    await posts.saveMediaResult(claim, video!.media[1]!.id, { analysis: 'image facts' });
    const stored = {
      article: article('First', 'b'.repeat(64)),
      frames: [frame('b', 2000), frame('a', 9000)],
    };
    stored.article.dek = 'Dek about widgets';
    stored.article.sections.push({
      heading: 'End',
      atMs: 9000,
      paragraphs: ['Full text on qubits'],
    });
    const [ai] = await sql<
      { id: number }[]
    >`insert into categories (name) values ('AI') returning id`;
    // The article shows the post's categories, not the ones the result named.
    await posts.complete(
      id,
      'Dek about widgets',
      [ai!.id],
      { ...stored, article: { ...stored.article, categories: ['Stale'] } },
      claim.claimToken,
    );
    stored.article.categories = ['AI'];
    const read = (await posts.get(id))!;
    expect(read.status).toBe('done');
    expect(read.article).toEqual(stored.article);
    expect(read.frames).toEqual(stored.frames);
    expect(read.summary).toBe('Dek about widgets');
    expect(read.media[0]?.analysis).toBe('full analysis');
    const [found] = await posts.page(read.channelId, 10, null, { query: 'widgets' });
    expect(found?.frames).toEqual(stored.frames);
    expect(await posts.list(10, null, { query: 'widgets qubits' })).toMatchObject([{ id }]);
    expect(await posts.list(10, null, { query: 'widgets -qubits' })).toEqual([]);
    const { title, dek, takeaways, audience, sections } = stored.article;
    const [listed] = await posts.list(10, null);
    for (const preview of [found, listed, await posts.preview(id)]) {
      expect(preview?.summary).toBeNull();
      expect(preview?.media[0]).toMatchObject({ analysis: null, analyzed: true });
      expect(preview?.media[1]).toMatchObject({ analysis: 'image facts', analyzed: true });
      expect(preview?.article).toEqual({
        title,
        dek,
        takeaways,
        audience,
        sections: [{ figure: sections[0]!.figure }],
      });
    }
    await posts.enqueue(id);
    await posts.claimNext();
    await finish(id, 'Fallback', {
      article: { ...article('Next'), dek: '' },
      frames: [],
    });
    expect(await posts.preview(id)).toMatchObject({
      summary: 'Fallback',
      article: { sections: [] },
    });
    expect(await posts.list(10, null, { query: 'qubits' })).toEqual([]);
    // Posts without an article read as before.
    const [plain] = (await posts.insertMany(read.channelId, [post('2')])).inserted;
    expect(plain).toMatchObject({ article: null, frames: [] });
  });

  it('replaces the article and frame rows on re-analysis, and removes them without one', async () => {
    const id = await running();
    await finish(id, 's', {
      article: article('First', 'a'.repeat(64)),
      frames: [frame('a', 1), frame('b', 2)],
    });
    const again = async () => {
      await posts.enqueue(id);
      await posts.claimNext();
    };
    await again();
    const second = { article: article('Second', 'c'.repeat(64)), frames: [frame('c', 3)] };
    await finish(id, 's', second);
    expect(await posts.get(id)).toMatchObject(second);
    await again();
    await finish(id, 'plain');
    expect(await posts.get(id)).toMatchObject({ summary: 'plain', article: null, frames: [] });
  });

  it('stores the transcript beside the article, replaces it and removes it without one', async () => {
    const id = await running();
    const transcript = {
      segments: [
        { startMs: 0, endMs: 1500, text: 'Hello.' },
        { startMs: 1500, endMs: 4000, text: 'World.', speaker: 'A' },
      ],
      durationMs: 4000,
      language: 'en',
      writer: 'codex',
      writerModel: 'gpt',
      engine: 'local sherpa-onnx',
    };
    const { segments, ...info } = transcript;
    await finish(id, 's', { article: article('First'), frames: [], transcript });
    const read = (await posts.get(id))!;
    // Lists carry how it was made, never the segments.
    expect(read.transcript).toEqual(info);
    expect((await posts.page(read.channelId, 10, null))[0]?.transcript).toEqual(info);
    expect(await posts.transcript(read)).toEqual(transcript);

    const again = async () => {
      await posts.enqueue(id);
      await posts.claimNext();
    };
    await again();
    await finish(id, 's', {
      article: article('Second'),
      frames: [],
      transcript: {
        ...transcript,
        language: null,
        segments: [{ ...segments[0]!, videoNumber: 2 }],
      },
    });
    const second = (await posts.get(id))!;
    expect(second.transcript).toMatchObject({ language: null });
    expect((await posts.transcript(second))?.segments).toEqual([
      { ...segments[0], videoNumber: 2 },
    ]);
    await again();
    await finish(id, 's', { article: article('Third'), frames: [] });
    const third = (await posts.get(id))!;
    expect(third.transcript).toBeNull();
    expect(await posts.transcript(third)).toBeNull();
  });

  it('leaves a post that is no longer running untouched', async () => {
    const id = await running();
    const first = { article: article('First', 'a'.repeat(64)), frames: [frame('a', 1)] };
    await finish(id, 's', first);
    await finish(id, 'late', { article: article('Late'), frames: [] });
    expect(await posts.get(id)).toMatchObject({ summary: 's', ...first });
  });

  it('deletes frame rows with the post', async () => {
    const id = await running();
    await finish(id, 's', {
      article: article('First', 'a'.repeat(64)),
      frames: [frame('a', 1)],
    });
    await sql`delete from channels`;
    expect(await sql`select 1 from post_frames`).toHaveLength(0);
    expect(await sql`select 1 from post_article_sections`).toHaveLength(0);
    expect(await sql`select 1 from post_article_takeaways`).toHaveLength(0);
  });
});
