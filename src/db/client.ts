import { CamelCasePlugin, Kysely } from 'kysely';
import { PostgresJSDialect } from 'kysely-postgres-js';
import postgres from 'postgres';
import { logEvent } from '../lib/log.js';
import type { DB } from './generated.js';

export type Sql = postgres.Sql;

export function createSql(url: string, { max = 10 }: { max?: number } = {}): Sql {
  return postgres(url, {
    transform: { column: postgres.camel.column },
    // Neon's pooler keeps prepared statements; without them every query costs two round trips.
    prepare: true,
    max,
    // Reconnecting costs about 0.8 s, so outlast short pauses, but close well before Neon
    // suspends the compute (5 minutes without a query).
    idle_timeout: 180,
    onnotice: () => {},
  });
}

const databases = new WeakMap<Sql, Kysely<DB>>();

export function database(client: Sql): Kysely<DB> {
  const existing = databases.get(client);
  if (existing) return existing;
  const db = new Kysely<DB>({
    dialect: new PostgresJSDialect({ postgres: client }),
    plugins: [new CamelCasePlugin({ maintainNestedObjectKeys: true })],
    log(event) {
      const durationMs = Math.round(event.queryDurationMillis);
      const level = event.level === 'error' ? 'error' : durationMs >= 500 ? 'warn' : 'debug';
      logEvent(level, 'db.query', { operation: event.query.query.kind, durationMs });
    },
  });
  databases.set(client, db);
  return db;
}
