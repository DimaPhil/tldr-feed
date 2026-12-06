import { z } from 'zod';

/** Compose passes unset variables as empty strings (`${VAR:-}`): treat those as absent. */
const optional = <T extends z.ZodType>(type: T) =>
  z.preprocess((value) => (value === '' ? undefined : value), type.optional());

const schema = z.object({
  /** Pooled connection (Neon `-pooler` host) for application traffic. */
  DATABASE_URL: z.string().min(1),
  /** Direct connection for migrations; PgBouncer transaction mode breaks session state. */
  DATABASE_URL_UNPOOLED: optional(z.string().min(1)),
  PORT: z.coerce.number().int().positive().default(4002),
  DATA_DIR: z.string().default('.data'),
  /** Where video frames of article analyses are kept (`<sha256>.webp`); must survive rebuilds. */
  FRAMES_DIR: z.string().min(1).default('./data/frames'),
  APP_SECRET_KEY: optional(z.string()),
  /**
   * Origin for absolute links in Markdown and API responses, e.g. `https://host.ts.net:8448`.
   * Unset: taken from each request (`X-Forwarded-Proto`, `X-Forwarded-Host`, `Host`).
   */
  PUBLIC_URL: optional(z.string().url()),
  MEDIA_INGEST_URL: optional(z.string().url()),
  TELEGRAM_PROXY_URL: optional(z.string().url()),
  POLL_INTERVAL_SECONDS: z.coerce.number().int().min(1).default(300),
  /**
   * While idle, the database is touched at most about this often, so Neon (which suspends after
   * 5 idle minutes) can scale to zero: followed channels are cached in memory for this long, and
   * "last checked" times and due full syncs are written in batches at this granularity.
   */
  MONITOR_DB_REFRESH_SECONDS: z.coerce.number().int().min(60).default(1800),
  ANALYSIS_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(2),
  /** Fallback queue poll while idle (other instances' work); local enqueues wake workers at once. */
  ANALYSIS_IDLE_POLL_SECONDS: z.coerce.number().int().min(10).default(1800),
  MEDIA_JOB_POLL_MS: z.coerce.number().int().min(10).default(5000),
  MEDIA_JOB_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(1000)
    .default(45 * 60 * 1000),
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return schema.parse(env);
}
