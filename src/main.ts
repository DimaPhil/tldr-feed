import { serve } from '@hono/node-server';
import { loadConfig } from './config.js';
import { createContainer } from './container.js';
import { createSql } from './db/client.js';
import { migrate } from './db/migrate.js';
import { SecretBox, loadSecretKey } from './settings/secret-box.js';
import { createApp } from './web/app.js';

const config = loadConfig();
await runMigrations(config.DATABASE_URL_UNPOOLED ?? config.DATABASE_URL);
const sql = createSql(config.DATABASE_URL);

const box = new SecretBox(await loadSecretKey(config.APP_SECRET_KEY, config.DATA_DIR));
const container = createContainer(sql, box, config);

container.queue.start();
container.monitor.start();
void container.avatars.backfill();

const server = serve({ fetch: createApp(container).fetch, port: config.PORT }, (info) =>
  console.info(`tldr-feed listening on :${info.port}`),
);

async function runMigrations(url: string) {
  const direct = createSql(url, { max: 1 });
  try {
    const applied = await migrate(direct);
    if (applied.length > 0) console.info(`db: applied ${applied.join(', ')}`);
  } finally {
    await direct.end({ timeout: 5 });
  }
}

async function shutdown(signal: string) {
  console.info(`${signal}: shutting down`);
  server.close();
  await Promise.all([container.monitor.stop(), container.queue.stop()]);
  await sql.end({ timeout: 5 });
  process.exit(0);
}

process.once('SIGTERM', () => void shutdown('SIGTERM'));
process.once('SIGINT', () => void shutdown('SIGINT'));
