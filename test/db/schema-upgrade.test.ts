import { copyFile, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createSql, type Sql } from '../../src/db/client.js';
import { migrate, MIGRATIONS_DIR } from '../../src/db/migrate.js';

const url =
  process.env.TEST_DATABASE_URL ?? 'postgres://postgres:test-only@127.0.0.1:54331/tldr_test';

/** A fresh schema migrated up to (not including) `until`, and a directory to add later files to. */
async function upgradeFixture(until: string, run: (sql: Sql, dir: string) => Promise<void>) {
  const target = new URL(url);
  if (
    !['localhost', '127.0.0.1'].includes(target.hostname) ||
    !/^\/\w+_test$/.test(target.pathname) ||
    target.search
  )
    throw new Error('Expected a local test database');
  const sql = createSql(url, { max: 1 });
  const dir = await mkdtemp(join(tmpdir(), 'tldr-upgrade-'));
  try {
    await addMigrations(dir, '', until);
    await sql`drop schema public cascade`;
    await sql`create schema public`;
    await migrate(sql, dir);
    await run(sql, dir);
  } finally {
    await sql.end();
    await rm(dir, { recursive: true });
  }
}

/** Copies the migrations named in [from, until) into `dir`. */
async function addMigrations(dir: string, from: string, until: string) {
  for (const file of await readdir(MIGRATIONS_DIR)) {
    if (file.endsWith('.sql') && file >= from && file < until)
      await copyFile(join(MIGRATIONS_DIR, file), join(dir, file));
  }
}

