import postgres from 'postgres';

export type Sql = postgres.Sql;

export function createSql(url: string, { max = 10 }: { max?: number } = {}): Sql {
  return postgres(url, {
    transform: postgres.camel,
    // Neon's pooled endpoint (PgBouncer, transaction mode) does not support prepared statements.
    prepare: false,
    max,
    // Release idle connections so Neon can scale the compute to zero.
    idle_timeout: 60,
    onnotice: () => {},
  });
}
