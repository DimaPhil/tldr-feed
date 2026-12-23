import { afterEach, describe, expect, it, vi } from 'vitest';
import { type TelegramMessage, telegramPosts } from '../../src/sources/telegram/telegram-mapper.js';
import { peerValue, TelegramProvider } from '../../src/sources/telegram/telegram-provider.js';

const CHANNEL = { chatId: '-1001', url: 'https://t.me/demo' };

function message(id: number, extra: Partial<TelegramMessage> = {}): TelegramMessage {
  return {
    id: String(id),
    date: `2026-10-0${id % 9}T10:00:00Z`,
    text: null,
    grouped_id: null,
    ...extra,
  };
}

describe('telegramPosts', () => {
  it('maps direct and nested replies to the same topic, and ordinary replies to General only in forums', () => {
    const reply = (
      id: number,
      forum_topic: boolean,
      reply_to_msg_id: number,
      reply_to_top_id?: number,
    ) =>
      message(id, {
        text: 'post',
        telegram_raw: { reply_to: { forum_topic, reply_to_msg_id, reply_to_top_id } },
      });
    const messages = [
      reply(11, true, 10, 7),
      reply(10, true, 7),
      reply(9, false, 8),
      message(8, { text: 'hello' }),
    ];
    expect(telegramPosts(messages, { ...CHANNEL, forum: true }).map((p) => p.topicId)).toEqual([
      7, 7, 1, 1,
    ]);
    expect(telegramPosts(messages.slice(2), CHANNEL).map((p) => p.topicId)).toEqual([
      undefined,
      undefined,
    ]);
  });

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

  it('addresses media by the channel’s marked id, not the message’s chat_id', () => {
    const photo = { media: { _: 'MessageMediaPhoto' } };
    const bare = { ...message(3, { telegram_raw: photo }), chat_id: '1' };
    const [post] = telegramPosts([bare], CHANNEL);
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
    ['https://t.me/c/1006503122/45/88', '-1001006503122'],
    ['https://t.me/durov/123/234', '@durov'],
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

function setup(...responses: unknown[]) {
  const fetch = vi.fn(async (_url?: unknown) => Response.json(responses.shift()));
  vi.stubGlobal('fetch', fetch);
  const provider = new TelegramProvider({
    get: async () => null,
    require: async () => 'https://proxy.test',
  });
  return { fetch, provider };
}

describe('Telegram forum directory', () => {
  afterEach(() => vi.unstubAllGlobals());
  it('finishes a split album and advances only past its own attachments', async () => {
    const album = (id: number) =>
      message(id, {
        grouped_id: 'g',
        text: id === 8 ? 'Caption' : null,
        telegram_raw: { media: { _: 'MessageMediaPhoto' } },
      });
    const { provider } = setup(
      { data: [album(10)], meta: { next_before_id: 10 } },
      { data: [album(9), album(8), message(7, { text: 'older' })], meta: {} },
      { data: { forum: false } },
    );
    const page = await provider.fetchPage(
      { externalId: '1', url: CHANNEL.url, handle: 'demo' },
      null,
      1,
    );
    expect(page.nextCursor).toBe('8');
    expect(page.posts).toMatchObject([{ text: 'Caption', externalId: 'album:g' }]);
    expect(page.posts[0]?.media).toHaveLength(3);
  });

  it('refreshes a plain chat when a forum reply arrives and retires topics when disabled', async () => {
    const channel = { externalId: '1', url: CHANNEL.url, handle: 'demo' };
    const messages = {
      data: [
        message(9, {
          text: 'reply',
          telegram_raw: { reply_to: { forum_topic: true, reply_to_msg_id: 7 } },
        }),
      ],
      meta: {},
    };
    const { provider } = setup(
      { data: { forum: false } },
      messages,
      { data: { forum: true } },
      { data: [{ id: '7', title: 'New' }], meta: { total: 1 } },
      messages,
      { data: { forum: false } },
    );
    expect(await provider.topics('1')).toBeNull();
    expect(await provider.fetchPage(channel, null, 20)).toMatchObject({
      topics: [{ id: 7, title: 'New' }],
      posts: [{ topicId: 7 }],
    });
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 31000);
    try {
      const plain = await provider.fetchPage(channel, null, 20);
      expect(plain.topics).toEqual([]);
      expect(plain.posts[0]?.topicId).toBeUndefined();
    } finally {
      clock.mockRestore();
    }
  });
  it('requires an upgraded proxy and refuses partial topic directories', async () => {
    const { provider } = setup(
      { data: {} },
      { data: { forum: true } },
      { data: [], meta: { total: 1 } },
    );
    await expect(provider.topics('1')).rejects.toThrow(/Update Telegram Proxy/);
    await expect(provider.topics('1')).rejects.toThrow(/Incomplete/);
  });
  it('pages across hidden topics and caches the complete list for history reads', async () => {
    const data = Array.from({ length: 20 }, (_, i) => ({
      id: String(i + 1),
      title: String(i + 1),
      hidden: i === 0,
    }));
    const { provider, fetch } = setup(
      { data: { forum: true } },
      { data, meta: { total: 21 } },
      { data: [{ id: '21', title: 'Last' }], meta: { total: 21 } },
    );
    const topics = await provider.topics('1');
    expect(topics).toHaveLength(20);
    expect(topics?.at(-1)).toEqual({ id: 21, title: 'Last' });
    expect(await provider.topics('1')).toBe(topics);
    expect(fetch).toHaveBeenCalledTimes(3);
  });
});

/** Answers the first request with a 429 of this problem type, the others with no chats. */
function limited(type: string) {
  const { fetch, provider } = setup();
  fetch.mockResolvedValueOnce(
    Response.json(
      { type: `https://telegram-proxy/errors/${type}` },
      { status: 429, headers: { 'retry-after': '600' } },
    ),
  );
  fetch.mockImplementation(async () => Response.json({ data: [], meta: {} }));
  return { fetch, provider };
}

describe('Telegram limits', () => {
  afterEach(() => vi.unstubAllGlobals());

  const channel = { externalId: '-1001', handle: '@demo', url: CHANNEL.url };
  it('keeps reading when only the join budget is used up', async () => {
    const { fetch, provider } = limited('local-rate-limit');
    await expect(provider.subscribe(channel)).rejects.toThrow(/asked to wait/);
    await expect(provider.subscribe(channel)).rejects.toThrow(/asked to wait/);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(await provider.latestMarkers([channel])).toEqual(new Map([['-1001', null]]));
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('reads a chat photo, none on 404, and heeds a flood wait on it', async () => {
    const { fetch, provider } = setup();
    const photo = { headers: { 'content-type': 'image/jpeg' } };
    fetch.mockResolvedValueOnce(new Response(new Uint8Array([7]), photo));
    expect(await provider.avatarImage(channel)).toEqual({
      contentType: 'image/jpeg',
      data: new Uint8Array([7]),
    });
    expect(fetch).toHaveBeenCalledWith('https://proxy.test/chats/-1001/photo', expect.anything());
    fetch.mockResolvedValueOnce(new Response('', { status: 404 }));
    expect(await provider.avatarImage(channel)).toBeNull();
    fetch.mockResolvedValueOnce(
      new Response('', { status: 429, headers: { 'retry-after': '60' } }),
    );
    await expect(provider.avatarImage(channel)).rejects.toThrow(/asked to wait/);
    await expect(provider.latestMarkers([channel])).rejects.toThrow(/asked to wait/);
  });

  it('reads a post picture with its size, and none for anything but a photo', async () => {
    const photo = { media_id: '7:0', mime_type: 'image/jpeg', width: 640, height: 360 };
    const { fetch, provider } = setup();
    fetch.mockImplementation(async (input) => {
      const url = String(input);
      return url.endsWith('/media/7%3A0')
        ? new Response(new Uint8Array([1, 2]), { headers: { 'content-type': 'image/jpeg' } })
        : Response.json({ data: url.includes('/7/') ? [photo] : [{ media_id: '8:0' }], meta: {} });
    });
    const picture = (uri: string) => provider.postPicture({ kind: 'telegram', uri });
    expect(await picture('tg://chat/-1001/7')).toEqual({
      contentType: 'image/jpeg',
      data: new Uint8Array([1, 2]),
      width: 640,
      height: 360,
    });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      'https://proxy.test/chats/-1001/messages/7/media',
      'https://proxy.test/chats/-1001/messages/7/media/7%3A0',
    ]);
    expect(await picture('tg://chat/-1001/8')).toBeNull();
    expect(await picture('https://t.me/demo/7')).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('stops everything, the update stream included, on a flood wait', async () => {
    const { fetch, provider } = limited('flood-wait');
    await expect(provider.latestMarkers([channel])).rejects.toThrow(/asked to wait/);
    await expect(provider.subscribe(channel)).rejects.toThrow(/asked to wait/);
    await expect(
      provider.watch([channel], () => {}, new AbortController().signal, 1000),
    ).rejects.toThrow(/asked to wait/);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
