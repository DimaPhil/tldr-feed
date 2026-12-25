import path from 'node:path';
import { sql } from 'kysely';
import postgres from 'postgres';
import { type Db, createDb } from '@/db/client';
import { migrate } from '@/db/migrate';

const DEFAULT_URL = 'postgres://postgres:test-only@127.0.0.1:54331/showcase_test';

/**
 * The URL of the test database. Tests delete everything in it, so it must be a local database
 * whose name ends in `_test`; anything else is refused before a connection is made.
 */
function testDatabaseUrl(): string {
  const value = process.env.TEST_DATABASE_URL ?? DEFAULT_URL;
  const url = new URL(value);
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (!local || !url.pathname.endsWith('_test'))
    throw new Error('TEST_DATABASE_URL must name a local database whose name ends in _test');
  return value;
}

let handle: Db | undefined;

/** A migrated, empty test database. */
export async function testDb(): Promise<Db> {
  if (!handle) {
    const url = testDatabaseUrl();
    const client = postgres(url, { max: 1, onnotice: () => {} });
    try {
      await migrate(client, path.join(import.meta.dirname, '..', '..', 'migrations'));
    } finally {
      await client.end();
    }
    handle = createDb(url, { max: 4 });
  }
  await sql`truncate tenants, site_domains cascade`.execute(handle);
  return handle;
}

export async function closeTestDb(): Promise<void> {
  await handle?.destroy();
  handle = undefined;
}
