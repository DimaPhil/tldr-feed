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

/** Nothing failed, but the work can't start yet (a stream still on air): look again later. */
export class NotReadyError extends Error {
  constructor(
    message: string,
    readonly delayMs: number,
  ) {
    super(message);
    this.name = 'NotReadyError';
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
  // `AbortSignal.timeout` rejects with TimeoutError; undici reports a failed request as
  // `TypeError: fetch failed` and a body cut off mid-read as `TypeError: terminated`, with the
  // socket error as `cause`.
  if (error.name === 'TimeoutError') return true;
  const code = (error.cause as { code?: unknown } | undefined)?.code;
  return (
    (error.name === 'TypeError' && ['fetch failed', 'terminated'].includes(error.message)) ||
    (typeof code === 'string' && NETWORK_CODES.has(code))
  );
}

const NETWORK_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);
