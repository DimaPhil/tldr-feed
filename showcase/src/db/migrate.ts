import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import type postgres from 'postgres';

/** Applies the `.sql` files of `dir` that were not applied yet, in name order, one transaction each. */
export async function migrate(sql: postgres.Sql, dir: string): Promise<string[]> {
  await sql`create table if not exists schema_migrations (
    name text primary key,
    applied_at timestamptz not null default now()
  )`;
  const done = new Set((await sql`select name from schema_migrations`).map((row) => row.name));
  const pending = readdirSync(dir)
    .filter((name) => name.endsWith('.sql') && !done.has(name))
    .toSorted();
  for (const name of pending) {
    const text = readFileSync(path.join(dir, name), 'utf8');
    await sql.begin(async (tx) => {
      await tx.unsafe(text);
      await tx`insert into schema_migrations (name) values (${name})`;
    });
  }
  return pending;
}
