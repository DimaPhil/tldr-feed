import { SHOWCASE_CONFIG_VERSION, type TenantStateResponse } from '@tldr-feed/showcase-contract';
import { itemKeyOf } from '@tldr-feed/showcase-contract/node';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { AnalysisQueue } from '../../src/analysis/analysis-queue.js';
import { CategoriesRepo } from '../../src/db/categories-repo.js';
import { ChannelsRepo } from '../../src/db/channels-repo.js';
import { type Sql, createSql } from '../../src/db/client.js';
import { migrate } from '../../src/db/migrate.js';
import { PostsRepo } from '../../src/db/posts-repo.js';
import { ShowcaseRepo } from '../../src/db/showcase-repo.js';
import { PRIORITY, type SourceRef } from '../../src/domain/showcase.js';
import { UserError } from '../../src/lib/errors.js';
import { presetConfig } from '../../src/showcase/preset-config.js';
import { ShowcaseApiError } from '../../src/showcase/showcase-client.js';
import { ShowcasePublisher } from '../../src/showcase/showcase-publisher.js';
import { ShowcaseService, type ShowcaseServiceDeps } from '../../src/showcase/showcase-service.js';
import { Rng } from '../support/prop.js';
import { FakePublicApp } from '../support/showcase-sim.js';

const url =
  process.env.TEST_DATABASE_URL ?? 'postgres://postgres:test-only@127.0.0.1:54331/tldr_test';
if (!/^\/\w*_test$/.test(new URL(url).pathname))
  throw new Error('TEST_DATABASE_URL must name a database ending in "_test"');

const LEASE = 600_000;

let sql: Sql;
let repo: ShowcaseRepo;
let posts: PostsRepo;
let channels: ChannelsRepo;
let categories: CategoriesRepo;
const woken = vi.fn();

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
  await sql`truncate showcases, categories, channels, posts, post_media restart identity cascade`;
  woken.mockClear();
  repo = new ShowcaseRepo(sql);
  posts = new PostsRepo(sql);
  channels = new ChannelsRepo(sql, { onShowcaseWork: woken });
  categories = new CategoriesRepo(sql, woken);
});

let serial = 0;
async function channel(provider = 'x'): Promise<number> {
  const created = await channels.create({
    provider,
    externalId: `ext-${++serial}`,
    handle: '@c',
    title: `Channel ${serial}`,
    url: 'https://src.test',
    sectionId: null,
  });
  return created.id;
}

async function topic(channelId: number, topicId: number, title = `Topic ${topicId}`) {
  await sql`insert into channel_topics (channel_id, topic_id, title, visible)
    values (${channelId}, ${topicId}, ${title}, true)`;
}

interface PostFields {
  topicId?: number;
  summary?: string | null;
  text?: string;
  categories?: string[];
  publishedAt?: Date;
}

/** An analyzed post, unless `summary` is null. */
async function post(channelId: number, fields: PostFields = {}): Promise<number> {
  const summary = fields.summary === undefined ? 'An analysis of the post.' : fields.summary;
  const [row] = await sql<{ id: number }[]>`
    insert into posts
      (channel_id, external_id, published_at, text, url, status, summary, topic_id, categories)
    values (${channelId}, ${`p-${++serial}`}, ${fields.publishedAt ?? new Date()},
      ${fields.text ?? 'Post text'}, 'https://src.test/p', ${summary === null ? 'new' : 'done'},
      ${summary}, ${fields.topicId ?? null}, ${fields.categories ?? []})
    returning id`;
  return row!.id;
}

interface ShowcaseFields {
  live?: boolean;
  auto?: boolean;
  /** The public app knows the showcase: its items can be claimed. */
  pushed?: boolean;
  slug?: string;
}

async function showcase(sources: SourceRef[], fields: ShowcaseFields = {}): Promise<number> {
  const slug = fields.slug ?? `site-${++serial}`;
  const id = await repo.create({
    slug,
    sources,
    config: presetConfig(slug),
    schemaVersion: SHOWCASE_CONFIG_VERSION,
    origin: 'user',
  });
  if (fields.live ?? true)
    await repo.goLive(id, 1, { autoPublish: fields.auto ?? true, autoSince: null });
  if (fields.pushed ?? true)
    await sql`update showcases set pushed_revision = 1, pushed_slug = slug, pushed_status = status,
      observed_config_generation = config_generation, site_url = 'https://pub.test/s/' || slug
      where id = ${id}`;
  return id;
}

const whole = (channelId: number): SourceRef => ({ channelId, topicId: null });
const sourceKeys = (sources: SourceRef[]) =>
  sources.map((source) => `${source.channelId}:${source.topicId ?? '*'}`).toSorted();

interface Row {
  showcaseId: number;
  itemKey: string;
  postId: number | null;
  intent: string;
  status: string;
  generation: number;
  observedGeneration: number;
  remoteRevision: number | null;
  priority: number;
  claimToken: number;
  claimedAt: Date | null;
  attempts: number;
  frozen: boolean;
  updateAvailable: boolean;
  manualException: boolean;
  dirty: boolean;
  skipReason: string | null;
  payloadHash: string | null;
  publishedHash: string | null;
  derivedInputHash: string | null;
  error: string | null;
  retryAt: Date | null;
}

const rows = (showcaseId?: number) => sql<Row[]>`
  select * from showcase_items where ${showcaseId ?? null}::int is null or showcase_id = ${showcaseId ?? null}
  order by showcase_id, created_at, item_key`;
const rowOf = async (showcaseId: number, postId: number) =>
  (
    await sql<Row[]>`select * from showcase_items
    where showcase_id = ${showcaseId} and post_id = ${postId}`
  )[0];
const set = (postId: number, fields: Record<string, unknown>) =>
  sql`update showcase_items set ${sql(fields)} where post_id = ${postId}`;

/** Claims a post for analysis and stores its result, as the analysis queue does. */
async function analyzed(postId: number, summary = 'A new analysis.') {
  await posts.enqueue(postId);
  const claim = (await posts.claimNext())!;
  expect(claim.id).toBe(postId);
  return posts.complete(postId, summary, [], null, claim.claimToken);
}

/** Publishes a post by hand, as the Publish button does; returns the entry's key. */
async function publishedBy(showcaseId: number, postId: number): Promise<string> {
  const outcome = await repo.publish(showcaseId, postId);
  if ('refused' in outcome) throw new Error(`publishing was refused: ${outcome.refused}`);
  return outcome.itemKey;
}

/** Marks a row as published at its generation, as the publisher's completion does. */
async function publishedRow(showcaseId: number, postId: number) {
  await sql`update showcase_items set observed_generation = generation,
    remote_revision = generation, status = 'published', published_hash = 'h',
    last_published_snapshot = '{"slug":"a-title","title":"A title"}'
    where showcase_id = ${showcaseId} and post_id = ${postId}`;
}

describe('the item key', () => {
  it('is computed alike in SQL and TypeScript, also for other scripts', async () => {
    const rng = new Rng(0x5eed);
    const text = () => rng.unicodeString(0, 30).replaceAll('\u0000', '');
    const cases = [
      ['telegram', '-1001234567890', '42'],
      ['youtube', 'UCабвгд', 'dQw4w9WgXcQ'],
      ['web', '日本語', 'https://example.com/путь?q=🚀'],
      ['', '', ''],
      ...Array.from({ length: 150 }, () => [text(), text(), text()]),
    ] as [string, string, string][];
    const computed = await sql<{ n: number; key: string }[]>`
      select n::int, showcase_item_key(c->>0, c->>1, c->>2) as key
      from jsonb_array_elements(${JSON.stringify(cases)}::text::jsonb) with ordinality as t(c, n)
      order by n`;
    expect(computed.map((row) => row.key)).toEqual(cases.map((triple) => itemKeyOf(...triple)));
    // The separator is a zero byte, not nothing: where a part ends matters.
    expect(itemKeyOf('a', 'bc', 'd')).not.toBe(itemKeyOf('ab', 'c', 'd'));
  });
});

