import path from 'node:path';
import postgres from 'postgres';
import { migrate } from '../src/db/migrate.ts';

// Migrations take a direct connection: a pooled one cannot hold the session a migration needs.
const url = process.env.DATABASE_URL_UNPOOLED ?? process.env.DATABASE_URL;
if (!url) {
  console.error('Set DATABASE_URL_UNPOOLED (or DATABASE_URL) to the database to migrate.');
  process.exit(1);
}
const sql = postgres(url, { max: 1, onnotice: () => {} });
try {
  const applied = await migrate(sql, path.join(import.meta.dirname, '..', 'migrations'));
  console.log(applied.length > 0 ? `Applied: ${applied.join(', ')}` : 'Nothing to apply.');
} finally {
  await sql.end();
}
