import { HttpError } from './http.js';

/** An error whose message is safe and useful to show in the UI. */
export class UserError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UserError';
  }
}

/** A failure worth retrying later as-is (upstream busy, unreachable or still working). */
export class TransientError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TransientError';
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The server's own verdict when it gives one; else network failures, timeouts, 408/425/429 and
 * 5xx responses: likely gone on a later attempt.
 */
export function isTransient(error: unknown): boolean {
  if (error instanceof TransientError) return true;
  if (error instanceof HttpError)
    return error.retryable ?? (error.status >= 500 || [408, 425, 429].includes(error.status));
  if (!(error instanceof Error)) return false;
  // undici reports network failures as `TypeError: fetch failed`; `AbortSignal.timeout` as TimeoutError.
  return (
    error.name === 'TimeoutError' ||
    (error.name === 'TypeError' && error.message === 'fetch failed')
  );
}
