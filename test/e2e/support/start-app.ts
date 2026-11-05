// Starts the real app on a freshly reset, disposable test database.
import postgres from 'postgres';

const url = process.env.DATABASE_URL ?? '';
if (!/test/.test(new URL(url).pathname)) throw new Error('E2E database name must contain "test"');

const sql = postgres(url, { onnotice: () => {} });
await sql`drop schema public cascade`;
await sql`create schema public`;
await sql.end();

await import('../../../src/main.js');