it('upgrades populated 014 and 017 databases without losing queued work or documents', async () => {
  const sql = createSql(url, { max: 1 });
  const dir = await mkdtemp(join(tmpdir(), 'tldr-014-'));
  try {
    for (const file of await readdir(MIGRATIONS_DIR)) {
      if (file.endsWith('.sql') && file < '015')
        await copyFile(join(MIGRATIONS_DIR, file), join(dir, file));
    }
    await sql`drop schema public cascade`;
    await sql`create schema public`;
    expect(await migrate(sql, dir)).toHaveLength(14);
    await sql`insert into channels(provider,external_id,handle,title,url,options)
      values ('x','1','one','One','https://example.org','{"reposts":true}')`;
    await sql`insert into channel_avatars values (1,'image/png','cache')`;
    await sql`insert into posts(channel_id,external_id,published_at,url,status,queued_at,claim_token,article)
      values (1,'one',now(),'https://example.org/1','queued',now(),7,'{}')`;
    await sql`insert into post_media(post_id,position,content_type,url,source_kind,source_uri)
      values (1,0,'image','https://example.org/img','http','https://example.org/img')`;
    await sql`insert into prompts(content_type,prompt,provider) values ('text','test','custom')`;
    await expect(migrate(sql)).rejects.toMatchObject({ constraint_name: 'posts_article_shape' });
    expect(await sql`select octet_length(data) as bytes from channel_avatars`).toEqual([
      { bytes: 5 },
    ]);
    await sql`update posts set article = null`;
    await sql`update channels set options = '{"unknown":true}'`;
    await expect(migrate(sql)).rejects.toThrow('Unsupported channel options');
    await sql`update channels set options = '{"reposts":true}'`;
    for (const file of await readdir(MIGRATIONS_DIR)) {
      if (file.endsWith('.sql') && file >= '015' && file < '018')
        await copyFile(join(MIGRATIONS_DIR, file), join(dir, file));
    }
    expect(await migrate(sql, dir)).toHaveLength(3);
    const metadata = {
      title: 'A chart',
      dek: 'Reading the axes',
      audience: 'Beginners',
      language: 'en',
      categories: ['Science', 'Charts'],
    };
    const figure = { frameId: 'a'.repeat(64), atMs: 1250, caption: 'Axes', alt: 'A line chart' };
    const intro = { heading: 'Overview', atMs: 0, paragraphs: ['Start here.', 'Next, look up.'] };
    const detail = { heading: 'Axes', atMs: 1000, paragraphs: ['Read the scale.'] };
    const takeaways = [
      { label: 'Scale', text: 'Check units.', atMs: 1000 },
      { label: 'Context', text: 'Read the title.', atMs: 0 },
    ];
    const article = { ...metadata, sections: [intro, { ...detail, figure }], takeaways };
    const segments = [
      { startMs: 1000, endMs: 2000, text: 'Scale', speaker: 'Host' },
      { startMs: 0, endMs: 900, text: 'Welcome' },
    ];
    await sql`insert into posts(channel_id,external_id,published_at,url,status,article)
      values (1,'two',now(),'https://example.org/2','done',${JSON.stringify(article)}::text::jsonb)`;
    await sql`insert into post_frames(post_id,position,frame_id,at_ms,width,height)
      values (2,0,${figure.frameId},1250,640,360)`;
    await sql`insert into post_transcripts(post_id,segments,duration_ms,language,writer,writer_model,engine)
      values (2,${JSON.stringify(segments)}::text::jsonb,2000,'en','writer','model','engine')`;
    await addMigrations(dir, '018', '019');
    expect(await migrate(sql, dir)).toEqual(['018_relational_articles.sql']);
    expect(await migrate(sql, dir)).toEqual([]);
    expect(
      await sql`select post_id,title,dek,audience,language,categories from post_articles`,
    ).toEqual([{ postId: 2, ...metadata }]);
    expect(
      await sql`select post_id,position,heading,at_ms,paragraphs,frame_id,figure_at_ms,caption,alt
      from post_article_sections order by position`,
    ).toEqual([
      {
        postId: 2,
        position: 0,
        ...intro,
        frameId: null,
        figureAtMs: null,
        caption: null,
        alt: null,
      },
      {
        postId: 2,
        position: 1,
        ...detail,
        frameId: figure.frameId,
        figureAtMs: figure.atMs,
        caption: figure.caption,
        alt: figure.alt,
      },
    ]);
    expect(
      await sql`select post_id,position,label,text,at_ms from post_article_takeaways order by position`,
    ).toEqual(takeaways.map((item, position) => ({ postId: 2, position, ...item })));
    expect(
      await sql`select post_id,position,start_ms,end_ms,text,speaker from post_transcript_segments order by position`,
    ).toEqual(
      segments.map((item, position) => ({
        postId: 2,
        position,
        ...item,
        speaker: item.speaker ?? null,
      })),
    );
    expect(
      await sql`select reposts,avatar_url,status,claim_token,source_kind,post_media.content_type,prompts.provider
      from posts join channels on channels.id=posts.channel_id join post_media on post_id=posts.id cross join prompts`,
    ).toEqual([
      {
        reposts: true,
        avatarUrl: null,
        status: 'queued',
        claimToken: 7,
        sourceKind: 'http',
        contentType: 'image',
        provider: 'custom',
      },
    ]);
    await expect(sql`update posts set attempts=-1`).rejects.toMatchObject({ code: '23514' });
    await expect(sql`update posts set links=array[null]::text[]`).rejects.toMatchObject({
      code: '23514',
    });
    await expect(sql`update post_media set source_kind='invalid'`).rejects.toMatchObject({
      code: '22P02',
    });
  } finally {
    await sql.end();
    await rm(dir, { recursive: true });
  }
});

it('aborts 018 on duplicate frame ids or figures without a frame, leaving the documents', async () => {
  await upgradeFixture('018', async (sql, dir) => {
    await addMigrations(dir, '018', '019');
    await sql`insert into channels(provider,external_id,handle,title,url) values ('youtube','1','h','T','u')`;
    const figure = { frameId: 'a'.repeat(64), atMs: 1, caption: 'C', alt: 'A' };
    const article = {
      title: 'T',
      dek: '',
      audience: '',
      language: 'en',
      categories: [],
      takeaways: [],
      sections: [{ heading: 'H', atMs: 0, paragraphs: [], figure }],
    };
    await sql`insert into posts(channel_id,external_id,published_at,url,status,article)
      values (1,'v',now(),'u','done',${JSON.stringify(article)}::text::jsonb)`;
    // The figure's frame is missing.
    await expect(migrate(sql, dir)).rejects.toMatchObject({ code: '23503' });
    await sql`insert into post_frames(post_id,position,frame_id,at_ms,width,height)
      values (1,0,${figure.frameId},1,640,360), (1,1,${figure.frameId},2,640,360)`;
    await expect(migrate(sql, dir)).rejects.toMatchObject({ code: '23505' });
    expect(await sql`select count(*)::int as n from posts where article is not null`).toEqual([
      { n: 1 },
    ]);
    await sql`delete from post_frames where position = 1`;
    expect(await migrate(sql, dir)).toEqual(['018_relational_articles.sql']);
  });
});

