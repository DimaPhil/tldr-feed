export interface ServerSentEvent {
  event: string;
  data: string;
}

/**
 * Incremental `text/event-stream` parser: feed it decoded chunks, it emits complete events.
 * Comments (`: ping`) and `id`/`retry` fields are ignored.
 */
export class SseParser {
  private buffer = '';
  private event = '';
  private data: string[] = [];

  constructor(private readonly onEvent: (event: ServerSentEvent) => void) {}

  push(chunk: string): void {
    this.buffer += chunk;
    // A trailing CR may be the first half of a CRLF split across chunks: keep it for the next one.
    const lines = this.buffer.split(/\r\n|\r(?!$)|\n/);
    this.buffer = lines.pop() ?? '';
    for (const line of lines) this.line(line);
  }

  private line(line: string): void {
    if (line === '') {
      if (this.data.length > 0)
        this.onEvent({ event: this.event || 'message', data: this.data.join('\n') });
      this.event = '';
      this.data = [];
      return;
    }
    if (line.startsWith(':')) return;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    const value = colon === -1 ? '' : line.slice(colon + 1).replace(/^ /, '');
    if (field === 'event') this.event = value;
    else if (field === 'data') this.data.push(value);
  }
}

/**
 * Reads an event stream until it ends (or the request's signal aborts it). Rejects when no data
 * at all, keep-alive comments included, arrived for `idleMs`: the connection is likely half-open.
 */
export async function readEventStream(
  response: Response,
  idleMs: number,
  onEvent: (event: ServerSentEvent) => void,
): Promise<void> {
  if (!response.body) throw new Error('Event stream has no body');
  const parser = new SseParser(onEvent);
  const decoder = new TextDecoder();
  const reader = response.body.getReader();
  let timer: NodeJS.Timeout | undefined;
  const idle = () =>
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        // Reject before cancelling: the cancelled read must not win the race as a clean end.
        reject(new Error(`Event stream silent for ${Math.round(idleMs / 1000)} s`));
        void reader.cancel().catch(() => {});
      }, idleMs);
    });
  try {
    for (;;) {
      const read = await Promise.race([reader.read(), idle()]);
      clearTimeout(timer);
      if (read.done) return;
      parser.push(decoder.decode(read.value, { stream: true }));
    }
  } finally {
    clearTimeout(timer);
  }
}