describe('PostsRepo.complete', () => {
  it('marks nothing for a lost lease, a requeue or a rolled-back transaction', async () => {
    const source = await channel();
    const site = await showcase([whole(source)]);
    const id = await post(source, { summary: null });

    // A run whose lease was taken over.
    await posts.enqueue(id);
    const stalled = (await posts.claimNext())!;
    await sql`update posts set status = 'queued', claimed_at = null where id = ${id}`;
    const current = (await posts.claimNext())!;
    expect(await posts.complete(id, 'late', [], null, stalled.claimToken)).toEqual({
      outcome: 'fenced',
      marked: 0,
    });
    expect(await rows()).toEqual([]);

    // Content that changed during the run: the result is kept, the post analyzed again.
    await sql`update posts set content_changed = true where id = ${id}`;
    expect(await posts.complete(id, 'first', [], null, current.claimToken)).toEqual({
      outcome: 'requeued',
      marked: 0,
    });
    expect(await rows()).toEqual([]);

    // A transaction that fails after the rows were marked takes them back with it.
    await sql`create function boom() returns trigger language plpgsql as
      $$ begin raise exception 'boom'; end $$`;
    await sql`create constraint trigger boom after insert on showcase_items
      deferrable initially deferred for each row execute function boom()`;
    onTestFinished(async () => {
      await sql`drop trigger if exists boom on showcase_items`;
      await sql`drop function if exists boom`;
    });
    const again = (await posts.claimNext())!;
    await expect(posts.complete(id, 'second', [], null, again.claimToken)).rejects.toThrow('boom');
    expect(await rows()).toEqual([]);
    const [stored] = await sql`select status, summary from posts where id = ${id}`;
    expect(stored).toMatchObject({ status: 'running', summary: 'first' });

    await sql`drop trigger boom on showcase_items`;
    expect(await posts.complete(id, 'second', [], null, again.claimToken)).toEqual({
      outcome: 'done',
      marked: 1,
    });
    expect(await rowOf(site, id)).toMatchObject({ intent: 'auto', generation: 1, dirty: true });
  });

  it('adds a row for every live showcase that publishes by itself and takes the post', async () => {
    const source = await channel('telegram');
    const other = await channel();
    await topic(source, 5);
    await topic(source, 6);
    const [auto, byTopic, otherTopic, manual, draft, elsewhere, later] = [
      await showcase([whole(source)]),
      await showcase([{ channelId: source, topicId: 5 }]),
      await showcase([{ channelId: source, topicId: 6 }]),
      await showcase([whole(source)], { auto: false }),
      await showcase([whole(source)], { live: false }),
      await showcase([whole(other)]),
      await showcase([whole(source)]),
    ];
    await sql`update showcases set auto_since = now() + interval '1 day' where id = ${later}`;
    const id = await post(source, { topicId: 5 });
    expect(await analyzed(id)).toEqual({ outcome: 'done', marked: 2 });
    const added = await rows();
    expect(added.map((row) => row.showcaseId)).toEqual([auto, byTopic]);
    const [channelRow] = await sql`select provider, external_id from channels where id = ${source}`;
    const [postRow] = await sql`select external_id from posts where id = ${id}`;
    expect(added[0]).toMatchObject({
      itemKey: itemKeyOf(channelRow!.provider, channelRow!.externalId, postRow!.externalId),
      postId: id,
      intent: 'auto',
      status: 'pending',
      generation: 1,
      observedGeneration: 0,
      priority: PRIORITY.auto,
      dirty: true,
    });
    expect([otherTopic, manual, draft, elsewhere, later]).toHaveLength(5);
  });

  it('bumps existing rows: a frozen one learns of the update, a withheld one stays', async () => {
    const source = await channel();
    const [plain, frozen, withheld, failed] = [
      await showcase([whole(source)]),
      await showcase([whole(source)]),
      await showcase([whole(source)]),
      await showcase([whole(source)]),
    ];
    const id = await post(source);
    expect(await analyzed(id)).toMatchObject({ marked: 4 });
    for (const site of [plain, frozen, withheld, failed]) await publishedRow(site, id);
    await sql`update showcase_items set frozen = true where showcase_id = ${frozen}`;
    await sql`update showcase_items set intent = 'withhold' where showcase_id = ${withheld}`;
    await sql`update showcase_items set status = 'failed', attempts = 3, error = 'x',
      retry_at = null where showcase_id = ${failed}`;

    expect(await analyzed(id)).toEqual({ outcome: 'done', marked: 2 });
    expect(await rowOf(plain, id)).toMatchObject({ generation: 2, dirty: true, priority: 20 });
    expect(await rowOf(frozen, id)).toMatchObject({
      generation: 1,
      dirty: false,
      updateAvailable: true,
    });
    expect(await rowOf(withheld, id)).toMatchObject({ generation: 1, dirty: false });
    expect(await rowOf(failed, id)).toMatchObject({
      generation: 2,
      status: 'pending',
      attempts: 0,
      error: null,
    });
  });

  it('wakes the publisher through the analysis queue only when rows were marked', async () => {
    const source = await channel();
    await showcase([whole(source)]);
    const quiet = await post(await channel(), { summary: null });
    const marked = await post(source, { summary: null });
    const onShowcaseWork = vi.fn();
    const queue = new AnalysisQueue(
      posts,
      { analyze: (item) => posts.complete(item.id, 'Done.', [], null, item.claimToken) },
      { concurrency: 1, onShowcaseWork },
    );
    await queue.enqueue(quiet);
    await queue.runOnce();
    expect(onShowcaseWork).not.toHaveBeenCalled();
    await queue.enqueue(marked);
    await queue.runOnce();
    expect(onShowcaseWork).toHaveBeenCalledTimes(1);
  });
});

