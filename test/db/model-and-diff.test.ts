import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import { CategoriesRepo } from '../../src/db/categories-repo.js';
import { ChannelsRepo } from '../../src/db/channels-repo.js';
import { type Sql, createSql } from '../../src/db/client.js';
import { migrate } from '../../src/db/migrate.js';
import { PostsRepo, mergeText } from '../../src/db/posts-repo.js';
import { PromptsRepo } from '../../src/db/prompts-repo.js';
import { SectionsRepo } from '../../src/db/sections-repo.js';
import {
  FOLLOW_MODES,
  type Channel,
  type FetchedPost,
  type MediaSource,
  type PostStatus,
  mediaKey,
} from '../../src/domain/models.js';
import { SecretBox } from '../../src/settings/secret-box.js';
import { SettingsStore } from '../../src/settings/settings-store.js';
import { Rng } from '../support/prop.js';

const url =
  process.env.TEST_DATABASE_URL ?? 'postgres://postgres:test-only@127.0.0.1:54331/tldr_test';
if (!/^\/\w*_test$/.test(new URL(url).pathname))
  throw new Error('TEST_DATABASE_URL must name a database ending in "_test"');

let sql: Sql;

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
  await sql`truncate categories, channels, sections, prompts, posts, post_media, settings restart identity cascade`;
});

describe('differential tests: JS vs Postgres SQL', () => {
  it('mergeText (JS) matches MERGED_TEXT (SQL) across random and edge-case inputs', async () => {
    const channels = new ChannelsRepo(sql);
    const posts = new PostsRepo(sql);
    const ch = await channels.create({
      provider: 'telegram',
      externalId: 'diff-1',
      handle: '@diff',
      title: 'Diff',
      url: 'https://t.me/diff',
      sectionId: null,
    });

    const rng = new Rng(0xd1ff0001);
    const corpus = [
      '',
      'a',
      'ab',
      'bc',
      'abc',
      'xyz',
      'hello world',
      'hello',
      'world',
      'same len1',
      'same len2',
      'line1\n\nline2',
      '🚀 emoji café',
      'café',
    ];
    // JS strings count UTF-16 units, PostgreSQL code points: an emoji is two units, one character.
    const pairs: [string, string, boolean][] = [
      ['ab', '🚀', false],
      ['🚀', 'ab', false],
      ['a🚀', 'abc', false],
      ['abc', '🚀🚀', false],
    ];
    for (let i = 0; i < 60; i++) {
      const a = rng.bool(0.7) ? rng.pick(corpus) : rng.string('abcde \n', 0, 12);
      const b = rng.bool(0.7) ? rng.pick(corpus) : rng.string('abcde \n', 0, 12);
      pairs.push([a, b, rng.bool()]);
    }

    for (const [idx, [first, second, album]] of pairs.entries()) {
      const externalId = album ? `album:d${idx}` : `post:d${idx}`;
      const base: Omit<FetchedPost, 'text'> = {
        externalId,
        publishedAt: new Date('2026-01-01T00:00:00Z'),
        url: `https://t.me/diff/${idx}`,
        links: [],
        media: [],
      };
      const { inserted } = await posts.insertMany(ch.id, [{ ...base, text: first }]);
      await posts.insertMany(ch.id, [{ ...base, text: second }]);
      const stored = (await posts.get(inserted[0]!.id))!;
      const expected = mergeText(first, second, album);
      expect(
        stored.text,
        `mismatch for existing=${JSON.stringify(first)} incoming=${JSON.stringify(second)} album=${album}`,
      ).toBe(expected);
    }
  });

  it('mediaKey (JS) matches MEDIA_KEY (SQL) deduplication equivalence', async () => {
    const channels = new ChannelsRepo(sql);
    const posts = new PostsRepo(sql);
    const ch = await channels.create({
      provider: 'discord',
      externalId: 'diff-media',
      handle: 'diff',
      title: 'Diff',
      url: 'https://discord.com/channels/1/2',
      sectionId: null,
    });

    const rng = new Rng(0xd1ff0002);
    const cases: [MediaSource, MediaSource][] = [
      [
        { kind: 'http', uri: 'https://cdn.test/img.png?ex=1&hm=a' },
        { kind: 'http', uri: 'https://cdn.test/img.png?ex=2&hm=b' },
      ],
      [
        { kind: 'http', uri: 'https://cdn.test/img.png' },
        { kind: 'http', uri: 'https://cdn.test/img.png?a=1?b=2' },
      ],
      [
        { kind: 'http', uri: 'https://cdn.test/a.png?x=1' },
        { kind: 'http', uri: 'https://cdn.test/b.png?x=1' },
      ],
      [
        { kind: 'telegram', uri: 'tg://chat/-1001/1?x=a' },
        { kind: 'telegram', uri: 'tg://chat/-1001/1?x=b' },
      ],
      [
        { kind: 'youtube', uri: 'https://www.youtube.com/watch?v=abc' },
        { kind: 'youtube', uri: 'https://www.youtube.com/watch?v=def' },
      ],
      [
        { kind: 'http', uri: 'https://cdn.test/v.mp4' },
        { kind: 'youtube', uri: 'https://cdn.test/v.mp4' },
      ],
    ];
    for (let i = 0; i < 25; i++) {
      const kind = rng.pick(['http', 'telegram', 'youtube', 'instagram'] as const);
      const base = `https://cdn.test/${rng.pick(['a', 'b'])}`;
      const q1 = rng.bool() ? `?s=${rng.hex(4)}` : '';
      const q2 = rng.bool() ? `?s=${rng.hex(4)}` : '';
      cases.push([
        { kind, uri: `${base}${q1}` },
        { kind, uri: `${base}${q2}` },
      ]);
    }

    for (const [idx, [s1, s2]] of cases.entries()) {
      const ext = `m-${idx}`;
      const make = (source: MediaSource): FetchedPost => ({
        externalId: ext,
        publishedAt: new Date('2026-01-01T00:00:00Z'),
        text: 't',
        url: 'https://u.test',
        links: [],
        media: [{ contentType: 'image', url: source.uri, source }],
      });
      const { inserted } = await posts.insertMany(ch.id, [make(s1)]);
      const second = await posts.insertMany(ch.id, [make(s2)]);
      const stored = (await posts.get(inserted[0]!.id))!;
      const sameByJs = mediaKey(s1) === mediaKey(s2);
      expect(stored.media.length).toBe(sameByJs ? 1 : 2);
      expect(second.changed.length).toBe(sameByJs ? 0 : 1);
    }
  });
});

