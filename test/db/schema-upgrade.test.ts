import { copyFile, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createSql } from '../../src/db/client.js';
import { migrate, MIGRATIONS_DIR } from '../../src/db/migrate.js';

it('upgrades populated 014 and 017 databases without losing queued work or documents', async () => {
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
    expect(await migrate(sql)).toContainEqual(expect.stringMatching(/^018/));
    expect(await migrate(sql)).toEqual([]);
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
