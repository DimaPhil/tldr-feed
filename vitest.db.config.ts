import { defineConfig } from 'vitest/config';

/** Repository tests against a disposable Postgres (`compose.test.yml`); see `pnpm test:db`. */
export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/db/**/*.test.ts'],
    fileParallelism: false,
  },
});