describe('consistency hooks', () => {
  it('withholds the entries of a deleted channel and pauses a showcase left without sources', async () => {
    const [gone, kept] = [await channel(), await channel()];
    const [only, both] = [
      await showcase([whole(gone)]),
      await showcase([whole(gone), whole(kept)]),
    ];
    const [a, b] = [await post(gone), await post(kept)];
    await analyzed(a);
    await analyzed(b);
    await repo.publish(only, b);
    await publishedRow(only, a);
    await publishedRow(both, a);
    await publishedRow(both, b);
    await publishedRow(only, b);
    // A publisher holds one of the entries of the showcase that is about to be paused.
    await sql`update showcase_items set claimed_at = now(), claim_token = 7
      where showcase_id = ${only} and post_id = ${b}`;
    expect(await repo.liveItemsOfChannel(gone)).toEqual({ items: 2, showcases: 2 });

    await channels.delete(gone);
    expect(woken).toHaveBeenCalledTimes(1);
    const after = await rows();
    const orphans = after.filter((row) => row.postId === null);
    expect(orphans).toHaveLength(2);
    for (const row of orphans)
      expect(row).toMatchObject({
        intent: 'withhold',
        generation: 2,
        observedGeneration: 1,
        remoteRevision: 1,
        priority: PRIORITY.withdraw,
        claimedAt: null,
        dirty: true,
        status: 'published',
      });
    // Its keys survive the post, so the publisher can still name what to withdraw.
    expect(orphans.every((row) => /^[0-9a-f]{16}$/.test(row.itemKey))).toBe(true);
    expect((await repo.get(only))!).toMatchObject({ status: 'paused', configGeneration: 3 });
    expect((await repo.get(both))!.status).toBe('live');
    // The paused showcase's other entry is taken from its publisher, not withheld.
    expect(await rowOf(only, b)).toMatchObject({
      intent: 'publish',
      claimToken: 8,
      claimedAt: null,
    });
    expect(await rowOf(both, b)).toMatchObject({ intent: 'auto', claimToken: 0, generation: 1 });
    expect(await repo.liveItemsOfChannel(gone)).toEqual({ items: 0, showcases: 0 });
  });

  it('withholds an entry whatever deletes its post, and fences the publisher holding it', async () => {
    const source = await channel();
    const site = await showcase([whole(source)]);
    const [live, fresh, withheld] = [await post(source), await post(source), await post(source)];
    for (const id of [live, fresh, withheld]) await analyzed(id);
    await publishedRow(site, live);
    await sql`update showcase_items set intent = 'withhold', generation = 2, priority = 1
      where post_id = ${withheld}`;
    const claim = (await repo.claimNext(LEASE))!;
    expect(claim.postId).toBe(withheld);
    await sql`delete from posts where channel_id = ${source}`;
    const after = await rows(site);
    expect(after.map((row) => [row.postId, row.intent, row.generation, row.priority])).toEqual([
      [null, 'withhold', 2, 1],
      [null, 'withhold', 2, 1],
      // Already withheld and waiting: one bump is enough.
      [null, 'withhold', 2, 1],
    ]);
    expect(after.every((row) => row.dirty)).toBe(true);
    // The run that held it can no longer write.
    expect(await repo.renew(claim)).toBe(false);
    expect(
      await repo.settle(claim, { status: 'withdrawn', skipReason: null, withdrawn: true }),
    ).toBe(false);
  });

  it('takes an orphaned row over when its post is back', async () => {
    const source = await channel();
    const site = await showcase([whole(source)]);
    const id = await post(source);
    await analyzed(id);
    await publishedRow(site, id);
    const [original] = await sql<{ externalId: string }[]>`
      select external_id from posts where id = ${id}`;
    const { externalId } = original!;
    await sql`delete from posts where id = ${id}`;
    const [again] = await sql<{ id: number }[]>`
      insert into posts (channel_id, external_id, published_at, text, url, status, summary)
      values (${source}, ${externalId}, now(), 't', 'https://src.test/p', 'new', null) returning id`;
    expect(await analyzed(again!.id)).toEqual({ outcome: 'done', marked: 1 });
    expect(await rows(site)).toHaveLength(1);
    expect(await rowOf(site, again!.id)).toMatchObject({
      intent: 'auto',
      generation: 3,
      remoteRevision: 1,
    });
  });

  it('derives entries again when a category they carry is renamed or deleted', async () => {
    const source = await channel();
    const site = await showcase([whole(source)]);
    await categories.create('Recipes', '');
    await categories.create('News', '');
    const [tagged, frozen, other] = [
      await post(source, { categories: ['Recipes'] }),
      await post(source, { categories: ['Recipes'] }),
      await post(source, { categories: ['News'] }),
    ];
    for (const id of [tagged, frozen, other]) {
      await repo.publish(site, id);
      await publishedRow(site, id);
    }
    await set(frozen, { frozen: true });
    const [recipes] = (await categories.list()).filter((category) => category.name === 'Recipes');

    await categories.update(recipes!.id, 'Recipes', 'Only the description');
    expect(woken).not.toHaveBeenCalled();
    await categories.update(recipes!.id, 'Cooking', '');
    expect(woken).toHaveBeenCalledTimes(1);
    expect(await rowOf(site, tagged)).toMatchObject({ generation: 2, priority: PRIORITY.backfill });
    expect(await rowOf(site, frozen)).toMatchObject({ generation: 1 });
    expect(await rowOf(site, other)).toMatchObject({ generation: 1 });

    await categories.delete(recipes!.id);
    expect(woken).toHaveBeenCalledTimes(2);
    expect(await rowOf(site, tagged)).toMatchObject({ generation: 3 });
    const [stored] = await sql`select categories from posts where id = ${tagged}`;
    expect(stored!.categories).toEqual([]);
  });

  it('changes categories, finishes analyses and deletes a channel at once without a deadlock', async () => {
    // Each of the three locks posts and their entries: in one order, or two of them wait for
    // each other until Postgres ends one (40P01).
    for (let round = 0; round < 8; round++) {
      const [gone, kept] = [await channel(), await channel()];
      const site = await showcase([whole(gone), whole(kept)]);
      const names = [`Renamed ${round}`, `Deleted ${round}`];
      for (const name of names) await categories.create(name, '');
      const listed = await categories.list();
      const [renamed, deleted] = names.map((name) => listed.find((item) => item.name === name)!);
      const ids: number[] = [];
      for (let index = 0; index < 12; index++)
        ids.push(await post(index % 2 ? gone : kept, { categories: names }));
      await repo.addItems(site, ids, 'auto', PRIORITY.auto);
      // Two of three posts are being analyzed again; the new analysis names no category.
      const claims = [];
      for (const id of ids.filter((_, index) => index % 3 > 0)) {
        await posts.enqueue(id);
        claims.push((await posts.claimNext())!);
      }
      await Promise.all([
        categories.update(renamed!.id, `Renamed ${round} again`, ''),
        ...claims.map((claim) => posts.complete(claim.id, 'Again.', [], null, claim.claimToken)),
        categories.delete(deleted!.id),
        channels.delete(gone),
      ]);
      const left = await sql<{ id: number; categories: string[] }[]>`
        select id, categories from posts where channel_id = ${kept} order by id`;
      const analyzedAgain = new Set(claims.map((claim) => claim.id));
      expect(left.map((row) => row.categories)).toEqual(
        left.map((row) => (analyzedAgain.has(row.id) ? [] : [`Renamed ${round} again`])),
      );
      const entries = await rows(site);
      expect(entries).toHaveLength(12);
      // The deleted channel's entries are withheld under their keys, the others derived again.
      expect(
        entries.filter((row) => row.postId === null && row.intent === 'withhold'),
      ).toHaveLength(6);
      expect(entries.every((row) => row.dirty)).toBe(true);
    }
  });

  it('withdraws what was published by rule from a source that is dropped', async () => {
    const [kept, dropped] = [await channel('telegram'), await channel()];
    await topic(kept, 1);
    await topic(kept, 2);
    const [first, second] = [1, 2].map((topicId) => ({ channelId: kept, topicId }));
    const site = await showcase([first!, second!, whole(dropped)]);
    const [inFirst, inSecond, plain, frozen, byHand, withheld] = [
      await post(kept, { topicId: 1 }),
      await post(kept, { topicId: 2 }),
      await post(dropped),
      await post(dropped),
      await post(dropped),
      await post(dropped),
    ];
    await repo.addItems(site, [inFirst, inSecond, plain, frozen, withheld], 'auto', PRIORITY.auto);
    await repo.publish(site, byHand);
    await sql`update showcase_items set observed_generation = generation, remote_revision = 1,
      status = 'published' where showcase_id = ${site}`;
    await set(frozen, { frozen: true });
    await sql`update showcase_items set intent = 'withhold', remote_revision = null,
      status = 'withdrawn' where post_id = ${withheld}`;

    // The same sources, or more of them: nothing to withdraw.
    expect(await repo.setSources(site, [second!, whole(dropped), first!])).toBe(0);
    expect((await rows(site)).some((row) => row.dirty)).toBe(false);
    // A topic and a channel go: their automatic entries are work, ahead of everything else.
    expect(await repo.setSources(site, [first!])).toBe(2);
    for (const id of [inSecond, plain])
      expect(await rowOf(site, id)).toMatchObject({
        generation: 2,
        dirty: true,
        priority: PRIORITY.withdraw,
        intent: 'auto',
      });
    // Its other topic, a frozen entry, one published by hand and one withheld stay as they are.
    for (const id of [inFirst, frozen, byHand, withheld])
      expect(await rowOf(site, id)).toMatchObject({ dirty: false });
    expect(await repo.setSources(site, [first!, whole(dropped)])).toBe(0);
    expect(await rowOf(site, plain)).toMatchObject({ generation: 2 });
  });

  it('replaces sources one change at a time', async () => {
    const [a, b] = [await channel('telegram'), await channel()];
    await topic(a, 1);
    await topic(a, 2);
    const site = await showcase([whole(a)]);
    const choices: SourceRef[][] = [
      [whole(a)],
      [
        { channelId: a, topicId: 1 },
        { channelId: a, topicId: 2 },
      ],
      [whole(b)],
      [whole(a), whole(b)],
      [{ channelId: a, topicId: 2 }, whole(b)],
    ];
    // Changes that run into each other mix their sources, or fail on "whole or by topics".
    for (let round = 0; round < 10; round++) {
      await Promise.all(choices.map((sources) => repo.setSources(site, sources)));
      const stored = sourceKeys(await repo.sources(site));
      expect(choices.map(sourceKeys)).toContainEqual(stored);
    }
  });

  it('takes a channel as a whole or by topics, never both', async () => {
    const source = await channel('telegram');
    await topic(source, 3);
    const mixed = [whole(source), { channelId: source, topicId: 3 }];
    await expect(showcase(mixed)).rejects.toThrow(UserError);
    const site = await showcase([whole(source)], { slug: 'taken' });
    await expect(showcase([whole(source)], { slug: 'taken' })).rejects.toThrow(/subdomain exists/);
    await expect(repo.setSources(site, mixed)).rejects.toThrow(/not both/);
    await repo.setSources(site, [{ channelId: source, topicId: 3 }]);
    expect(await repo.sources(site)).toEqual([
      {
        channelId: source,
        topicId: 3,
        channelTitle: expect.any(String),
        provider: 'telegram',
        topicTitle: 'Topic 3',
        topicHidden: false,
      },
    ]);
    // A topic renamed or dropped at the source shows in the hint, the binding stays.
    await sql`update channel_topics set title = 'Renamed', visible = false`;
    expect(await repo.sources(site)).toMatchObject([{ topicTitle: 'Renamed', topicHidden: true }]);
    expect(await repo.ofChannel(source)).toEqual([{ id: site, slug: 'taken', topicId: 3 }]);
  });
});

async function seeded() {
  const source = await channel();
  const site = await showcase([whole(source)]);
  const ids = [await post(source), await post(source), await post(source)];
  await repo.addItems(site, [ids[0]!], 'auto', PRIORITY.backfill);
  await repo.addItems(site, [ids[1]!], 'auto', PRIORITY.auto);
  await repo.publish(site, ids[2]!);
  return { source, site, ids };
}