it('upgrades a populated 018 database to 019: refuses ambiguous data, normalizes stale fields', async () => {
  await upgradeFixture('019', async (sql) => {
    await sql`insert into categories(name) values ('AI'), ('ai'), (' Padded'), ('A,B')`;
    await sql`insert into channels(provider,external_id,handle,title,url,auto_follow,auto_follow_since,history_exhausted,history_cursor)
      values ('x','1','h','T','u',true,null,false,null),
             ('mastodon',' ','h','T','u',false,now(),true,'cursor')`;
    await sql`insert into prompts(content_type,prompt,provider,model)
      values ('text',' ','all',null), ('video','Describe','codex','gpt'), ('image','Look','all','')`;
    await sql`insert into posts(channel_id,external_id,published_at,url,status,error,claimed_at,retry_at,categories)
      values (1,'done',now(),'u','done','stale',now(),now(),'{AI}')`;
    await sql`insert into posts(channel_id,external_id,published_at,url,status,claimed_at,claim_token,attempts)
      values (1,'lost',now(),'u','running',null,0,0)`;
    await sql`insert into posts(channel_id,external_id,published_at,url,status,queued_at)
      values (1,'queued',now(),'u','queued',null)`;
    await sql`insert into post_media(post_id,position,content_type,url,source_kind,source_uri,analysis,error)
      values (1,0,'image','u','http','https://cdn.test/a.png?sig=1',null,null),
             (1,1,'image','u','http','https://cdn.test/a.png?sig=2','kept',null),
             (1,2,'video','u','youtube','https://cdn.test/a.png',null,null),
             (1,3,'image','u','http','https://cdn.test/b.png','both','error')`;
    await sql`insert into post_frames(post_id,position,frame_id,at_ms,width,height)
      values (2,0,${'b'.repeat(64)},0,1,1)`;
    await sql`insert into post_transcripts(post_id,duration_ms,writer,writer_model,engine)
      values (2,0,'w','m','e')`;

    const failure = migrate(sql);
    await expect(failure).rejects.toThrow(/^Migration 019 preflight failed: /);
    const message = await failure.catch((error: Error) => error.message);
    for (const problem of [
      '2 blank, padded or comma category names',
      '1 case-insensitive duplicate category names',
      '1 media items with both analysis and error',
      '1 frames without an article',
      '1 transcripts without segment 0',
      '1 followed channels without a start time',
      '1 exhausted channels with a history cursor',
      '1 channels with a blank external id',
      '1 channels of an unsupported provider',
      '1 blank prompts',
      '1 text prompts without a provider or with a blank model',
    ])
      expect(message).toContain(problem);
    expect(
      await sql`select count(*)::int as n from schema_migrations where name like '019%'`,
    ).toEqual([{ n: 0 }]);

    await sql`delete from categories where name <> 'AI'`;
    await sql`update channels set auto_follow_since = now() where provider = 'x'`;
    await sql`update channels set provider = 'discord', external_id = '2', history_cursor = null where id = 2`;
    await sql`update prompts set prompt = 'Summarize', provider = 'openai' where content_type = 'text'`;
    await sql`update post_media set error = null where position = 3`;
    await sql`delete from post_frames`;
    await sql`delete from post_transcripts`;
    // 019 runs first; later migrations follow in the same transaction.
    expect((await migrate(sql))[0]).toBe('019_integrity.sql');

    expect(
      await sql`select external_id, status, error, claimed_at, retry_at, categories, queued_at is not null as queued
        from posts order by id`,
    ).toEqual([
      {
        externalId: 'done',
        status: 'done',
        error: null,
        claimedAt: null,
        retryAt: null,
        categories: ['AI'],
        queued: false,
      },
      {
        externalId: 'lost',
        status: 'queued',
        error: null,
        claimedAt: null,
        retryAt: null,
        categories: [],
        queued: true,
      },
      {
        externalId: 'queued',
        status: 'queued',
        error: null,
        claimedAt: null,
        retryAt: null,
        categories: [],
        queued: true,
      },
    ]);
    // Duplicates of a media item keep the analyzed row; another source kind is another item.
    expect(
      await sql`select position, source_kind, analysis from post_media order by position`,
    ).toEqual([
      { position: 1, sourceKind: 'http', analysis: 'kept' },
      { position: 2, sourceKind: 'youtube', analysis: null },
      { position: 3, sourceKind: 'http', analysis: 'both' },
    ]);
    expect(await sql`select provider, model from prompts order by id`).toEqual([
      { provider: 'codex', model: null },
      { provider: 'all', model: null },
      { provider: 'all', model: null },
    ]);
    expect(await sql`select auto_follow_since from channels where id = 2`).toEqual([
      { autoFollowSince: null },
    ]);

    for (const statement of [
      sql`update posts set retry_at = now() where external_id = 'done'`,
      sql`update posts set error = 'x' where external_id = 'done'`,
      sql`update posts set status = 'running' where external_id = 'queued'`,
      sql`update posts set claimed_at = now() where external_id = 'queued'`,
      sql`update posts set queued_at = null where external_id = 'queued'`,
      sql`update post_media set error = 'x' where position = 1`,
      sql`insert into categories(name) values ('Comma,name')`,
      sql`update channels set auto_follow = false where id = 1`,
      sql`update channels set history_cursor = 'c', history_exhausted = true where id = 1`,
      sql`update channels set provider = 'mastodon' where id = 1`,
      sql`update prompts set provider = 'codex' where content_type = 'video'`,
      sql`update prompts set provider = 'all' where content_type = 'text'`,
    ])
      await expect(statement).rejects.toMatchObject({ code: '23514' });
    for (const statement of [
      sql`insert into categories(name) values ('ai')`,
      sql`insert into post_media(post_id,position,content_type,url,source_kind,source_uri)
        values (1,9,'image','u','http','https://cdn.test/a.png?sig=3')`,
    ])
      await expect(statement).rejects.toMatchObject({ code: '23505' });
  });
});

