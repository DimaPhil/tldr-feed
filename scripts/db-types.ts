import { execFileSync } from 'node:child_process';
import { Kysely } from 'kysely';
import { generate, PostgresDialect } from 'kysely-codegen';
import postgres from 'postgres';
import { migrate } from '../src/db/migrate.js';

const url = new URL(
  process.env.TEST_DATABASE_URL ?? 'postgres://postgres:test-only@127.0.0.1:54331/tldr_test',
);
if (
  !['postgres:', 'postgresql:'].includes(url.protocol) ||
  !['localhost', '127.0.0.1'].includes(url.hostname) ||
  !/^\/\w+_test$/.test(url.pathname) ||
  url.search
) {
  throw new Error('Expected a local TEST_DATABASE_URL ending in _test without query parameters');
}
const connectionString = url.href;
const client = postgres(connectionString, { max: 1, onnotice: () => {} });
try {
  await migrate(client);
} finally {
  await client.end();
}

const dialect = new PostgresDialect();
const db = new Kysely({ dialect: await dialect.createKyselyDialect({ connectionString }) });
const outFile = 'src/db/generated.ts';
try {
  await generate({
    db,
    dialect,
    outFile,
    camelCase: true,
    typeOnlyImports: true,
    customImports: {
      Article: '../article/article.js',
      TranscriptSegment: '../article/transcript.js',
    },
    overrides: {
      columns: {
        'posts.article': 'Article | null',
        'posts.search': 'ColumnType<string, never, never>',
        'post_transcripts.segments': 'TranscriptSegment[]',
      },
    },
  });
  execFileSync('oxfmt', ['--write', outFile]);
} finally {
  await db.destroy();
}