const stripTimes = (list: Channel[]) =>
  list.map(({ lastCheckedAt: _lc, syncedAt: _sa, autoFollowSince: _af, ...rest }) => rest);

describe('model-based tests: stateful repo invariants against Postgres', () => {
  it('ChannelsRepo batches public avatars and restricts reposts to X', async () => {
    const repo = new ChannelsRepo(sql);
    const create = (provider: string) =>
      repo.create({
        provider,
        externalId: '1',
        handle: provider,
        title: provider,
        url: '',
        sectionId: null,
      });
    const account = await create('x');
    const guild = await create('discord');
    await create('telegram');
    expect(await repo.listWithoutAvatar(['x', 'discord'])).toEqual([account, guild]);
    expect(account.reposts).toBe(false);
    await repo.setOption(account.id, 'reposts', true);
    const photo = 'https://pbs.twimg.com/a.jpg';
    const icon = 'https://cdn.discordapp.com/icons/1/i.png?size=64';
    const save = (avatar: string) => repo.saveAvatars([{ id: account.id, url: avatar }]);
    await save(`/avatars/${'a'.repeat(64)}.jpg`);
    for (const avatar of ['/avatars/a.jpg', '//evil.test/a.jpg', 'https://proxy.internal/photo'])
      await expect(save(avatar)).rejects.toMatchObject({ code: '23514' });
    await repo.saveAvatars([
      { id: account.id, url: photo },
      { id: guild.id, url: icon },
    ]);
    expect(await repo.listWithoutAvatar(['x', 'discord'])).toEqual([]);
    await sql`insert into posts (channel_id, external_id, published_at, url, status) values
      (${account.id}, '1', now(), '', 'done'), (${account.id}, '2', now(), '', 'failed')`;
    await sql`insert into posts (channel_id, external_id, published_at, url, status, queued_at, retry_at,
      claimed_at, claim_token, attempts) values
      (${account.id}, '3', now(), '', 'queued', now(), null, null, 0, 0),
      (${account.id}, '4', now(), '', 'queued', now(), now() + interval '1 minute', null, 1, 1),
      (${account.id}, '5', now(), '', 'running', now(), null, now(), 1, 1)`;
    const activity = { running: 1, queued: 2, retrying: 1 };
    expect(await repo.listWithStats()).toMatchObject([
      { avatarUrl: icon, posts: 0, analyzed: 0, failed: 0, running: 0, queued: 0, retrying: 0 },
      { avatarUrl: null, posts: 0 },
      { avatarUrl: photo, reposts: true, posts: 5, analyzed: 1, failed: 1, ...activity },
    ]);
    expect(
      Object.fromEntries((await repo.activityAll()).map(({ channelId, ...a }) => [channelId, a])),
    ).toEqual({
      [guild.id]: { running: 0, queued: 0, retrying: 0 },
      [account.id]: activity,
      ...Object.fromEntries(
        (await repo.list())
          .filter((c) => c.id !== guild.id && c.id !== account.id)
          .map((c) => [c.id, { running: 0, queued: 0, retrying: 0 }]),
      ),
    });
    await expect(repo.setOption(guild.id, 'reposts', true)).rejects.toMatchObject({
      code: '23514',
    });
    await expect(
      repo.saveAvatars([{ id: guild.id, url: 'https://proxy.internal/photo' }]),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('ChannelsRepo in-memory followed cache always matches direct Postgres truth', async () => {
    const sections = new SectionsRepo(sql);
    await sections.create('S1');
    await sections.create('S2');
    const secIds = (await sections.list()).map((s) => s.id);

    // Long TTL guarantees listFollowed() relies on write-through cache maintenance.
    const repo = new ChannelsRepo(sql, { followedTtlMs: 60 * 60_000 });
    const rng = new Rng(0xcac4e001);
    const ids: number[] = [];
    const xChannels = new Set<number>();
    let seq = 0;

    // Warm the cache initially.
    await repo.listFollowed();

    for (let step = 0; step < 80; step++) {
      const op =
        ids.length === 0
          ? 'create'
          : rng.pick([
              'create',
              'follow',
              'identity',
              'section',
              'option',
              'mediaProvider',
              'transcription',
              'cursor',
              'markChecked',
              'markSynced',
              'markCheckedMany',
              'delete',
            ] as const);

      if (op === 'create' && ids.length < 8) {
        seq++;
        const ch = await repo.create({
          provider: rng.pick(['telegram', 'youtube', 'x', 'discord', 'instagram']),
          externalId: `ext-${seq}`,
          handle: `@h${seq}`,
          title: `Ch ${seq}`,
          url: `https://example.test/${seq}`,
          sectionId: rng.bool() ? rng.pick(secIds) : null,
        });
        ids.push(ch.id);
        if (ch.provider === 'x') xChannels.add(ch.id);
      } else if (ids.length > 0) {
        const id = rng.pick(ids);
        switch (op) {
          case 'follow':
            await repo.setFollowMode(id, rng.pick([...FOLLOW_MODES]));
            break;
          case 'identity':
            await repo.setIdentity(id, {
              handle: `@h${step}`,
              title: `T ${step}`,
              url: `https://example.test/${step}`,
            });
            break;
          case 'section':
            await repo.setSection(id, rng.bool() ? rng.pick(secIds) : null);
            break;
          case 'option':
            if (xChannels.has(id)) await repo.setOption(id, 'reposts', rng.bool());
            break;
          case 'mediaProvider':
            await repo.setMediaProvider(
              id,
              rng.pick([null, 'codex', 'claude-code', 'google-gemini']),
            );
            break;
          case 'transcription':
            await repo.setTranscription(id, rng.pick(['auto', 'codex', null] as const));
            break;
          case 'cursor':
            await repo.setHistoryCursor(id, rng.bool() ? `cur-${step}` : null);
            break;
          case 'markChecked':
            await repo.markChecked(id, rng.bool() ? `err-${step}` : null);
            break;
          case 'markSynced':
            await repo.markSynced(
              id,
              rng.bool() ? `m-${step}` : null,
              rng.bool(0.3) ? 'warn' : null,
            );
            break;
          case 'markCheckedMany':
            await repo.markCheckedMany(ids.filter(() => rng.bool()));
            break;
          case 'delete':
            await repo.delete(id);
            ids.splice(ids.indexOf(id), 1);
            break;
          default:
            break;
        }
      }

      const cached = await repo.listFollowed();
      const truth = await sql<Channel[]>`select * from channels where auto_follow order by id`;
      // Compare all fields except minor client-vs-DB `now()` timestamp drift.
      expect(stripTimes(cached), `cache diverged at step ${step} (${op})`).toEqual(
        stripTimes(truth),
      );
    }
  });

  it('PostsRepo queue state machine matches reference model under random commands & zombie tokens', async () => {
    const channels = new ChannelsRepo(sql);
    const posts = new PostsRepo(sql);
    const ch = await channels.create({
      provider: 'x',
      externalId: 'mb-1',
      handle: '@mb',
      title: 'MB',
      url: 'https://x.com/mb',
      sectionId: null,
    });
    await sql`update channels set auto_follow = true, auto_follow_since = now() - interval '1 day' where id = ${ch.id}`;

    const [created] = (
      await posts.insertMany(ch.id, [
        {
          externalId: 'p1',
          publishedAt: new Date(),
          text: 'v1',
          url: 'https://x.com/mb/1',
          links: [],
          media: [],
        },
      ])
    ).inserted;
    const postId = created!.id;

    // Reference model state.
    const model = {
      status: 'new' as PostStatus,
      attempts: 0,
      claimToken: 0,
      contentChanged: false,
      retryPending: false,
      forceFresh: false,
      version: 1,
      summary: null as string | null,
    };
    const seenTokens: number[] = [];
    const rng = new Rng(0x57a7e001);
    const MAX_ATTEMPTS = 4;

    for (let step = 0; step < 80; step++) {
      const action = rng.pick([
        'grow',
        'queueFollowed',
        'enqueue',
        'claim',
        'completeCurrent',
        'completeZombie',
        'failCurrent',
        'failZombie',
        'retryLaterCurrent',
        'holdCurrent',
        'requeueStale',
      ] as const);

      if (action === 'grow') {
        model.version++;
        await posts.insertMany(ch.id, [
          {
            externalId: 'p1',
            publishedAt: new Date(),
            text: `v1 ${'x'.repeat(model.version * 3)}`,
            url: 'https://x.com/mb/1',
            links: [],
            media: [],
          },
        ]);
        model.contentChanged = true;
      } else if (action === 'queueFollowed') {
        const queued = await posts.queueFollowed(ch.id);
        const shouldQueue =
          model.status === 'new' ||
          (model.contentChanged && model.status !== 'queued' && model.status !== 'running');
        expect(queued).toBe(shouldQueue ? 1 : 0);
        if (shouldQueue) {
          model.status = 'queued';
          model.attempts = 0;
          model.retryPending = false;
          model.forceFresh = false;
        }
      } else if (action === 'enqueue') {
        await posts.enqueue(postId);
        const canEnqueue =
          (model.status !== 'queued' && model.status !== 'running') ||
          (model.status === 'queued' && model.retryPending);
        if (canEnqueue) {
          // Hurrying a held-back retry keeps its run forced.
          model.forceFresh =
            model.status === 'done' || (model.status === 'queued' && model.forceFresh);
          model.status = 'queued';
          model.attempts = 0;
          model.retryPending = false;
        }
      } else if (action === 'claim') {
        const claim = await posts.claimNext();
        if (model.status === 'queued' && !model.retryPending) {
          model.status = 'running';
          model.attempts++;
          model.claimToken++;
          model.contentChanged = false;
          seenTokens.push(model.claimToken);
          expect(claim).toMatchObject({ id: postId, claimToken: model.claimToken });
        } else {
          expect(claim).toBeNull();
        }
      } else if (action === 'completeCurrent') {
        const sum = `sum-${step}`;
        await posts.complete(postId, sum, [], null, model.claimToken);
        if (model.status === 'running' && model.claimToken > 0) {
          model.summary = sum;
          model.retryPending = false;
          if (model.contentChanged) {
            model.status = 'queued';
            model.attempts = 0;
            model.forceFresh = false;
          } else {
            model.status = 'done';
          }
        }
      } else if (action === 'completeZombie' && seenTokens.length > 1) {
        const zombieToken = seenTokens[0]!;
        if (zombieToken !== model.claimToken) {
          await posts.complete(postId, 'ZOMBIE', [], null, zombieToken);
          // Model must NOT change!
        }
      } else if (action === 'failCurrent') {
        await posts.fail(postId, 'err', model.claimToken);
        if (model.status === 'running' && model.claimToken > 0) {
          model.status = 'failed';
          model.retryPending = false;
        }
      } else if (action === 'failZombie' && seenTokens.length > 1) {
        const zombieToken = seenTokens[0]!;
        if (zombieToken !== model.claimToken) {
          await posts.fail(postId, 'ZOMBIE ERR', zombieToken);
        }
      } else if (action === 'retryLaterCurrent') {
        await posts.retryLater(postId, '503', 60_000, model.claimToken);
        if (model.status === 'running' && model.claimToken > 0) {
          model.status = 'queued';
          model.retryPending = true;
        }
      } else if (action === 'holdCurrent') {
        await posts.hold(postId, 'live', 60_000, model.claimToken);
        if (model.status === 'running' && model.claimToken > 0) {
          model.status = 'queued';
          model.attempts = 0;
          model.retryPending = true;
        }
      } else if (action === 'requeueStale') {
        await sql`update posts set claimed_at = now() - interval '1 hour' where id = ${postId} and status = 'running'`;
        const recovered = await posts.requeueStale(60_000, [], MAX_ATTEMPTS);
        if (model.status === 'running') {
          expect(recovered).toBe(1);
          model.status = model.attempts >= MAX_ATTEMPTS ? 'failed' : 'queued';
        } else {
          expect(recovered).toBe(0);
        }
      }

      const actual = (await posts.get(postId))!;
      expect(
        {
          status: actual.status,
          attempts: actual.attempts,
          claimToken: actual.claimToken,
          forceFresh: actual.forceFresh,
          summary: actual.summary,
        },
        `diverged at step ${step} (${action})`,
      ).toEqual({
        status: model.status,
        attempts: model.attempts,
        claimToken: model.claimToken,
        forceFresh: model.forceFresh,
        summary: model.summary,
      });
    }
  });
});

describe('repository integration: Categories, Sections, Prompts, Settings, Migrations', () => {
  it('CategoriesRepo renames and deletes propagate atomically to posts.categories', async () => {
    const categories = new CategoriesRepo(sql);
    const channels = new ChannelsRepo(sql);
    const posts = new PostsRepo(sql);
    await categories.create('OldName', 'desc');
    const [cat] = await categories.list();
    const ch = await channels.create({
      provider: 'x',
      externalId: 'cat-1',
      handle: '@c',
      title: 'C',
      url: 'https://x.com/c',
      sectionId: null,
    });
    const [p] = (
      await posts.insertMany(ch.id, [
        { externalId: '1', publishedAt: new Date(), text: 'hi', url: 'u', links: [], media: [] },
      ])
    ).inserted;
    await categories.create('Other', '');
    const other = (await categories.list()).find((c) => c.name === 'Other')!;
    await posts.enqueue(p!.id);
    const claim = (await posts.claimNext())!;
    await posts.complete(p!.id, 's', [cat!.id, other.id], null, claim.claimToken);

    await categories.update(cat!.id, 'NewName', 'updated');
    expect((await posts.get(p!.id))?.categories).toEqual(['NewName', 'Other']);

    await categories.delete(cat!.id);
    expect((await posts.get(p!.id))?.categories).toEqual(['Other']);
    expect((await categories.list()).map((c) => c.name)).toEqual(['Other']);
  });

  it('SectionsRepo reorders via move() and delete unsections channels', async () => {
    const sections = new SectionsRepo(sql);
    const channels = new ChannelsRepo(sql);
    for (const name of ['A', 'B', 'C']) await sections.create(name);
    const [a, b, c] = await sections.list();

    await sections.move(c!.id, a!.id);
    expect((await sections.list()).map((s) => s.name)).toEqual(['C', 'A', 'B']);

    await sections.move(c!.id, null);
    expect((await sections.list()).map((s) => s.name)).toEqual(['A', 'B', 'C']);

    await sections.rename(b!.id, 'B2');
    const ch = await channels.create({
      provider: 'x',
      externalId: 'sec-1',
      handle: '@s',
      title: 'S',
      url: 'https://x.com/s',
      sectionId: b!.id,
    });
    await sections.delete(b!.id);
    expect((await channels.get(ch.id))?.sectionId).toBeNull();
  });

  it('PromptsRepo upserts global (null channel_id) and channel prompts without duplicates', async () => {
    const prompts = new PromptsRepo(sql);
    const channels = new ChannelsRepo(sql);
    const ch = await channels.create({
      provider: 'x',
      externalId: 'pr-1',
      handle: '@p',
      title: 'P',
      url: 'https://x.com/p',
      sectionId: null,
    });
    await prompts.upsert({
      channelId: null,
      contentType: 'text',
      prompt: 'v1',
      provider: 'openai',
      model: 'm1',
    });
    await prompts.upsert({
      channelId: null,
      contentType: 'text',
      prompt: 'v2',
      provider: 'openai',
      model: 'm2',
    });
    await prompts.upsert({
      channelId: ch.id,
      contentType: 'text',
      prompt: 'ch-v1',
      provider: 'anthropic',
      model: 'claude',
    });
    expect(await prompts.list(null)).toHaveLength(1);
    expect((await prompts.list(null))[0]).toMatchObject({ prompt: 'v2', model: 'm2' });
    expect((await prompts.list(ch.id))[0]).toMatchObject({
      prompt: 'ch-v1',
      provider: 'anthropic',
    });

    await prompts.delete(null, 'text');
    expect(await prompts.list(null)).toEqual([]);
    expect(await prompts.list(ch.id)).toHaveLength(1);
  });

  it('scopes prompt uniqueness, foreign keys and resets to a channel and topic', async () => {
    const prompts = new PromptsRepo(sql);
    const channels = new ChannelsRepo(sql);
    const create = (externalId: string) =>
      channels.create({
        provider: 'telegram',
        externalId,
        handle: externalId,
        title: externalId,
        url: 'https://t.me/' + externalId,
        sectionId: null,
      });
    const a = await create('a');
    const b = await create('b');
    await sql`insert into channel_topics(channel_id,topic_id,title,visible)
      values (${a.id},1,'General',true),(${b.id},1,'General',true),(${b.id},2,'Other',true)`;
    const input = {
      channelId: a.id,
      contentType: 'video' as const,
      provider: 'all',
      model: null,
      prompt: 'default',
    };
    await prompts.upsert(input);
    await prompts.upsert({ ...input, topicId: 1, prompt: 'old' });
    await prompts.upsert({ ...input, topicId: 1, prompt: 'new' });
    await prompts.upsert({ ...input, channelId: b.id, topicId: 1, prompt: 'other' });
    expect(await prompts.list(a.id, 1)).toMatchObject([{ prompt: 'new' }]);
    await expect(prompts.upsert({ ...input, topicId: 2 })).rejects.toMatchObject({ code: '23503' });
    await expect(prompts.upsert({ ...input, channelId: null, topicId: 1 })).rejects.toMatchObject({
      code: '23514',
    });
    await prompts.delete(a.id, 'video', 1);
    expect(await prompts.list(a.id, 1)).toEqual([]);
    expect(await prompts.list(a.id)).toMatchObject([{ prompt: 'default' }]);
    expect(await prompts.list(b.id, 1)).toMatchObject([{ prompt: 'other' }]);
    await prompts.delete(b.id, 'video');
    expect(await prompts.list(b.id, 1)).toHaveLength(1);
  });

  it('SettingsStore encrypts at rest and coalesces concurrent cold loads into one SQL query', async () => {
    const box = new SecretBox('db-test-secret');
    let queryCount = 0;
    const countedSql = postgres(url, {
      prepare: false,
      debug() {
        queryCount++;
      },
    });
    onTestFinished(() => countedSql.end());
    const store = new SettingsStore(countedSql, box, { media_provider: 'codex' });
    await store.set('api_token', 'tok-123');
    await store.set('telegram_proxy_url', 'https://tg.test');

    // Stored value in DB must be encrypted, never plaintext.
    const [raw] = await sql<
      { value: string }[]
    >`select value from settings where key = 'api_token'`;
    expect(raw!.value).toMatch(/^v1\./);
    expect(raw!.value).not.toContain('tok-123');

    // Cold cache: concurrent reads must coalesce into a single DB round trip (Neon!).
    const freshStore = new SettingsStore(countedSql, box, { media_provider: 'codex' });
    queryCount = 0;
    const values = await Promise.all([
      freshStore.get('api_token'),
      freshStore.get('telegram_proxy_url'),
      freshStore.get('media_provider'),
      freshStore.isStored('api_token'),
      freshStore.isStored('media_provider'),
      freshStore.get('api_token'),
      freshStore.get('discord_bot_token'),
    ]);
    expect(queryCount).toBe(1);
    expect(values).toEqual(['tok-123', 'https://tg.test', 'codex', true, false, 'tok-123', null]);

    await freshStore.clear('api_token');
    expect(await freshStore.get('api_token')).toBeNull();
  });

  it('migrate() is idempotent on an already migrated database', async () => {
    expect(await migrate(sql)).toEqual([]);
  });
});
