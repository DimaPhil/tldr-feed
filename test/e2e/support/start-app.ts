// Starts the real app on a freshly reset, disposable test database.
import postgres from 'postgres';

const url = process.env.DATABASE_URL ?? '';
// The schema is dropped below: only ever a database meant for it.
if (!/^\/\w*_test$/.test(new URL(url).pathname))
  throw new Error('E2E database name must end in "_test"');
// Migrations prefer the unpooled URL; an inherited one must not point anywhere else.
process.env.DATABASE_URL_UNPOOLED = url;

const sql = postgres(url, { onnotice: () => {} });
await sql`drop schema public cascade`;
await sql`create schema public`;
await sql.end();

await import('../../../src/main.js');
