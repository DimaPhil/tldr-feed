import { describe, expect, it } from 'vitest';
import { knownCategories, splitCategories } from '../../src/analysis/categories.js';
import {
  type Article,
  type FrameId,
  type PostFrame,
  formatTimestamp,
  isFrameId,
  parseArticleResult,
  parseFrameId,
  withFrames,
} from '../../src/article/article.js';
import {
  type TranscriptSegment,
  transcriptChapters,
  transcriptParagraphs,
} from '../../src/article/transcript.js';
import { decodeCursor, encodeCursor } from '../../src/channels/post-feed.js';
import { type Category, type MediaSource, mediaKey } from '../../src/domain/models.js';
import { UserError } from '../../src/lib/errors.js';
import { type ServerSentEvent, SseParser } from '../../src/lib/sse.js';
import { SecretBox } from '../../src/settings/secret-box.js';
import { discordChannelId } from '../../src/sources/discord/discord-mapper.js';
import { type TelegramMessage, telegramPosts } from '../../src/sources/telegram/telegram-mapper.js';
import { type FxTimelineEntry, xHandle, xPosts } from '../../src/sources/x/x-mapper.js';
import { timestampSeconds } from '../../src/sources/youtube/timestamps.js';
import { youtubeChannelQuery } from '../../src/sources/youtube/youtube-mapper.js';
import { Rng, forAll } from '../support/prop.js';

function parseChunks(chunks: string[]): ServerSentEvent[] {
  const out: ServerSentEvent[] = [];
  const parser = new SseParser((ev) => out.push(ev));
  for (const chunk of chunks) parser.push(chunk);
  return out;
}

const norm = (s: string) => s.replace(/\s+/gu, ' ').trim();

