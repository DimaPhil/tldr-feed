import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';

describe('loadConfig', () => {
  it('treats blank optional variables (Compose `${VAR:-}`) as unset', () => {
    const config = loadConfig({
      DATABASE_URL: 'postgres://localhost/db',
      DATABASE_URL_UNPOOLED: '',
      APP_SECRET_KEY: '',
      MEDIA_INGEST_URL: '',
      TELEGRAM_PROXY_URL: '',
    });
    expect(config.MEDIA_INGEST_URL).toBeUndefined();
    expect(config.TELEGRAM_PROXY_URL).toBeUndefined();
    expect(config.DATABASE_URL_UNPOOLED).toBeUndefined();
    expect(() => loadConfig({ DATABASE_URL: 'x', MEDIA_INGEST_URL: 'not a url' })).toThrow();
  });
});
