import { HttpError } from './http.js';

/** Longest wait honoured, whatever the server says. */
const MAX_WAIT_MS = 24 * 60 * 60_000;
const EVERYTHING = '*';

/**
 * The server asked for a pause; nothing is sent until it is over. A later attempt can succeed. The
 * message leaves the time out: the monitor stores a channel's error whenever its text changes, and
 * pause after pause must not keep the database awake.
 */
export class WaitError extends HttpError {
  constructor(
    name: string,
    /** When requests may resume (epoch milliseconds). */
    readonly until: number,
  ) {
    super(429, `${name} asked to wait`);
    this.name = 'WaitError';
  }

  /** The message with its time, for whoever just asked. */
  get detail(): string {
    const minute = new Date(Math.ceil(this.until / 60_000) * 60_000).toISOString();
    return `${this.message} until ${minute.slice(0, 16).replace('T', ' ')} UTC`;
  }
}

/**
 * Honours one upstream's `Retry-After`: after an answer carrying it, requests fail at once with a
 * `WaitError` instead of being sent, whoever makes them (monitor, page or analysis). A pause
 * covers every operation unless `coversOnlyOperation` says the limit was the operation's own.
 */
export class RequestGate {
  private readonly waits = new Map<string, number>();

  constructor(
    private readonly name: string,
    private readonly coversOnlyOperation: (error: HttpError) => boolean = () => false,
    private readonly now: () => number = Date.now,
  ) {}

  async run<T>(request: () => Promise<T>, operation = EVERYTHING): Promise<T> {
    const until = Math.max(this.waits.get(EVERYTHING) ?? 0, this.waits.get(operation) ?? 0);
    if (until > this.now()) throw new WaitError(this.name, until);
    try {
      return await request();
    } catch (error) {
      if (!(error instanceof HttpError) || error.retryAfterMs === undefined) throw error;
      const scope = this.coversOnlyOperation(error) ? operation : EVERYTHING;
      const end = this.now() + Math.min(error.retryAfterMs, MAX_WAIT_MS);
      // Requests already under way may be refused too: the longest pause counts.
      const wait = Math.max(end, this.waits.get(scope) ?? 0);
      this.waits.set(scope, wait);
      throw new WaitError(this.name, wait);
    }
  }
}
