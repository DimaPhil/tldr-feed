import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { defineConfig, devices } from '@playwright/test';

const APP_PORT = 4598;
const FAKE_PORT = 4599;
const fake = `http://127.0.0.1:${FAKE_PORT}`;

export default defineConfig({
  testDir: 'test/e2e',
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  timeout: 30_000,
  expect: { timeout: 10_000 },
  reporter: process.env.CI ? 'github' : 'list',
  use: {
    baseURL: `http://127.0.0.1:${APP_PORT}`,
    trace: 'retain-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: [
    {
      command: 'tsx test/e2e/support/fake-upstreams.ts',
      url: `${fake}/healthz`,
      env: { FAKE_PORT: String(FAKE_PORT) },
    },
    {
      command: 'tsx test/e2e/support/start-app.ts',
      url: `http://127.0.0.1:${APP_PORT}/healthz`,
      env: {
        PORT: String(APP_PORT),
        DATABASE_URL:
          process.env.TEST_DATABASE_URL ??
          'postgres://postgres:test-only@127.0.0.1:54331/tldr_test',
        DATA_DIR: mkdtempSync(path.join(tmpdir(), 'tldr-e2e-')),
        FRAMES_DIR: mkdtempSync(path.join(tmpdir(), 'tldr-e2e-frames-')),
        TELEGRAM_PROXY_URL: `${fake}/tg`,
        MEDIA_INGEST_URL: `${fake}/mi`,
        // Only the startup tick polls: new posts must arrive through the push stream.
        POLL_INTERVAL_SECONDS: '3600',
        MEDIA_JOB_POLL_MS: '100',
      },
    },
  ],
});
