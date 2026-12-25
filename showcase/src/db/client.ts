import { Kysely, type RawBuilder, sql } from 'kysely';
import { PostgresJSDialect } from 'kysely-postgres-js';
import postgres from 'postgres';
import { required } from '@/env';
import type { Database } from './schema';

export type Db = Kysely<Database>;

export function createDb(url: string, options: { max?: number } = {}): Db {
  const client = postgres(url, {
    // The runtime URL is Neon's pooler in transaction mode: a prepared statement does not outlive
    // the transaction that made it.
    prepare: false,
    max: options.max ?? 5,
    idle_timeout: 20,
    connect_timeout: 10,
    onnotice: () => {},
  });
  return new Kysely<Database>({ dialect: new PostgresJSDialect({ postgres: client }) });
}

const HANDLE = Symbol.for('tldr-feed.showcase.db');
const globals = globalThis as { [HANDLE]?: Db };

/** The process-wide database handle; connecting waits for the first query. */
export function db(): Db {
  globals[HANDLE] ??= createDb(required('DATABASE_URL'));
  return globals[HANDLE];
}

/** A value for a `jsonb` column, sent as text so it never depends on the driver guessing a type. */
export const json = (value: unknown): RawBuilder<unknown> =>
  sql`${JSON.stringify(value)}::text::jsonb`;

/** SQLSTATE of a failed statement, when the error came from Postgres. */
export const sqlState = (error: unknown): string | undefined =>
  typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined;
