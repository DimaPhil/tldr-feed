import { describe, expect, it } from 'vitest';
import { type TelegramMessage, telegramPosts } from '../../src/sources/telegram/telegram-mapper.js';
import { peerValue } from '../../src/sources/telegram/telegram-provider.js';

const CHANNEL = { chatId: '-1001', url: 'https://t.me/demo' };

function message(id: number, extra: Partial<TelegramMessage> = {}): TelegramMessage {
  return {
    id: String(id),
    chat_id: '-1001',
    date: `2026-10-0${id % 9}T10:00:00Z`,
    text: null,
    grouped_id: null,
    ...extra,
  };
}

describe('telegramPosts', () => {
  it('groups album messages into one post with all media', () => {
    const posts = telegramPosts(
      [
        message(12, { grouped_id: 'g', telegram_raw: { media: { _: 'MessageMediaPhoto' } } }),
        message(11, {
          grouped_id: 'g',
          text: 'Album caption',
          telegram_raw: {
            media: { _: 'MessageMediaDocument', document: { mime_type: 'video/mp4' } },
          },
        }),
        message(10, { text: 'Plain post' }),
      ],
      CHANNEL,
    );
    expect(posts).toHaveLength(2);
    expect(posts[0]).toMatchObject({
      externalId: 'album:g',
      text: 'Album caption',
      url: 'https://t.me/demo/11',
      media: [
        { contentType: 'video', source: { kind: 'telegram', uri: 'tg://chat/-1001/11' } },
        { contentType: 'image', url: 'https://t.me/demo/12' },
      ],
    });
    expect(posts[1]).toMatchObject({ externalId: '10', media: [] });
  });

  it('addresses media by the channel’s marked id whatever chat_id format the proxy sends', () => {
    const photo = { media: { _: 'MessageMediaPhoto' } };
    const [post] = telegramPosts([message(3, { chat_id: '1', telegram_raw: photo })], CHANNEL);
    expect(post?.media[0]?.source.uri).toBe('tg://chat/-1001/3');
  });

  it('collects links from text, entities and web previews and skips unsupported files', () => {
    const [post] = telegramPosts(
      [
        message(5, {
          text: 'Read https://example.com/a.',
          telegram_raw: {
            entities: [{ _: 'MessageEntityTextUrl', url: 'https://hidden.example' }],
            media: { _: 'MessageMediaWebPage', webpage: { url: 'https://example.com/a' } },
          },
        }),
        message(6, {
          telegram_raw: {
            media: { _: 'MessageMediaDocument', document: { mime_type: 'application/pdf' } },
          },
        }),
      ],
      CHANNEL,
    );
    expect(post!.links).toEqual(['https://example.com/a', 'https://hidden.example']);
    expect(post!.media).toEqual([]);
  });

  it('drops empty service messages', () => {
    expect(telegramPosts([message(1)], CHANNEL)).toEqual([]);
  });
});

describe('peerValue', () => {
  it.each([
    ['@durov', '@durov'],
    ['durov', '@durov'],
    ['https://t.me/durov', '@durov'],
    ['t.me/s/durov', '@durov'],
    ['https://t.me/durov/552', '@durov'],
    ['-1001006503122', '-1001006503122'],
    ['https://t.me/c/1006503122/45', '-1001006503122'],
  ])('%s → %s', (input, expected) => {
    expect(peerValue(input)).toBe(expected);
  });

  it('rejects invite links and junk', () => {
    expect(() => peerValue('https://t.me/+AbCdEf')).toThrow();
    expect(() => peerValue('not a channel')).toThrow();
  });
});