describe('claims', () => {
  it('hands out the most urgent item once, with its showcase and config', async () => {
    const { site, ids } = await seeded();
    // Two workers at once never get the same item; between them they get every one, once.
    const claims = (await Promise.all([repo.claimNext(LEASE), repo.claimNext(LEASE)])).flatMap(
      (claim) => claim ?? [],
    );
    for (let claim = await repo.claimNext(LEASE); claim; claim = await repo.claimNext(LEASE))
      claims.push(claim);
    expect(claims.map((claim) => claim.postId).toSorted()).toEqual(ids.toSorted());
    expect(claims[0]!.postId === ids[2] || claims[1]!.postId === ids[2]).toBe(true);
    const manual = claims.find((claim) => claim.postId === ids[2])!;
    expect(manual).toMatchObject({
      showcaseId: site,
      intent: 'publish',
      claimToken: 1,
      generation: 1,
      attempts: 1,
      remoteRevision: null,
      derived: null,
      overrides: {},
      showcase: { id: site, status: 'live', siteUrl: expect.stringContaining('/s/') },
      config: { schemaVersion: 1, pipeline: { defaultTrackId: 'main' } },
    });
    expect(await repo.claimNext(LEASE)).toBeNull();
  });

  it('fences every write of a run that lost its claim, and takes an expired lease over', async () => {
    const { site, ids } = await seeded();
    const claim = (await repo.claimNext(LEASE))!;
    expect(await repo.renew(claim)).toBe(true);
    expect(await repo.msUntilNext(LEASE, LEASE, null)).toBe(0);
    // A publisher that sends nothing just now waits for drafts only.
    expect(await repo.msUntilNext(LEASE, LEASE, null, true)).toBeNull();
    await repo.claimNext(LEASE);
    await repo.claimNext(LEASE);
    // All three are held: the next look is when the oldest lease runs out.
    const wait = (await repo.msUntilNext(LEASE, LEASE, null))!;
    expect(wait).toBeGreaterThan(LEASE - 5000);
    expect(wait).toBeLessThanOrEqual(LEASE);

    await sql`update showcase_items set claimed_at = now() - interval '11 minutes'
      where post_id = ${ids[2]!}`;
    const taken = (await repo.claimNext(LEASE))!;
    expect(taken).toMatchObject({ postId: ids[2], claimToken: 2, attempts: 2 });
    const derived = { item: null, sourceHash: null, extraction: null };
    expect(
      await repo.saveDerived(claim, {
        derived,
        derivedInputHash: 'x',
        assetMap: {},
        payloadHash: 'zombie',
      }),
    ).toBe(false);
    expect(await repo.completePublish(claim, {} as never, 'zombie', false)).toBe(false);
    await repo.fail(claim, 'zombie');
    await repo.retryLater(claim, 'zombie', 0);
    await repo.bumpGeneration(claim, 50);
    expect(await rowOf(site, ids[2]!)).toMatchObject({
      status: 'pending',
      generation: 1,
      payloadHash: null,
      error: null,
      claimToken: 2,
    });
    expect(
      await repo.saveDerived(taken, {
        derived,
        derivedInputHash: 'x',
        assetMap: { 'thumbnail:x': { sha256: 'a'.repeat(64), ext: 'webp', width: 1, height: 1 } },
        payloadHash: 'mine',
      }),
    ).toBe(true);
    expect(await rowOf(site, ids[2]!)).toMatchObject({ payloadHash: 'mine' });
  });

  it('completes at the claimed generation, so a change made meanwhile stays work', async () => {
    const { site, ids } = await seeded();
    const claim = (await repo.claimNext(LEASE))!;
    await analyzed(ids[2]!);
    const content = { slug: 'a-title', title: 'A title' } as never;
    expect(await repo.completePublish(claim, content, 'hash', false)).toBe(true);
    expect(await rowOf(site, ids[2]!)).toMatchObject({
      status: 'published',
      generation: 2,
      observedGeneration: 1,
      remoteRevision: 1,
      publishedHash: 'hash',
      dirty: true,
      claimedAt: null,
      attempts: 0,
    });
    await sql`update showcase_items set claimed_at = now() where post_id <> ${ids[2]!}`;
    const next = (await repo.claimNext(LEASE))!;
    expect(next).toMatchObject({ postId: ids[2], generation: 2, publishedSlug: 'a-title' });
    expect(await repo.settle(next, { status: 'published', skipReason: null })).toBe(true);
    expect(await rowOf(site, ids[2]!)).toMatchObject({ observedGeneration: 2, dirty: false });
  });

  it('holds items back, gives them back and gives up on them', async () => {
    const { site, ids } = await seeded();
    const [manual, auto, backfill] = [ids[2]!, ids[1]!, ids[0]!];
    const first = (await repo.claimNext(LEASE))!;
    await repo.retryLater(first, 'busy', 60_000);
    expect(await rowOf(site, manual)).toMatchObject({
      error: 'busy',
      attempts: 1,
      claimedAt: null,
    });
    const second = (await repo.claimNext(LEASE))!;
    expect(second.postId).toBe(auto);
    await repo.release(second);
    expect(await rowOf(site, auto)).toMatchObject({ attempts: 0, claimedAt: null, dirty: true });
    const again = (await repo.claimNext(LEASE))!;
    expect(again.postId).toBe(auto);
    await repo.fail(again, 'no good');
    const third = (await repo.claimNext(LEASE))!;
    expect(third.postId).toBe(backfill);
    await repo.bumpGeneration(third, 6);
    expect(await rowOf(site, backfill)).toMatchObject({ generation: 7, attempts: 0 });
    expect((await repo.claimNext(LEASE))!.generation).toBe(7);
    // Left: one held back for a minute, one failed.
    expect(await repo.claimNext(LEASE)).toBeNull();
    const wait = (await repo.msUntilNext(LEASE, LEASE, null))!;
    expect(wait).toBeGreaterThan(50_000);
    expect(wait).toBeLessThanOrEqual(LEASE);
    expect(await repo.retryFailed(site)).toBe(1);
    expect(await rowOf(site, auto)).toMatchObject({ status: 'pending', error: null });
  });

  it('withdraws: a settled row holds nothing, an orphan is forgotten', async () => {
    const { site, ids } = await seeded();
    await publishedRow(site, ids[2]!);
    expect(
      await repo.change(site, (await rowOf(site, ids[2]!))!.itemKey, { kind: 'unpublish' }),
    ).toBe(true);
    const claim = (await repo.claimNext(LEASE))!;
    expect(claim).toMatchObject({ postId: ids[2], intent: 'withhold', generation: 2 });
    expect(await repo.forget(claim)).toBe(false);
    expect(
      await repo.settle(claim, { status: 'withdrawn', skipReason: null, withdrawn: true }),
    ).toBe(true);
    expect(await rowOf(site, ids[2]!)).toMatchObject({
      status: 'withdrawn',
      remoteRevision: null,
      publishedHash: null,
      dirty: false,
    });
    await publishedRow(site, ids[1]!);
    await sql`delete from posts where id = ${ids[1]!}`;
    const orphan = (await repo.claimNext(LEASE))!;
    expect(orphan).toMatchObject({ postId: null, intent: 'withhold' });
    expect(await repo.forget(orphan)).toBe(true);
    expect(await rows(site)).toHaveLength(2);
  });

  it('claims nothing of a showcase the public app does not know, is paused or archived', async () => {
    const source = await channel();
    const unknown = await showcase([whole(source)], { pushed: false });
    const id = await post(source);
    await repo.publish(unknown, id);
    expect(await repo.claimNext(LEASE)).toBeNull();
    expect(await repo.msUntilNext(LEASE, LEASE, null)).toBeNull();

    const site = await showcase([whole(source)]);
    const [a, b] = [await post(source), await post(source)];
    await repo.publish(site, a);
    await repo.publish(site, b);
    await publishedRow(site, b);
    const held = (await repo.claimNext(LEASE))!;
    expect(await repo.suspend(site, 'paused')).toBe(true);
    expect(await repo.suspend(site, 'paused')).toBe(false);
    // Paused under a publisher: its write is void.
    expect(await repo.completePublish(held, {} as never, 'h', false)).toBe(false);
    expect(await repo.claimNext(LEASE)).toBeNull();
    // A withdrawal still goes through while the site is down.
    await repo.change(site, (await rowOf(site, b))!.itemKey, { kind: 'unpublish' });
    expect((await repo.claimNext(LEASE))!.postId).toBe(b);
    expect(await repo.resume(site)).toBe(true);
    expect((await repo.get(site))!.status).toBe('live');
    expect((await repo.claimNext(LEASE))!.postId).toBe(a);
    expect(await repo.suspend(site, 'archived')).toBe(true);
    await sql`update showcase_items set claimed_at = null`;
    expect(await repo.claimNext(LEASE)).toBeNull();
    expect(await repo.resume(site)).toBe(false);
  });
});

describe('changes made by hand', () => {
  it('publishes, overrides, freezes, accepts and dismisses by the row’s key', async () => {
    const source = await channel();
    const site = await showcase([whole(source)], { auto: false });
    const id = await post(source);
    const key = await publishedBy(site, id);
    expect(await repo.publish(site, id)).toEqual({ itemKey: key });
    expect(await repo.publish(site, 999_999)).toEqual({ refused: 'missing' });
    expect(await repo.publish(999_999, id)).toEqual({ refused: 'missing' });
    expect(await rowOf(site, id)).toMatchObject({ intent: 'publish', generation: 2, priority: 10 });
    await publishedRow(site, id);

    await repo.change(site, key, { kind: 'overrides', overrides: { title: 'Mine' } });
    expect((await repo.item(site, key))!).toMatchObject({
      overrides: { title: 'Mine' },
      dirty: true,
      live: true,
      title: 'Post text',
      publishedSlug: 'a-title',
      publicUrl: `https://pub.test/s/${(await repo.get(site))!.slug}/p/a-title-${key}`,
    });
    await publishedRow(site, id);

    await repo.change(site, key, { kind: 'freeze', frozen: true });
    await analyzed(id);
    expect(await rowOf(site, id)).toMatchObject({
      frozen: true,
      updateAvailable: true,
      dirty: false,
    });
    // Accepting the update of a frozen entry asks for a new derivation and keeps the entry it
    // has: that is what stays public when the new one cannot be made.
    await sql`update showcase_items set derived_input_hash = 'before', derived =
      '{"item":{"title":"As frozen"},"sourceHash":"s","extraction":null}' where post_id = ${id}`;
    await repo.change(site, key, { kind: 'acceptUpdate' });
    expect(await rowOf(site, id)).toMatchObject({
      updateAvailable: false,
      dirty: true,
      frozen: true,
      derivedInputHash: null,
      priority: PRIORITY.manual,
    });
    expect((await repo.itemContent(site, key))!.derived).toMatchObject({
      item: { title: 'As frozen' },
      sourceHash: 's',
    });
    await publishedRow(site, id);
    await set(id, { update_available: true });
    await repo.change(site, key, { kind: 'freeze', frozen: false });
    expect(await rowOf(site, id)).toMatchObject({
      frozen: false,
      updateAvailable: false,
      dirty: true,
    });
    await publishedRow(site, id);

    // Dismiss keeps a live entry as it is, and withholds one that never was public.
    await set(id, { update_available: true, skip_reason: 'Does not fit' });
    await repo.change(site, key, { kind: 'dismiss' });
    expect(await rowOf(site, id)).toMatchObject({
      updateAvailable: false,
      skipReason: null,
      intent: 'publish',
      dirty: false,
    });
    await sql`update showcase_items set remote_revision = null, status = 'review', intent = 'auto'`;
    await repo.change(site, key, { kind: 'publishAnyway' });
    expect(await rowOf(site, id)).toMatchObject({ manualException: true, dirty: true });
    await repo.change(site, key, { kind: 'dismiss' });
    expect(await rowOf(site, id)).toMatchObject({
      intent: 'withhold',
      manualException: false,
      priority: PRIORITY.withdraw,
    });
    expect(await repo.change(site, 'f'.repeat(16), { kind: 'unpublish' })).toBe(false);
  });
});