describe('property-based & fuzz tests', () => {
  it('encodeCursor / decodeCursor round-trips and fuzzing never throws', () => {
    forAll(
      (rng) => ({
        publishedAt: new Date(rng.int(0, 2_000_000_000_000)),
        id: rng.int(1, 10_000_000),
      }),
      (post) => {
        const encoded = encodeCursor(post);
        const decoded = decodeCursor(encoded);
        expect(decoded).toEqual(post);
      },
    );

    expect(decodeCursor('not-a-date_42')).toBeNull();
    forAll(
      (rng) =>
        rng.bool() ? `${rng.unicodeString(1, 24)}_${rng.int(1, 10_000)}` : rng.unicodeString(0, 64),
      (raw) => {
        const decoded = decodeCursor(raw);
        if (decoded !== null) {
          expect(Number.isNaN(decoded.publishedAt.getTime())).toBe(false);
          expect(Number.isInteger(decoded.id)).toBe(true);
        }
      },
      { runs: 300 },
    );
  });

  it('SecretBox round-trips arbitrary strings, uses fresh IVs, and rejects tampering', () => {
    const box = new SecretBox('test-master-secret');
    const emptySealed = box.encrypt('');
    expect(box.decrypt(emptySealed)).toBe('');
    expect(() => box.decrypt(emptySealed.replace(/^v1\./, 'v2.'))).toThrow(
      /Unsupported secret format/,
    );
    expect(() => box.decrypt(`${emptySealed}.extra`)).toThrow(/Unsupported secret format/);
    forAll(
      (rng) => rng.unicodeString(0, 128),
      (plain, rng) => {
        const a = box.encrypt(plain);
        const b = box.encrypt(plain);
        expect(a).not.toBe(b);
        expect(box.decrypt(a)).toBe(plain);
        expect(box.decrypt(b)).toBe(plain);

        // Flip a real bit in the decoded IV, auth tag, or ciphertext -> must throw.
        const parts = a.split('.');
        const idx = rng.int(1, 3);
        const buf = Buffer.from(parts[idx]!, 'base64');
        if (buf.length > 0) {
          const pos = rng.int(0, buf.length - 1);
          buf[pos] = buf[pos]! ^ 0x01;
          parts[idx] = buf.toString('base64');
          expect(() => box.decrypt(parts.join('.'))).toThrow();
        }
      },
      { runs: 100 },
    );
  });

  it('SseParser is invariant to arbitrary chunk splitting (including 1-byte and CRLF splits)', () => {
    const lineEndings = ['\n', '\r\n', '\r'] as const;
    forAll(
      (rng) => {
        const events = rng.array(
          (r) => ({
            comment: r.bool(0.3) ? r.string('abc 123:', 0, 12) : null,
            event: r.bool(0.5) ? r.pick(['message', 'update', 'closed', 'ping']) : '',
            lines: r.array((r2) => r2.string('abcdef0123456789 {}":, ', 0, 20), 1, 4),
            eol: r.pick(lineEndings),
          }),
          1,
          8,
        );
        const stream = events
          .map((ev) => {
            const parts: string[] = [];
            if (ev.comment !== null) parts.push(`:${ev.comment}`);
            if (ev.event) parts.push(`event: ${ev.event}`);
            for (const line of ev.lines) parts.push(`data: ${line}`);
            return parts.join(ev.eol) + ev.eol + ev.eol;
          })
          .join('');
        // Random split points across the stream.
        const cuts = new Set<number>();
        for (let i = 0; i < rng.int(1, Math.max(1, stream.length)); i++) {
          cuts.add(rng.int(0, stream.length));
        }
        return { stream, cuts: [...cuts].toSorted((a, b) => a - b) };
      },
      ({ stream, cuts }) => {
        const whole = parseChunks([stream]);
        const randomChunks: string[] = [];
        let prev = 0;
        for (const cut of cuts) {
          randomChunks.push(stream.slice(prev, cut));
          prev = cut;
        }
        randomChunks.push(stream.slice(prev));
        expect(parseChunks(randomChunks)).toEqual(whole);
        // 1-character chunks are the worst case for CRLF splitting.
        expect(parseChunks([...stream])).toEqual(whole);
      },
      { runs: 100 },
    );
  });

  it('formatTimestamp and timestampSeconds form a bijection on whole seconds', () => {
    forAll(
      (rng) => rng.int(0, 2_000_000_000),
      (ms) => {
        const formatted = formatTimestamp(ms);
        expect(timestampSeconds(`[${formatted}]`)).toBe(Math.floor(ms / 1000));
      },
      { runs: 300 },
    );
  });

  it('splitCategories & knownCategories return only unique configured categories', () => {
    const categories: Category[] = [
      { id: 1, name: 'AI', description: '' },
      { id: 2, name: 'Node.js', description: '' },
      { id: 3, name: 'Systems', description: '' },
    ];
    const allowed = new Set(categories.map((c) => c.name));

    forAll(
      (rng) => {
        const body = rng.array((r) => r.unicodeString(0, 30), 1, 5).join('\n');
        const chosen = rng.array(
          (r) => r.pick(['AI', 'ai', '**AI**.', 'Node.js', '"Systems"', 'Unknown', 'none', '']),
          0,
          5,
        );
        return rng.bool(0.7) ? `${body}\nCategories: ${chosen.join(', ')}` : body;
      },
      (output) => {
        const res = splitCategories(output, categories);
        expect(new Set(res.categories).size).toBe(res.categories.length);
        for (const name of res.categories) expect(allowed.has(name)).toBe(true);
        // Idempotent under knownCategories.
        expect(knownCategories(res.categories, categories)).toEqual(res.categories);
      },
      { runs: 200 },
    );
  });

  it('withFrames preserves referential integrity and deduplicates in article order', () => {
    forAll(
      (rng) => {
        const pool: FrameId[] = Array.from({ length: 4 }, () => parseFrameId(rng.hex(64)));
        const sections = rng.array(
          (r) => ({
            heading: r.string('abc ', 1, 10),
            atMs: r.int(0, 100_000),
            paragraphs: ['p'],
            ...(r.bool(0.7)
              ? { figure: { frameId: r.pick(pool), atMs: 1000, caption: 'c', alt: 'a' } }
              : {}),
          }),
          1,
          8,
        );
        const article: Article = {
          title: 'T',
          dek: 'D',
          takeaways: [],
          sections,
          audience: '',
          categories: [],
          language: 'en',
        };
        const kept = new Map<FrameId, PostFrame>();
        for (const id of pool) {
          if (rng.bool(0.6)) kept.set(id, { frameId: id, atMs: 1000, width: 640, height: 360 });
        }
        return { article, kept };
      },
      ({ article, kept }) => {
        const result = withFrames(article, kept);
        const frameIds = result.frames.map((f) => f.frameId);
        // Unique frames.
        expect(new Set(frameIds).size).toBe(frameIds.length);
        // Every remaining figure points to a frame in result.frames, in first-appearance order.
        const expectedOrder: FrameId[] = [];
        for (const section of result.article.sections) {
          if (section.figure) {
            expect(kept.has(section.figure.frameId)).toBe(true);
            expect(frameIds).toContain(section.figure.frameId);
            if (!expectedOrder.includes(section.figure.frameId))
              expectedOrder.push(section.figure.frameId);
          }
        }
        expect(frameIds).toEqual(expectedOrder);
      },
    );
  });

  it('transcriptParagraphs & transcriptChapters preserve every non-empty spoken word in order', () => {
    forAll(
      (rng) => {
        let t = 0;
        const segments: TranscriptSegment[] = rng.array(
          (r) => {
            t += r.int(0, 8000);
            const dur = r.int(100, 3000);
            const seg: TranscriptSegment = {
              startMs: t,
              endMs: t + dur,
              text: r.bool(0.15)
                ? '   '
                : `${r.string('abcdefghij ', 1, 60)}${r.bool(0.4) ? '.' : ''}`,
              ...(r.bool(0.3) ? { speaker: r.pick(['A', 'B', undefined]) } : {}),
            };
            t += dur;
            return seg;
          },
          0,
          30,
        );
        // Article order, not necessarily by time: a recap may point back.
        const sections = rng.array(
          (r) => ({
            heading: `${r.string('Sec ', 2, 10)}#${r.int(0, 1e9)}`,
            atMs: r.int(0, Math.max(1, t)),
            paragraphs: [],
          }),
          0,
          5,
        );
        return { segments, sections };
      },
      ({ segments, sections }) => {
        const expectedWords = segments
          .map((s) => norm(s.text))
          .filter(Boolean)
          .join(' ');

        const paragraphs = transcriptParagraphs(segments);
        expect(paragraphs.map((p) => p.text).join(' ')).toBe(expectedWords);
        for (let i = 1; i < paragraphs.length; i++) {
          expect(paragraphs[i]!.atMs).toBeGreaterThanOrEqual(paragraphs[i - 1]!.atMs);
        }

        const chapters = transcriptChapters(segments, { sections });
        const chapterWords = chapters.flatMap((c) => c.paragraphs.map((p) => p.text)).join(' ');
        expect(chapterWords).toBe(expectedWords);
        // Headings keep the article's order.
        const headings = sections.map((s) => s.heading);
        const shown = chapters.flatMap((c) => (c.heading === null ? [] : [c.heading]));
        expect(shown.map((h) => headings.indexOf(h))).toEqual(
          shown.map((h) => headings.indexOf(h)).toSorted((a, b) => a - b),
        );
      },
      { runs: 150 },
    );
  });

  it('mediaKey is idempotent and strips query strings only for http sources', () => {
    forAll(
      (rng): MediaSource => ({
        kind: rng.pick(['http', 'telegram', 'youtube', 'instagram'] as const),
        uri: `https://cdn.test/a/b${rng.bool() ? `?sig=${rng.hex(8)}&x=1` : ''}`,
      }),
      (source) => {
        const key = mediaKey(source);
        const uri = key.slice(source.kind.length + 1);
        expect(key.startsWith(`${source.kind}:`)).toBe(true);
        expect(mediaKey({ kind: source.kind, uri })).toBe(key);
        if (source.kind === 'http') expect(uri).not.toContain('?');
        else expect(uri).toBe(source.uri);
        // The same link under another source kind is another item.
        const other = source.kind === 'http' ? 'youtube' : 'http';
        expect(mediaKey({ kind: other, uri: source.uri })).not.toBe(key);
      },
    );
  });

  it('parseArticleResult fuzzing rejects malformed JSON cleanly with structured errors', () => {
    forAll(
      (rng) => rng.jsonValue(),
      (input) => {
        try {
          const parsed = parseArticleResult(input);
          expect(parsed.kind).toBe('article');
          expect(parsed.article.sections.length).toBeGreaterThanOrEqual(1);
          for (const frame of parsed.frames) expect(isFrameId(frame.id)).toBe(true);
        } catch (error) {
          expect(error).toBeInstanceOf(Error);
          expect((error as Error).message).toMatch(/^malformed article \(/);
        }
      },
      { runs: 300 },
    );
  });

  it('source mappers and input parsers survive adversarial fuzz inputs without crashing', () => {
    forAll(
      (rng) => rng.unicodeString(0, 80),
      (input) => {
        for (const fn of [xHandle, youtubeChannelQuery]) {
          try {
            fn(input);
          } catch (error) {
            expect(error).toBeInstanceOf(UserError);
          }
        }
        const discord = discordChannelId(input);
        if (discord !== null) expect(discord).toMatch(/^\d+$/);
      },
      { runs: 200 },
    );

    // Fuzz xPosts with hostile / malformed timeline entries.
    const rng = new Rng(0xc0ffee);
    const hostile = Array.from({ length: 100 }, () => rng.jsonValue() as FxTimelineEntry);
    expect(() => xPosts(hostile, 'author-1', { reposts: true, newest: new Date() })).not.toThrow();

    // Telegram album grouping preserves all non-empty captions.
    forAll(
      (r) =>
        r.array(
          (r2): TelegramMessage => ({
            id: String(r2.int(1, 500)),
            date: '2026-01-01T00:00:00Z',
            text: r2.bool(0.8) ? r2.string('word ', 1, 15).trim() : null,
            grouped_id: r2.bool(0.5) ? r2.pick(['g1', 'g2']) : null,
          }),
          1,
          10,
        ),
      (messages) => {
        const posts = telegramPosts(messages, { chatId: '-1001', url: 'https://t.me/c' });
        const joined = posts.map((p) => p.text).join('\n');
        for (const msg of messages) {
          if (msg.text?.trim()) expect(joined).toContain(msg.text.trim());
        }
      },
    );
  });
});