it('moves text prompts to subscription agents and deletes the LLM API keys in 024', async () => {
  await upgradeFixture('024', async (sql, dir) => {
    await sql`insert into channels(provider,external_id,handle,title,url)
      values ('x','1','h','T','u'), ('x','2','h','T','u'), ('x','3','h','T','u')`;
    await sql`insert into prompts(channel_id,content_type,prompt,provider,model)
      values (null,'text','Sum','anthropic','claude-sonnet-5-5'), (1,'text','Sum','openai','gpt-x'),
             (2,'text','Sum','gemini','gemini-pro'), (3,'text','Sum','codex','gpt-y'),
             (null,'video','Look','all',null)`;
    await sql`insert into settings(key,value)
      values ('anthropic_api_key','v1.x'), ('openai_base_url','https://api.test'), ('api_token','v1.y')`;
    await addMigrations(dir, '024', '025');
    expect(await migrate(sql, dir)).toEqual(['024_subscription_agents.sql']);
    expect(
      await sql`select channel_id, provider, model from prompts order by channel_id nulls first, content_type`,
    ).toEqual([
      { channelId: null, provider: 'claude-code', model: 'claude-sonnet-5-5' },
      { channelId: null, provider: 'all', model: null },
      { channelId: 1, provider: 'codex', model: 'gpt-x' },
      { channelId: 2, provider: 'claude-code', model: 'sonnet' },
      { channelId: 3, provider: 'codex', model: 'gpt-y' },
    ]);
    expect(await sql`select key from settings order by key`).toEqual([{ key: 'api_token' }]);
  });
});

it('makes a default channel transcription follow the global setting in 026', async () => {
  await upgradeFixture('026', async (sql, dir) => {
    await sql`insert into channels(provider,external_id,handle,title,url)
      values ('youtube','1','h','T','u'), ('youtube','2','h','T','u')`;
    await sql`update channels set transcription = 'codex' where external_id = '2'`;
    await addMigrations(dir, '026', '027');
    expect(await migrate(sql, dir)).toEqual(['026_global_transcription.sql']);
    expect(await sql`select external_id, transcription from channels order by external_id`).toEqual(
      [
        { externalId: '1', transcription: null },
        { externalId: '2', transcription: 'codex' },
      ],
    );
    await sql`insert into channels(provider,external_id,handle,title,url) values ('x','3','h','T','u')`;
    expect(await sql`select transcription from channels where external_id = '3'`).toEqual([
      { transcription: null },
    ]);
  });
});