describe('lists', () => {
  it('reads the publish badges of a page of posts in one query', async () => {
    const [linked, unlinked] = [await channel('telegram'), await channel()];
    await topic(linked, 2);
    const [whole1, topical] = [
      await showcase([whole(linked)], { slug: 'alpha' }),
      await showcase([{ channelId: linked, topicId: 2 }], { slug: 'beta' }),
    ];
    const archived = await showcase([whole(linked)], { slug: 'gone' });
    await repo.suspend(archived, 'archived');
    const [inTopic, outside, elsewhere] = [
      await post(linked, { topicId: 2 }),
      await post(linked),
      await post(unlinked),
    ];
    await analyzed(inTopic);
    await publishedRow(whole1, inTopic);
    // Published by hand on a showcase that does not take its channel.
    const key = await publishedBy(topical, elsewhere);

    const count = vi.fn();
    const counting = postgres(url, {
      max: 1,
      transform: { column: postgres.camel.column },
      // The driver's own lookup of array types on a new connection does not count.
      debug: (_connection, query) => query.includes('pg_catalog') || count(query),
    });
    onTestFinished(() => counting.end());
    const badges = await new ShowcaseRepo(counting).badges([inTopic, outside, elsewhere, 999]);
    expect(count).toHaveBeenCalledTimes(1);
    expect(badges).toEqual([
      {
        postId: inTopic,
        showcaseId: whole1,
        slug: 'alpha',
        showcaseStatus: 'live',
        itemKey: expect.any(String),
        intent: 'auto',
        status: 'published',
        live: true,
        dirty: false,
        updateAvailable: false,
      },
      expect.objectContaining({ postId: inTopic, slug: 'beta', status: 'pending', dirty: true }),
      expect.objectContaining({ postId: outside, slug: 'alpha', itemKey: null, status: null }),
      expect.objectContaining({ postId: elsewhere, slug: 'beta', itemKey: key, intent: 'publish' }),
    ]);
    expect(await repo.badges([])).toEqual([]);
  });

  it('lists showcases with counts, items by state, and the publishing jobs', async () => {
    const source = await channel();
    const site = await showcase([whole(source)], { slug: 'counts' });
    const ids = await Promise.all(Array.from({ length: 5 }, () => post(source)));
    await repo.addItems(site, ids, 'auto', PRIORITY.auto);
    await publishedRow(site, ids[0]!);
    await set(ids[1]!, { status: 'failed', error: 'no' });
    await sql`update showcase_items set status = 'review', observed_generation = generation,
      skip_reason = 'Does not fit' where post_id = ${ids[2]!}`;
    await sql`update showcase_items set retry_at = now() + interval '1 hour', attempts = 1
      where post_id = ${ids[3]!}`;
    const claim = (await repo.claimNext(LEASE))!;
    expect(claim.postId).toBe(ids[4]);

    const counts = { published: 1, pending: 2, review: 1, failed: 1, skipped: 0, withdrawn: 0 };
    expect(await repo.counts(site)).toEqual(counts);
    expect(await repo.list()).toMatchObject([
      { id: site, slug: 'counts', name: 'counts', sources: 1, status: 'live', counts },
    ]);
    expect((await repo.items(site, { status: 'review' })).map((item) => item.postId)).toEqual([
      ids[2],
    ]);
    expect((await repo.items(site, { status: 'live' })).map((item) => item.postId)).toEqual([
      ids[0],
    ]);
    expect(await repo.items(site, { status: 'pending' })).toHaveLength(2);
    expect(await repo.items(site, { limit: 2, offset: 4 })).toHaveLength(1);
    expect((await repo.jobs()).map((job) => [job.postId, job.state, job.showcaseSlug])).toEqual([
      [ids[4], 'running', 'counts'],
      [ids[3], 'retrying', 'counts'],
      [ids[1], 'failed', 'counts'],
      [ids[2], 'review', 'counts'],
    ]);
    expect((await repo.jobs())[3]).toMatchObject({
      skipReason: 'Does not fit',
      title: 'Post text',
    });
  });
});

const pushed = (id: number, slug: string) => ({
  id,
  generation: 2,
  pushed: {
    revision: 2,
    slug,
    status: 'live' as const,
    liveSite: 'l',
    previewSite: 'p',
    siteUrl: `https://pub.test/s/${slug}`,
  },
  caughtUp: true,
  syncError: null,
  raiseAbove: null,
});

describe('configurations and pushes', () => {
  it('keeps every revision, moves the pointers and bumps entries when told', async () => {
    const source = await channel();
    const site = await showcase([whole(source)], { live: false });
    const id = await post(source);
    await repo.publish(site, id);
    await publishedRow(site, id);
    const config = presetConfig('Second');
    const revision = await repo.addRevision(site, {
      config,
      schemaVersion: 1,
      origin: 'user',
      note: 'tagline',
      publish: null,
      bumpItems: false,
    });
    expect(revision).toBe(2);
    expect(await repo.get(site)).toMatchObject({
      previewRevision: 2,
      liveRevision: null,
      configGeneration: 2,
      autoPublish: false,
    });
    expect(await rowOf(site, id)).toMatchObject({ dirty: false });
    expect(await repo.goLive(site, 1, { autoPublish: false, autoSince: null })).toBe(false);
    expect(await repo.goLive(site, 2, { autoPublish: false, autoSince: null })).toBe(true);
    const since = new Date('2026-12-01T00:00:00Z');
    expect(
      await repo.addRevision(site, {
        config: presetConfig('Third'),
        schemaVersion: 1,
        origin: 'rollback',
        note: null,
        publish: { autoPublish: true, autoSince: since },
        bumpItems: true,
      }),
    ).toBe(3);
    expect(await repo.get(site)).toMatchObject({
      status: 'live',
      liveRevision: 3,
      previewRevision: 3,
      autoPublish: true,
      autoSince: since,
    });
    expect(await rowOf(site, id)).toMatchObject({ generation: 2, priority: PRIORITY.backfill });
    expect(
      (await repo.revisions(site)).map((item) => [item.revision, item.origin, item.note]),
    ).toEqual([
      [3, 'rollback', null],
      [2, 'user', 'tagline'],
      [1, 'user', null],
    ]);
    expect((await repo.config(site))!.config).toMatchObject({ site: { name: 'Third' } });
    expect((await repo.config(site, 2))!.config).toMatchObject({ site: { name: 'Second' } });
    const both = await repo.configs(site);
    expect(both.live).toEqual(both.preview);
    expect(
      await repo.addRevision(999, {
        config,
        schemaVersion: 1,
        origin: 'user',
        note: null,
        publish: null,
        bumpItems: false,
      }),
    ).toBeNull();
  });

  it('numbers revisions one after the other when several are saved at once', async () => {
    const source = await channel();
    const site = await showcase([whole(source)], { live: false });
    const save = (name: string) =>
      repo.addRevision(site, {
        config: presetConfig(name),
        schemaVersion: 1,
        origin: 'user',
        note: name,
        publish: null,
        bumpItems: false,
      });
    // Agent drafts finish beside saves from the editor: each gets the next number as well.
    const drafts = await Promise.all(
      Array.from({ length: 4 }, async () => {
        await repo.createDraft({
          showcaseId: site,
          brief: '',
          baseRevision: null,
          provider: 'codex',
          model: 'm',
        });
        return (await repo.claimDraft(LEASE))!;
      }),
    );
    const saved = await Promise.all([
      ...Array.from({ length: 8 }, (_, index) => save(`Save ${index}`)),
      ...drafts.map((claim) =>
        repo.completeDraft(claim, {
          config: presetConfig(`Draft ${claim.id}`),
          schemaVersion: 1,
          origin: 'agent',
          note: null,
        }),
      ),
    ]);
    expect(saved.toSorted((a, b) => a! - b!)).toEqual(
      Array.from({ length: 12 }, (_, index) => index + 2),
    );
    expect(await repo.get(site)).toMatchObject({ previewRevision: 13, configGeneration: 13 });
    expect((await repo.revisions(site)).map((item) => item.revision)).toEqual(
      Array.from({ length: 13 }, (_, index) => 13 - index),
    );
  });

  it('records pushes in one statement and skips a showcase that changed meanwhile', async () => {
    const source = await channel();
    const [a, b] = [
      await showcase([whole(source)], { pushed: false }),
      await showcase([whole(source)], { pushed: false }),
    ];
    const due = await repo.unsynced();
    expect(due.map((row) => row.id)).toEqual([a, b]);
    expect(due[0]).toMatchObject({
      status: 'live',
      configGeneration: 2,
      pushedRevision: null,
      liveConfig: { schemaVersion: 1 },
      previewConfig: { schemaVersion: 1 },
    });
    await repo.rename(b, 'renamed');
    await repo.savePushes([pushed(a, 'a'), pushed(b, 'b')]);
    expect(await repo.get(a)).toMatchObject({
      pushedRevision: 2,
      observedConfigGeneration: 2,
      siteUrl: 'https://pub.test/s/a',
    });
    expect(await repo.get(b)).toMatchObject({ pushedRevision: null, slug: 'renamed' });
    expect((await repo.unsynced()).map((row) => row.id)).toEqual([b]);
    // The public app is ahead: the next push goes above what it holds.
    await repo.savePushes([
      { ...pushed(b, 'renamed'), generation: 3, pushed: null, caughtUp: false, raiseAbove: 9 },
    ]);
    expect(await repo.get(b)).toMatchObject({ configGeneration: 10, observedConfigGeneration: 0 });
    await repo.savePushes([
      { ...pushed(b, 'renamed'), generation: 10, caughtUp: true, syncError: 'slug_taken' },
    ]);
    expect(await repo.get(b)).toMatchObject({
      syncError: 'slug_taken',
      observedConfigGeneration: 10,
    });
    await repo.rename(b, 'free');
    expect(await repo.get(b)).toMatchObject({ syncError: null, configGeneration: 11 });
  });

  it('queues, claims and saves an agent draft as the draft revision', async () => {
    const source = await channel('telegram');
    await topic(source, 4, 'Recipes');
    await categories.create('Food', 'Eating');
    const site = await showcase([{ channelId: source, topicId: 4 }], { live: false });
    await post(source, { topicId: 4, summary: 'A long analysis.', text: 'Borscht' });
    await post(source, { summary: 'Not of the topic.' });
    const draftId = await repo.createDraft({
      showcaseId: site,
      brief: 'A cookbook',
      baseRevision: null,
      provider: 'codex',
      model: 'm',
    });
    expect(await repo.msUntilNext(LEASE, LEASE, null)).toBe(0);
    expect(await repo.msUntilNext(LEASE, LEASE, null, true)).toBe(0);
    expect(await repo.msUntilNext(LEASE, LEASE, draftId)).toBeNull();
    const claim = (await repo.claimDraft(LEASE))!;
    expect(claim).toMatchObject({
      id: draftId,
      showcaseId: site,
      brief: 'A cookbook',
      attempts: 1,
    });
    expect(await repo.claimDraft(LEASE)).toBeNull();
    expect(await repo.renewDraft(claim)).toBe(true);

    const evidence = (await repo.draftEvidence(site, 20))!;
    expect(evidence).toMatchObject({
      channels: [{ id: source, provider: 'telegram' }],
      topics: [{ channelId: source, topicId: 4, title: 'Recipes', posts: 1, source: true }],
      categories: [{ name: 'Food', description: 'Eating' }],
      samples: [{ title: 'Borscht', excerpt: 'A long analysis.', topicId: 4, member: true }],
    });

    await repo.retryDraftLater(claim, 'busy', 0);
    const again = (await repo.claimDraft(LEASE))!;
    const saved = {
      config: presetConfig('Drafted'),
      schemaVersion: 1,
      origin: 'agent' as const,
      note: 'A cookbook',
    };
    // The first claim is stale: it saves nothing.
    expect(await repo.completeDraft(claim, saved)).toBeNull();
    expect(await repo.completeDraft(again, saved)).toBe(2);
    expect(await repo.get(site)).toMatchObject({
      previewRevision: 2,
      liveRevision: null,
      status: 'draft',
    });
    expect(await repo.drafts(site)).toMatchObject([
      { id: draftId, status: 'done', resultRevision: 2, error: null },
    ]);
    const failing = await repo.createDraft({
      showcaseId: site,
      brief: '',
      baseRevision: 2,
      provider: 'codex',
      model: 'm',
    });
    await repo.failDraft((await repo.claimDraft(LEASE))!, 'still wrong');
    expect((await repo.drafts(site, 1))[0]).toMatchObject({
      id: failing,
      status: 'failed',
      error: 'still wrong',
    });
  });

  it('derives the entries of a draft showcase again when an agent draft is saved', async () => {
    const source = await channel();
    const sites = {
      draft: await showcase([whole(source)], { live: false }),
      live: await showcase([whole(source)]),
    };
    const [plain, failed, frozen, withheld] = [
      await post(source),
      await post(source),
      await post(source),
      await post(source),
    ];
    for (const site of Object.values(sites)) {
      await repo.addItems(site, [plain, failed, frozen, withheld], 'auto', PRIORITY.auto);
      await sql`update showcase_items set observed_generation = generation, remote_revision = 1,
        status = 'published' where showcase_id = ${site}`;
    }
    await set(frozen, { frozen: true });
    await set(failed, { status: 'failed', error: 'no', attempts: 4 });
    await sql`update showcase_items set intent = 'withhold', remote_revision = null,
      status = 'withdrawn' where post_id = ${withheld}`;
    for (const site of [sites.draft, sites.live]) {
      await repo.createDraft({
        showcaseId: site,
        brief: 'Make it a cookbook',
        baseRevision: 1,
        provider: 'codex',
        model: 'm',
      });
      const claim = (await repo.claimDraft(LEASE))!;
      expect(claim.showcaseId).toBe(site);
      const revision = await repo.completeDraft(claim, {
        config: presetConfig('Refined', 'cookbook'),
        schemaVersion: 1,
        origin: 'agent',
        note: null,
      });
      expect(revision).toBe(2);
    }
    // A draft site's entries follow its draft: a preview shows them under the new archetype.
    expect(await rowOf(sites.draft, plain)).toMatchObject({
      generation: 2,
      dirty: true,
      priority: PRIORITY.backfill,
    });
    expect(await rowOf(sites.draft, failed)).toMatchObject({
      generation: 2,
      status: 'pending',
      attempts: 0,
      error: null,
    });
    for (const id of [frozen, withheld])
      expect(await rowOf(sites.draft, id)).toMatchObject({ generation: 1, dirty: false });
    // A live site's follow what readers see, which a draft does not change.
    expect((await rows(sites.live)).map((row) => row.generation)).toEqual([1, 1, 1, 1]);
    expect(await repo.get(sites.live)).toMatchObject({ liveRevision: 1, previewRevision: 2 });
  });
});

