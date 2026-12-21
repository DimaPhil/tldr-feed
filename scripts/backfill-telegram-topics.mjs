// After migration 029 and proxy upgrade:
// docker compose exec -T app node --input-type=module < scripts/backfill-telegram-topics.mjs
import { loadConfig } from './dist/config.js';
import { createContainer } from './dist/container.js';
import { createSql, database } from './dist/db/client.js';
import { storeTopics } from './dist/db/channel-topics.js';
import { SecretBox, loadSecretKey } from './dist/settings/secret-box.js';

const config = loadConfig();
const sql = createSql(config.DATABASE_URL);
try {
  const box = new SecretBox(await loadSecretKey(config.APP_SECRET_KEY, config.DATA_DIR));
  const provider = createContainer(sql, box, config).sources.get('telegram');
  const chats = await sql`
  select c.id,c.external_id,c.url,c.handle,
   array_agg(p.external_id) filter(where p.id is not null) as ids,
   min(substring(p.url from '/([0-9]+)$')::bigint) as oldest,
   max(substring(p.url from '/([0-9]+)$')::bigint) as newest
  from channels c left join posts p on p.channel_id=c.id and p.topic_id is null
  where c.provider='telegram' group by c.id`;
  const stats = { chats: chats.length, forums: 0, matched: 0, unavailable: 0, failedChats: 0 };
  for (const chat of chats) {
    try {
      let topics = await provider.topics(chat.externalId);
      if (!topics) continue;
      stats.forums++;
      const missing = new Set(chat.ids);
      const matches = [];
      // An album URL points at its first message. Include its later siblings.
      let cursor = chat.newest ? String(Number(chat.newest) + 11) : null;
      while (missing.size) {
        const page = await provider.fetchPage(chat, cursor, 20);
        topics = page.topics ?? topics;
        for (const post of page.posts) {
          if (post.topicId && missing.delete(post.externalId))
            matches.push({ externalId: post.externalId, topicId: post.topicId });
        }
        if (matches.length >= 500) {
          await database(sql)
            .transaction()
            .execute((tx) => storeTopics(tx, chat.id, topics, matches));
          stats.matched += matches.length;
          matches.length = 0;
        }
        if (!page.nextCursor || Number(page.nextCursor) <= Number(chat.oldest)) break;
        if (cursor && Number(page.nextCursor) >= Number(cursor))
          throw new Error('History cursor did not advance');
        cursor = page.nextCursor;
      }
      await database(sql)
        .transaction()
        .execute((tx) => storeTopics(tx, chat.id, topics, matches));
      stats.matched += matches.length;
      stats.unavailable += missing.size;
    } catch (error) {
      // Stop globally on authentication, rate limits and provider failures.
      if (error.status !== 400 && error.status !== 404) throw error;
      stats.failedChats++;
    }
  }
  console.log(stats);
  if (stats.unavailable || stats.failedChats) process.exitCode = 1;
} catch (error) {
  console.error({ failed: error.name, status: error.status });
  process.exitCode = 1;
} finally {
  await sql.end();
}
