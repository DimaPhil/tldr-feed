import { CamelCasePlugin, Kysely } from 'kysely';
import { PostgresJSDialect } from 'kysely-postgres-js';
import postgres from 'postgres';
import { logEvent } from '../lib/log.js';
import type { DB } from './generated.js';

export type Sql = postgres.Sql;

export function createSql(url: string, { max = 10 }: { max?: number } = {}): Sql {
  return postgres(url, {
    transform: { column: postgres.camel.column },
    prepare: false,
    max,
    // Release idle connections so Neon can scale the compute to zero.
    idle_timeout: 60,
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