/** A `ShowcaseService` over the database; `publisher`: a real one in place of the spies. */
function service(
  client: Partial<ShowcaseServiceDeps['client']> = {},
  running?: ShowcaseServiceDeps['publisher'],
) {
  const publisher = { wake: vi.fn(), resume: vi.fn(), syncNow: vi.fn(), stats: vi.fn() };
  const built = new ShowcaseService({
    repo,
    client: client as ShowcaseServiceDeps['client'],
    publisher: running ?? publisher,
    images: { add: async () => null },
    llms: { get: () => ({}) as never },
  });
  return { service: built, publisher };
}

describe('ShowcaseService on the database', () => {
  it('creates a draft showcase, validates what is saved and shows what rules would change', async () => {
    const source = await channel();
    const { service: showcases, publisher } = service();
    await expect(showcases.create({ slug: 'admin', sources: [whole(source)] })).rejects.toThrow(
      /reserved/,
    );
    await expect(showcases.create({ slug: 'ok-site', sources: [] })).rejects.toThrow(
      /at least one/,
    );
    const { id, draftId } = await showcases.create({
      slug: 'Field-Notes',
      name: 'Field notes',
      sources: [whole(source)],
      brief: 'Calm',
      agent: { provider: 'codex', model: 'm' },
    });
    expect(draftId).toEqual(expect.any(Number));
    expect(publisher.wake).toHaveBeenCalled();
    const detail = (await showcases.detail(id))!;
    expect(detail).toMatchObject({
      showcase: { slug: 'field-notes', status: 'draft', previewRevision: 1 },
      sources: [{ channelId: source, topicId: null }],
      draft: { revision: 1, config: { site: { name: 'Field notes' } } },
      live: null,
      revisions: [{ revision: 1, origin: 'user' }],
      drafts: [{ id: draftId, status: 'queued', brief: 'Calm' }],
    });
    const { config } = detail.draft!;
    expect(config.pipeline).toMatchObject({
      publish: { mode: 'manual' },
      extraction: { mode: 'direct' },
    });

    // Unreadable colors are refused with where and why.
    const pale = structuredClone(config);
    pale.site.theme.color.text = '#fafafa';
    const refused = await showcases.save(id, pale);
    expect(refused).toMatchObject({
      saved: false,
      issues: expect.arrayContaining([expect.objectContaining({ path: 'site.theme.color.text' })]),
    });

    // Entries: two published by rule, one short one held back.
    await sql`update showcases set pushed_revision = 1, pushed_slug = slug, pushed_status = status`;
    const [long, short, other] = [
      await post(source, { summary: 'x'.repeat(300) }),
      await post(source, { summary: 'short' }),
      await post(source, { summary: 'y'.repeat(300), text: 'Sponsored: реклама' }),
    ];
    expect(await showcases.backfillPreview(id)).toEqual({ count: 3, estimatedCompletions: 0 });
    expect(await showcases.backfill(id, { limit: 10 })).toBe(3);
    expect(await showcases.backfill(id)).toBe(0);
    for (const postId of [long, other]) await publishedRow(id, postId);
    await sql`update showcase_items set status = 'skipped', observed_generation = generation
      where post_id = ${short}`;

    // A site-only change saves at once and bumps nothing.
    const tagline = structuredClone(config);
    tagline.site.tagline = 'Notes from the field';
    expect(await showcases.save(id, tagline, { note: 'tagline' })).toEqual({
      saved: true,
      revision: 2,
    });
    expect((await rows(id)).every((row) => !row.dirty)).toBe(true);

    // A rule change is shown first: one entry would go, none would come.
    const strict = structuredClone(tagline);
    strict.pipeline.publish.rules = { textExcludes: ['Реклама'], minChars: 100 };
    expect(await showcases.impact(id, strict)).toEqual({ add: 0, remove: 1, rederive: 3 });
    expect(await showcases.save(id, strict)).toEqual({
      saved: false,
      impact: { add: 0, remove: 1, rederive: 3 },
    });
    expect((await showcases.detail(id))!.revisions).toHaveLength(2);
    expect(await showcases.save(id, strict, { confirmImpact: true })).toEqual({
      saved: true,
      revision: 3,
    });
    expect((await rows(id)).every((row) => row.dirty && row.generation === 2)).toBe(true);
    // The backfill now leaves out what the rules keep out.
    const late = await post(source, { summary: 'z'.repeat(300), text: 'реклама' });
    const fine = await post(source, { summary: 'w'.repeat(300) });
    expect(await showcases.backfillPreview(id)).toEqual({ count: 1, estimatedCompletions: 0 });
    expect(await showcases.backfill(id)).toBe(1);
    expect(await rowOf(id, late)).toBeUndefined();
    expect(await rowOf(id, fine)).toMatchObject({ intent: 'auto', priority: PRIORITY.backfill });

    // Loosening them again brings the short one back: +1.
    const loose = structuredClone(strict);
    loose.pipeline.publish.rules = {};
    await sql`update showcase_items set observed_generation = generation`;
    expect(await showcases.impact(id, loose)).toMatchObject({ add: 1, remove: 0 });

    // Rollback adds a copy; going live promotes the draft and publishes nothing by itself.
    expect(await showcases.rollback(id, 1)).toEqual({ saved: true, revision: 4 });
    const before = (await rows(id)).length;
    await showcases.goLive(id);
    expect((await showcases.detail(id))!).toMatchObject({
      showcase: { status: 'live', liveRevision: 4, autoPublish: false },
      live: { revision: 4 },
    });
    expect(await rows(id)).toHaveLength(before);
    await expect(showcases.goLive(id)).rejects.toThrow(/Only a draft/);

    // Switching to automatic publishing starts from now, never from the backlog.
    const auto = structuredClone(config);
    auto.pipeline.publish.mode = 'auto';
    expect(await showcases.save(id, auto)).toMatchObject({ saved: true });
    const live = (await showcases.detail(id))!;
    expect(live.showcase.autoPublish).toBe(true);
    expect(live.showcase.autoSince!.getTime()).toBeGreaterThan(Date.now() - 60_000);
    expect(live.live!.config.pipeline.publish.autoSince).toBe(
      live.showcase.autoSince!.toISOString(),
    );
    // Staged on a live site: readers keep the earlier revision.
    expect(await showcases.save(id, tagline, { publish: false })).toMatchObject({ saved: true });
    expect((await showcases.detail(id))!).toMatchObject({
      showcase: { liveRevision: 5, previewRevision: 6 },
      draft: { revision: 6 },
      live: { revision: 5 },
    });
  });

  it('validates overrides, serves entries to their editor and groups badges by post', async () => {
    const source = await channel();
    const site = await showcase([whole(source)]);
    const { service: showcases, publisher } = service();
    const id = await post(source);
    const key = await showcases.publish(site, id);
    expect(publisher.wake).toHaveBeenCalledTimes(1);
    await expect(showcases.setOverrides(site, key, { title: '' })).rejects.toThrow(UserError);
    await expect(showcases.setOverrides(site, key, { body: 'x' })).rejects.toThrow(UserError);
    await showcases.setOverrides(site, key, { title: 'Mine', tags: ['a'] });
    expect((await showcases.item(site, key))!).toMatchObject({
      item: { overrides: { title: 'Mine', tags: ['a'] }, intent: 'publish' },
      derived: null,
      published: null,
    });
    await expect(showcases.unpublish(site, 'f'.repeat(16))).rejects.toThrow(/does not exist/);
    await showcases.unpublish(site, key);
    expect((await showcases.badges([id])).get(id)).toMatchObject([
      { intent: 'withhold', showcaseId: site },
    ]);
    expect(await showcases.channelImpact(source)).toEqual({ items: 0, showcases: 0 });
    expect(await showcases.retryFailed()).toBe(0);
    await expect(showcases.addImage(new Uint8Array([1]))).rejects.toThrow(/not an image/);
  });

  it('verifies the ledger against what the public app holds, and repairs both ways', async () => {
    const source = await channel();
    const site = await showcase([whole(source)]);
    const ids = await Promise.all(Array.from({ length: 4 }, () => post(source)));
    await repo.addItems(site, ids, 'auto', PRIORITY.auto);
    for (const id of ids.slice(0, 3)) await publishedRow(site, id);
    const keys = await Promise.all(ids.map(async (id) => (await rowOf(site, id))!.itemKey));
    const stray = 'ab'.repeat(8);
    const stored = (await repo.get(site))!;
    const pages: TenantStateResponse[] = [
      {
        tenant: {
          slug: stored.slug,
          status: 'live',
          revision: 2,
          liveConfigRevision: 2,
          previewConfigRevision: 2,
        },
        items: [
          { key: keys[0]!, revision: 1, deleted: false, payloadHash: 'h' },
          { key: keys[1]!, revision: 1, deleted: false, payloadHash: 'other' },
        ],
        nextCursor: 'next',
      },
      {
        tenant: {
          slug: stored.slug,
          status: 'live',
          revision: 2,
          liveConfigRevision: 2,
          previewConfigRevision: 2,
        },
        items: [
          { key: keys[2]!, revision: 1, deleted: true, payloadHash: null },
          { key: stray, revision: 4, deleted: false, payloadHash: 'x' },
        ],
        nextCursor: null,
      },
    ];
    const state = vi.fn(async (_tenant: string, cursor: string | null) => pages[cursor ? 1 : 0]!);
    const { service: showcases } = service({ state });
    expect(await showcases.verify(site)).toEqual({
      tenant: pages[0]!.tenant,
      tenantMatches: true,
      missing: [keys[2]],
      unexpected: [stray],
      differing: [keys[1]],
      matching: 1,
      pending: 1,
    });
    expect(state.mock.calls.map((call) => call[1])).toEqual([null, 'next']);

    // What the ledger does not know is withdrawn under its key.
    expect(await showcases.withdrawUnknown(site, [stray, 'not-a-key'])).toBe(1);
    const claim = (await repo.claimNext(LEASE))!;
    expect(claim).toMatchObject({
      itemKey: stray,
      postId: null,
      intent: 'withhold',
      remoteRevision: 1,
    });
    await repo.release(claim);

    // Republish all: the showcase and every published entry are sent again.
    expect(await showcases.republishAll(site)).toBe(4);
    expect(await repo.get(site)).toMatchObject({ pushedRevision: null });
    expect((await repo.unsynced()).map((row) => row.id)).toEqual([site]);
    expect(await rowOf(site, ids[0]!)).toMatchObject({
      generation: 2,
      publishedHash: null,
      dirty: true,
    });

    // A public app that lost the showcase: everything published is missing.
    const lost = service({
      state: async () => {
        throw new ShowcaseApiError(404, 'not_found', 'not_found');
      },
    });
    await sql`update showcase_items set observed_generation = generation where post_id is not null`;
    expect(await lost.service.verify(site)).toMatchObject({
      tenant: null,
      tenantMatches: false,
      missing: keys.slice(0, 3).toSorted(),
    });
  });

  it('removes an archived showcase from the public app first, then here', async () => {
    const source = await channel();
    const site = await showcase([whole(source)]);
    const deleteTenant = vi.fn(async () => {});
    const { service: showcases } = service({ deleteTenant });
    await expect(showcases.remove(site)).rejects.toThrow(/Archive/);
    await showcases.pause(site);
    await showcases.resume(site);
    await showcases.archive(site);
    await showcases.remove(site);
    expect(deleteTenant).toHaveBeenCalledWith(expect.any(String), 6);
    expect(await repo.get(site)).toBeNull();

    // Nothing recorded of a push is no proof that none arrived: the public app is asked anyway,
    // above a revision it turns out to hold already.
    const unrecorded = await showcase([whole(source)], { pushed: false });
    await showcases.archive(unrecorded);
    deleteTenant.mockClear();
    deleteTenant.mockRejectedValueOnce(
      new ShowcaseApiError(409, 'stale_revision', 'stale_revision', undefined, 11),
    );
    const { tenantId } = (await repo.get(unrecorded))!;
    await service({ deleteTenant, isConfigured: async () => true }).service.remove(unrecorded);
    expect(deleteTenant.mock.calls).toEqual([
      [tenantId, 4],
      [tenantId, 12],
    ]);
    expect(await repo.get(unrecorded)).toBeNull();

    // Only with no public app set up at all does a showcase nothing was sent of go by itself.
    const local = await showcase([whole(source)], { pushed: false });
    await showcases.archive(local);
    deleteTenant.mockClear();
    await service({ deleteTenant, isConfigured: async () => false }).service.remove(local);
    expect(deleteTenant).not.toHaveBeenCalled();
    expect(await repo.get(local)).toBeNull();
  });

  it('refuses to publish a post by hand that has no finished analysis', async () => {
    const source = await channel();
    const site = await showcase([whole(source)], { auto: false });
    const { service: showcases, publisher } = service();
    const raw = await post(source, { summary: null });
    const refusal = await showcases.publish(site, raw).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(UserError);
    expect((refusal as Error).message).toMatch(/no finished analysis/);
    await expect(showcases.publish(site, 999_999)).rejects.toThrow(/does not exist/);
    await expect(showcases.publish(999_999, await post(source))).rejects.toThrow(/does not exist/);
    expect(await rows(site)).toEqual([]);
    expect(publisher.wake).not.toHaveBeenCalled();
    // Analyzed, it goes out; and an entry that exists is not published over a lost analysis.
    await analyzed(raw);
    const key = await showcases.publish(site, raw);
    expect(await rowOf(site, raw)).toMatchObject({
      itemKey: key,
      intent: 'publish',
      generation: 1,
    });
    expect(publisher.wake).toHaveBeenCalledTimes(1);
    await sql`update posts set summary = null where id = ${raw}`;
    await expect(showcases.publish(site, raw)).rejects.toThrow(/no finished analysis/);
    expect(await rowOf(site, raw)).toMatchObject({ generation: 1 });
  });
});

