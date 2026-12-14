import { AsyncLocalStorage } from 'node:async_hooks';
import { pino } from 'pino';

type Fields = Record<string, string | number | boolean | null | undefined>;
const context = new AsyncLocalStorage<Fields>();
const logger = pino(
  {
    level: process.env.LOG_LEVEL || 'info',
    formatters: { level: (level) => ({ level }) },
    base: undefined,
    redact: {
      paths: [
        'authorization',
        'token',
        'apiKey',
        'password',
        'body',
        'prompt',
        'url',
        'headers',
        'sql',
        'params',
        'query',
        'text',
        'message',
        'stack',
      ],
      remove: true,
    },
  },
  process.stdout,
);

export function withLogContext<T>(fields: Fields, run: () => T): T {
  return context.run(fields, run);
}

export function logEvent(
  level: 'debug' | 'info' | 'warn' | 'error',
  event: string,
  fields?: Fields,
): void {
  logger[level]({ ...context.getStore(), ...fields, event });
}

export function errorFields(error: unknown): Fields {
  if (!(error instanceof Error)) return { errorType: 'unknown' };
  const status = 'status' in error && typeof error.status === 'number' ? error.status : undefined;
  return {
    errorType:
      error.name === 'TimeoutError' ? 'TimeoutError' : (error.constructor?.name ?? 'Error'),
    errorStatus: status,
  };
}
