import { describe, expect, it } from 'vitest';
import { type ServerSentEvent, SseParser, readEventStream } from '../../src/lib/sse.js';
import { youtubeFeedLatest } from '../../src/sources/youtube/youtube-mapper.js';

describe('SseParser', () => {
  it('assembles events across chunks and skips comments', () => {
    const events: ServerSentEvent[] = [];
    const parser = new SseParser((event) => events.push(event));
    parser.push('event: ready\ndata: {}\n\n: ping\n\nevent: mess');
    parser.push('age\r\ndata: {"chat_id":"-1"}\r\n\r\ndata: a\ndata: b\n');
    parser.push('\n');
    expect(events).toEqual([
      { event: 'ready', data: '{}' },
      { event: 'message', data: '{"chat_id":"-1"}' },
      { event: 'message', data: 'a\nb' },
    ]);
  });

  it('keeps an event intact when a CRLF is split between chunks', () => {
    const events: ServerSentEvent[] = [];
    const parser = new SseParser((event) => events.push(event));
    parser.push('event: ready\r');
    parser.push('\ndata: {}\r');
    parser.push('\n\r\n');
    expect(events).toEqual([{ event: 'ready', data: '{}' }]);
  });

  it('gives up on a stream that stays silent', async () => {
    const body = new ReadableStream<Uint8Array>({ start: () => {} });
    await expect(readEventStream(new Response(body), 20, () => {})).rejects.toThrow(/silent/);
  });
});

describe('youtubeFeedLatest', () => {
  it('reads the newest video id from a channel feed', () => {
    const xml = `<feed><title>Chan</title>
      <entry><id>yt:video:new_1-A</id><yt:videoId>new_1-A</yt:videoId></entry>
      <entry><id>yt:video:old</id><yt:videoId>old</yt:videoId></entry></feed>`;
    expect(youtubeFeedLatest(xml)).toBe('new_1-A');
    expect(youtubeFeedLatest('<feed></feed>')).toBeNull();
  });
});