/** Waits for the publisher, which works in the background, to get somewhere. */
async function until(reached: () => Promise<boolean>): Promise<void> {
  for (let tries = 0; tries < 250; tries++) {
    if (await reached()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('the publisher did not get there in 5 s');
}

/** The real publisher on the real ledger, pushing to `app`; stopped when the test ends. */
function publisherOn(app: FakePublicApp): ShowcasePublisher {
  const publisher = new ShowcasePublisher({
    repo,
    posts,
    client: app,
    images: {
      frame: async () => null,
      cover: async () => ({ cover: null, assetMap: {} }),
      read: async () => null,
    },
    llms: { get: () => ({}) as never },
    settings: { get: async () => null },
    drafter: { run: async () => false },
  });
  onTestFinished(() => publisher.stop());
  return publisher;
}

describe('ShowcasePublisher on the database', () => {
  it('publishes, updates, withdraws and forgets through the real ledger', async () => {
    const source = await channel();
    const site = await showcase([whole(source)], { pushed: false });
    const app = new FakePublicApp();
    const publisher = publisherOn(app);
    const { tenantId, slug } = (await repo.get(site))!;
    const id = await post(source, { summary: null });
    publisher.start();
    await until(async () => (await repo.get(site))!.pushedRevision !== null);
    expect(await repo.get(site)).toMatchObject({
      pushedRevision: 2,
      observedConfigGeneration: 2,
      siteUrl: `https://sim.example/s/${slug}`,
      syncError: null,
    });
    expect(app.tenants.get(tenantId)).toMatchObject({ slug, status: 'live', live: 2, preview: 2 });

    // A finished analysis becomes a published entry.
    expect(await analyzed(id, 'First analysis.')).toMatchObject({ marked: 1 });
    publisher.wake();
    await until(async () => (await rowOf(site, id))!.status === 'published');
    const key = (await rowOf(site, id))!.itemKey;
    const remote = () => app.itemOf(tenantId, key)!;
    expect(await rowOf(site, id)).toMatchObject({
      generation: 1,
      observedGeneration: 1,
      remoteRevision: 1,
      dirty: false,
      claimedAt: null,
      payloadHash: remote().payloadHash,
      publishedHash: remote().payloadHash,
    });
    expect(remote().item).toMatchObject({
      key,
      revision: 1,
      title: 'First analysis.',
      kind: 'note',
    });
    expect((await repo.item(site, key))!.publicUrl).toBe(
      `https://sim.example/s/${slug}/p/first-analysis-${key}`,
    );

    // What is set by hand survives the next analysis.
    await repo.change(site, key, { kind: 'overrides', overrides: { title: 'Mine' } });
    publisher.wake();
    await until(async () => remote().revision === 2);
    await analyzed(id, 'Second analysis.');
    publisher.wake();
    await until(async () => remote().revision === 3);
    expect(remote().item).toMatchObject({ title: 'Mine', dek: 'Second analysis.' });
    expect((await repo.itemContent(site, key))!).toMatchObject({
      derived: { item: { title: 'Second analysis.' }, extraction: null },
      published: { title: 'Mine', slug: 'mine' },
    });

    // Its channel is deleted: the entry is withdrawn, the row forgotten, the site paused.
    await channels.delete(source);
    publisher.wake();
    await until(async () => (await rows(site)).length === 0);
    expect(remote()).toMatchObject({ deleted: true, revision: 4 });
    await until(async () => (await repo.unsynced()).length === 0);
    expect(app.tenants.get(tenantId)).toMatchObject({ status: 'paused' });
    expect(app.violations).toEqual([]);
    expect(publisher.stats()).toMatchObject({
      published: 3,
      withdrawn: 1,
      failed: 0,
      paused: null,
    });
  });
  it('keeps what a push recorded when a slower push of the same generation fails', async () => {
    const source = await channel();
    const site = await showcase([whole(source)], { pushed: false });
    const id = await post(source);
    await repo.publish(site, id);
    const app = new FakePublicApp();
    const publisher = publisherOn(app);
    // Two pushes of the first generation, as when an operator asks for a preview during the
    // publisher's round: the first to leave hangs and then fails, the other goes through.
    let hang: (() => void) | null = null;
    let first = true;
    app.before = async (request) => {
      if (request.kind !== 'putTenant' || !first) return;
      first = false;
      await new Promise<void>((resolve) => (hang = resolve));
      throw new ShowcaseApiError(503, 'internal', 'internal: busy');
    };
    const slow = publisher.syncNow(site).catch((error: unknown) => error);
    await until(async () => hang !== null);
    await publisher.syncNow(site);
    const recorded = { pushedRevision: 2, observedConfigGeneration: 2, configGeneration: 2 };
    expect(await repo.get(site)).toMatchObject(recorded);
    hang!();
    expect(await slow).toBeInstanceOf(ShowcaseApiError);
    // The failure of the slower one does not make the public app a stranger again: with
    // `pushed_revision` null and nothing left to push, no entry would ever be claimed.
    expect(await repo.get(site)).toMatchObject(recorded);
    expect(await repo.unsynced()).toEqual([]);
    expect(await repo.claimNext(LEASE)).toMatchObject({ postId: id });
  });

  it('takes an archived showcase down and deletes it whatever is recorded of its pushes', async () => {
    const source = await channel();
    const [site, other] = [
      await showcase([whole(source)], { pushed: false }),
      await showcase([whole(source)], { pushed: false }),
    ];
    const id = await post(source);
    const app = new FakePublicApp();
    const publisher = publisherOn(app);
    const { service: showcases } = service(app, publisher);
    const tenants = await Promise.all(
      [site, other].map(async (showcaseId) => (await repo.get(showcaseId))!.tenantId),
    );
    const [tenantId, otherTenant] = tenants;
    publisher.start();
    for (const showcaseId of [site, other]) await showcases.publish(showcaseId, id);
    await until(async () => (await rows()).every((row) => row.status === 'published'));
    expect(app.liveTenants().toSorted()).toEqual(tenants.toSorted());

    // Republish all forgets what was pushed; both are archived before anything was sent again.
    await publisher.stop();
    for (const showcaseId of [site, other]) {
      await showcases.republishAll(showcaseId);
      await showcases.archive(showcaseId);
      expect(await repo.get(showcaseId)).toMatchObject({
        status: 'archived',
        pushedRevision: null,
      });
    }

    // While the public app does not confirm the deletion, the showcase and its ledger stay.
    app.before = (request) => {
      if (request.kind === 'deleteTenant')
        throw new ShowcaseApiError(503, 'internal', 'internal: busy');
    };
    await expect(showcases.remove(site)).rejects.toThrow(UserError);
    expect(await repo.get(site)).toMatchObject({ status: 'archived' });
    expect(await rows(site)).toHaveLength(1);
    expect(app.liveTenants()).toContain(tenantId);
    app.before = () => {};

    // The publisher takes the site down, and sees it gone, although nothing says it ever was up.
    app.log.length = 0;
    publisher.start();
    await until(async () => (await repo.unsynced()).length === 0);
    expect(app.tenants.get(tenantId!)).toMatchObject({ status: 'archived', deleted: false });
    expect(app.tenants.get(otherTenant!)).toMatchObject({ status: 'archived' });
    expect(app.liveTenants()).toEqual([]);
    expect(
      app.log.filter((request) => 'tenantId' in request && request.tenantId === tenantId),
    ).toEqual([{ kind: 'putTenant', tenantId }]);
    expect(app.log.filter((request) => request.kind === 'publicStatus')).toHaveLength(2);
    await publisher.stop();

    // Deleted there first, at a revision above every push; then here.
    const { configGeneration } = (await repo.get(site))!;
    await showcases.remove(site);
    expect(app.log.at(-1)).toEqual({
      kind: 'deleteTenant',
      tenantId,
      revision: configGeneration + 1,
    });
    expect(app.tenants.get(tenantId!)).toMatchObject({ deleted: true });
    expect(app.liveKeys(tenantId!)).toEqual([]);
    expect(await repo.get(site)).toBeNull();
    expect(await rows(site)).toEqual([]);
  });

  it('deletes a showcase in the public app that was never seen to arrive there', async () => {
    const source = await channel();
    const site = await showcase([whole(source)], { pushed: false });
    const id = await post(source);
    const app = new FakePublicApp();
    const publisher = publisherOn(app);
    const { service: showcases } = service(app, publisher);
    const { tenantId } = (await repo.get(site))!;
    publisher.start();
    await showcases.publish(site, id);
    await until(async () => (await rowOf(site, id))!.status === 'published');
    await publisher.stop();
    // Open for readers, and the record of it gone; archived and deleted without another push.
    await showcases.republishAll(site);
    await showcases.archive(site);
    expect(app.liveTenants()).toEqual([tenantId]);
    await showcases.remove(site);
    expect(app.liveTenants()).toEqual([]);
    expect(app.tenants.get(tenantId)).toMatchObject({ deleted: true });
    expect(app.liveKeys(tenantId)).toEqual([]);
    expect(await repo.get(site)).toBeNull();
  });

  it('takes down what was published by rule once its source is no longer one', async () => {
    const [kept, gone] = [await channel(), await channel()];
    const site = await showcase([whole(kept), whole(gone)], { pushed: false });
    const [staying, leaving] = [await post(kept), await post(gone)];
    const app = new FakePublicApp();
    const publisher = publisherOn(app);
    const { service: showcases } = service(app, publisher);
    const { tenantId } = (await repo.get(site))!;
    publisher.start();
    expect(await showcases.backfill(site)).toBe(2);
    await until(async () => (await rows(site)).every((row) => row.status === 'published'));
    const keys = {
      staying: (await rowOf(site, staying))!.itemKey,
      leaving: (await rowOf(site, leaving))!.itemKey,
    };
    expect(app.liveKeys(tenantId).toSorted()).toEqual(Object.values(keys).toSorted());

    // The publisher is told, so the entry does not stay up until its next idle look.
    const told = vi.spyOn(publisher, 'wake');
    await showcases.setSources(site, [whole(kept)]);
    expect(told).toHaveBeenCalledTimes(1);
    await until(async () => (await rowOf(site, leaving))!.remoteRevision === null);
    expect(await rowOf(site, leaving)).toMatchObject({
      status: 'skipped',
      skipReason: 'Its channel or topic is not a source of this showcase',
      dirty: false,
    });
    expect(app.itemOf(tenantId, keys.leaving)).toMatchObject({ deleted: true });
    expect(app.liveKeys(tenantId)).toEqual([keys.staying]);
    expect(await rowOf(site, staying)).toMatchObject({ status: 'published', generation: 1 });
    expect(app.violations).toEqual([]);
  });
});
