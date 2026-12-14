import { copyFile, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createSql } from '../../src/db/client.js';
import { migrate, MIGRATIONS_DIR } from '../../src/db/migrate.js';

it('upgrades a populated 014 database atomically, without resetting queued work', async () => {
  const url =
    process.env.TEST_DATABASE_URL ?? 'postgres://postgres:test-only@127.0.0.1:54331/tldr_test';
  const target = new URL(url);
  if (
    !['localhost', '127.0.0.1'].includes(target.hostname) ||
    !/^\/\w+_test$/.test(target.pathname) ||
    target.search
  )
    throw new Error('Expected a local test database');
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
    await migrate(sql);
    expect(await migrate(sql)).toEqual([]);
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
