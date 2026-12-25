import { serve } from '@hono/node-server';
import { loadConfig } from './config.js';
import { createContainer } from './container.js';
import { createSql } from './db/client.js';
import { migrate } from './db/migrate.js';
import { errorFields, logEvent } from './lib/log.js';
import { SecretBox, loadSecretKey } from './settings/secret-box.js';
import { createApp } from './web/app.js';

// Last line of defence: a stray rejection is logged, not a reason to stop every feed and analysis.
process.on('unhandledRejection', (reason) =>
  logEvent('error', 'app.unhandledRejection', errorFields(reason)),
);

const config = loadConfig();
await runMigrations(config.DATABASE_URL_UNPOOLED ?? config.DATABASE_URL);
const sql = createSql(config.DATABASE_URL);

const box = new SecretBox(await loadSecretKey(config.APP_SECRET_KEY, config.DATA_DIR));
const container = createContainer(sql, box, config);

container.queue.start();
container.monitor.start();
container.digestScheduler.start();
container.showcasePublisher.start();
container.avatars
  .backfill()
  .catch((error: unknown) => logEvent('warn', 'avatar.backfillFailed', errorFields(error)));

const server = serve({ fetch: createApp(container).fetch, port: config.PORT }, (info) =>
  logEvent('info', 'app.listening', { port: info.port }),
);

async function runMigrations(url: string) {
  const direct = createSql(url, { max: 1 });
  try {
    const applied = await migrate(direct);
    if (applied.length > 0) logEvent('info', 'db.migrated', { migrations: applied.join(', ') });
  } finally {
    await direct.end({ timeout: 5 });
  }
}

async function shutdown(signal: string) {
  logEvent('info', 'app.shutdown', { signal });
  server.close();
  await Promise.all([
    container.monitor.stop(),
    container.queue.stop(),
    container.digestScheduler.stop(),
    container.showcasePublisher.stop(),
  ]);
  await sql.end({ timeout: 5 });
  process.exit(0);
}

process.once('SIGTERM', () => void shutdown('SIGTERM'));
process.once('SIGINT', () => void shutdown('SIGINT'));
