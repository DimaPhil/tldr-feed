// Deterministic stand-ins for the Telegram proxy (/tg) and Media Ingest (/mi), including its
// subscription agents. `/control` lets tests add posts and inspect requests.
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';

const PORT = Number(process.env.FAKE_PORT ?? 4599);
const CHAT_ID = '-1009000';
const SECOND_CHAT_ID = '-1009001';

interface Message {
  id: string;
  chat_id: string;
  date: string;
  text: string | null;
  grouped_id: string | null;
  telegram_raw: Record<string, unknown>;
}

const messages: Message[] = [];
const requests: { path: string; body: unknown }[] = [];
const jobs = new Map<string, { polls: number; sourceKind: string; kind: string }>();
const joined = new Set<string>();
const streams = new Set<{ chats: Set<string>; res: ServerResponse }>();

function addMessage(text: string | null, video: boolean, date = new Date()): Message {
  const message: Message = {
    id: String(messages.length + 1),
    chat_id: CHAT_ID,
    date: date.toISOString(),
    text,
    grouped_id: null,
    telegram_raw: video
      ? { media: { _: 'MessageMediaDocument', document: { mime_type: 'video/mp4' } } }
      : {},
  };
  if (messages.length % 2 === 0)
    message.telegram_raw.reply_to = { forum_topic: true, reply_to_msg_id: 42 };
  messages.push(message);
  return message;
}

for (let i = 1; i <= 25; i++) {
  const date = new Date(Date.UTC(2026, 0, 1, 12) + i * 3_600_000);
  addMessage(`Widget update ${i}\nDetails about widget ${i}`, i % 5 === 0, date);
}

// 1×1 WebP: the one frame of every article; its id is its content hash, as in Media Ingest.
const FRAME_WEBP = Buffer.from('UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==', 'base64');
const FRAME_ID = createHash('sha256').update(FRAME_WEBP).digest('hex');

// 1×1 JPEG: the first chat's photo.
const PHOTO_JPEG = Buffer.from(
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABsSFBcUERsXFhceHBsgKEIrKCUlKFE6PTBCYFVlZF9VXVtqeJmBanGQc1tdhbWGkJ6jq62rZ4C8ybqmx5moq6T/2wBDARweHigjKE4rK06kbl1upKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKT/wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAT/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAABAX/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCEAdYf/9k=',
  'base64',
);

const articleResult = {
  kind: 'article',
  article: {
    title: 'How the widget is built',
    dek: 'A walkthrough of the widget, from `init()` to launch.',
    takeaways: [
      { label: 'Setup', text: 'Call `init()` first', atMs: 123_000 },
      { label: 'Launch', text: 'It ships next week', atMs: 245_000 },
    ],
    sections: [
      {
        heading: 'Building it',
        atMs: 60_000,
        paragraphs: ['The widget starts with `init()`.', 'Then <b>everything</b> else follows.'],
        figure: { frameId: FRAME_ID, atMs: 65_000, caption: 'The build diagram', alt: 'Diagram' },
      },
      {
        heading: 'A lost frame',
        atMs: 200_000,
        paragraphs: ['Its figure cannot be downloaded.'],
        figure: { frameId: 'f'.repeat(64), atMs: 201_000, caption: 'Gone', alt: 'Gone' },
      },
    ],
    audience: 'Worth watching if you build widgets.',
    categories: ['Devices', 'Unknown'],
    language: 'en',
  },
  frames: [
    { id: FRAME_ID, atMs: 65_000, width: 1, height: 1, contentType: 'image/webp', bytes: 34 },
    { id: 'f'.repeat(64), atMs: 201_000, width: 1, height: 1, contentType: 'image/webp', bytes: 1 },
  ],
  text: 'How the widget is built',
  segments: [
    { startMs: 0, endMs: 5000, text: 'Welcome to the widget talk.' },
    { startMs: 61_000, endMs: 66_000, text: 'First we call init.' },
  ],
  detectedLanguage: null,
  provider: 'codex',
  model: 'fake',
  provenance: { transcription: { provider: 'youtube', trackKind: 'manual', language: 'en' } },
};

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  return raw ? JSON.parse(raw) : null;
}

function push(message: Message) {
  const event = { chat_id: message.chat_id, message_id: Number(message.id), grouped_id: null };
  for (const stream of streams)
    if (stream.chats.has(message.chat_id))
      stream.res.write(
        `event: message\ndata: ${JSON.stringify({ ...event, date: message.date })}\n\n`,
      );
}

function telegram(url: URL, req: IncomingMessage, res: ServerResponse) {
  if (url.pathname === `/tg/chats/${CHAT_ID}/photo`) {
    res.writeHead(200, { 'content-type': 'image/jpeg' });
    return res.end(PHOTO_JPEG);
  }
  if (url.pathname === `/tg/chats/${CHAT_ID}` || url.pathname === `/tg/chats/${SECOND_CHAT_ID}`)
    return send(res, 200, { data: { forum: url.pathname.endsWith(CHAT_ID) }, meta: {} });
  if (url.pathname === `/tg/chats/${CHAT_ID}/topics`)
    return send(res, 200, {
      data: [
        { id: '1', title: 'General' },
        { id: '42', title: 'Hardware' },
        { id: '73', title: 'Методички, гайды и полезные материалы для начинающих участников' },
      ],
      meta: { total: 3 },
    });
  const media = /^\/tg\/chats\/-100123456\/messages\/2\/media(\/2%3A0)?$/.exec(url.pathname);
  if (media?.[1]) {
    res.writeHead(200, { 'content-type': 'image/jpeg' });
    return res.end(PHOTO_JPEG);
  }
  if (media)
    return send(res, 200, {
      data: [{ media_id: '2:0', mime_type: 'image/jpeg', width: 640, height: 360 }],
      meta: {},
    });
  const join = /^\/tg\/chats\/(-?\d+)\/join$/.exec(url.pathname);
  if (req.method === 'POST' && join) {
    const already = joined.has(join[1]!);
    joined.add(join[1]!);
    return send(res, 200, {
      data: { chat_id: join[1], already_member: already, muted: true, archived: true },
      meta: {},
    });
  }
  if (url.pathname === '/tg/chats/latest') {
    const ids = (url.searchParams.get('chat_ids') ?? '').split(',');
    const top = (id: string) => (id === CHAT_ID ? Number(messages.at(-1)?.id ?? 0) || null : null);
    return send(res, 200, {
      data: ids.map((id) => ({
        chat_id: id,
        member: joined.has(id),
        top_message_id: joined.has(id) ? top(id) : null,
      })),
      meta: {},
    });
  }
  if (url.pathname === '/tg/updates/stream') {
    const stream = { chats: new Set((url.searchParams.get('chat_ids') ?? '').split(',')), res };
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    res.write('event: ready\ndata: {}\n\n');
    streams.add(stream);
    req.on('close', () => streams.delete(stream));
    return;
  }
  if (url.pathname === '/tg/resolve' && url.searchParams.get('value') === '@second') {
    return send(res, 200, {
      data: { peer: { id: SECOND_CHAT_ID, display_name: 'Second Channel', username: 'second' } },
      meta: {},
    });
  }
  if (url.pathname === `/tg/chats/${SECOND_CHAT_ID}/messages`) {
    return send(res, 200, { data: [], meta: { next_before_id: null } });
  }
  if (url.pathname === '/tg/resolve') {
    if (url.searchParams.get('value') !== '@demo') return send(res, 404, { detail: 'Not found' });
    return send(res, 200, {
      data: { peer: { id: CHAT_ID, display_name: 'Demo Channel', username: 'demo' } },
      meta: {},
    });
  }
  if (url.pathname === `/tg/chats/${CHAT_ID}/messages`) {
    const size = Number(url.searchParams.get('page_size') ?? 20);
    const before = Number(url.searchParams.get('before_id') ?? Infinity);
    const older = messages.filter((m) => Number(m.id) < before).toReversed();
    const page = older.slice(0, size);
    const more = older.length > size;
    return send(res, 200, {
      data: page,
      meta: { next_before_id: more ? Number(page.at(-1)!.id) : null },
    });
  }
  send(res, 404, {});
}

function mediaIngest(url: URL, req: IncomingMessage, body: unknown, res: ServerResponse) {
  if (req.headers.authorization !== 'Bearer media-token') return send(res, 401, {});
  if (url.pathname.startsWith('/mi/v1/agents/') || url.pathname === '/mi/v1/completions')
    return agent(url, body, res);
  if (req.method === 'POST' && url.pathname === '/mi/v1/jobs') {
    const { request, idempotencyKey } = body as {
      request: { kind: string; source: { kind: string } };
      idempotencyKey: string;
    };
    jobs.set(
      idempotencyKey,
      jobs.get(idempotencyKey) ?? { polls: 0, sourceKind: request.source.kind, kind: request.kind },
    );
    return send(res, 200, { id: idempotencyKey, status: 'queued', result: null, error: null });
  }
  if (url.pathname.startsWith('/mi/v1/frames/')) {
    if (url.pathname !== `/mi/v1/frames/${FRAME_ID}`) return send(res, 404, {});
    res.writeHead(200, { 'content-type': 'image/webp' });
    return res.end(FRAME_WEBP);
  }
  const id = decodeURIComponent(url.pathname.replace('/mi/v1/jobs/', ''));
  const job = jobs.get(id);
  if (!job) return send(res, 404, {});
  job.polls++;
  const done = job.polls > 1;
  send(res, 200, {
    id,
    status: done ? 'completed' : 'running',
    result: !done
      ? null
      : job.kind === 'article'
        ? articleResult
        : {
            text: `Video shows a widget demo.${job.sourceKind === 'youtube' ? ' [02:03]' : ''}\nCategories: Gadgets`,
          },
    error: null,
  });
}

/** Media Ingest's subscription-agent endpoints: the model list and one text answer. */
function agent(url: URL, body: unknown, res: ServerResponse) {
  if (url.pathname === '/mi/v1/agents/claude-code/models')
    return send(res, 200, { models: [{ id: 'fake-model', name: 'Fake model' }] });
  const { instructions, input } = body as { instructions: string; input: string };
  if (instructions.includes('Write a digest')) {
    const id = /<post id="(P\d+)"/.exec(input)?.[1];
    const before = /<digest id="(D\d+)"/.exec(input)?.[1];
    const frame = /^(I\d+) \[/m.exec(input)?.[1];
    const picture = /^(I\d+): /m.exec(input)?.[1];
    return send(res, 200, {
      text: [
        `# Widgets ${before ? 'again' : 'arrive'}`,
        `## In short\n\n- **Widgets** ship [${id}]${before ? ` after a delay [${before}]` : ''} [P999]`,
        `## Details\n\nThey are built like this.`,
        ...(frame ? [`![The build](${frame})`, `![The chart](${picture})`, '![Lost](I999)'] : []),
      ].join('\n\n'),
    });
  }
  const title = /Post:\n(.*)/.exec(input)?.[1] ?? 'post';
  const media = input.includes('Attached media analysis') ? ' with video' : '';
  const citation =
    input.includes('Video shows a widget demo. [02:03]') &&
    instructions.includes('never invent timestamps')
      ? ' [02:03]'
      : '';
  send(res, 200, { text: `TLDR: ${title}${media}.${citation}\nCategories: Gadgets` });
}

let mediaOffline = false;
createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://localhost:${PORT}`);
  const body = req.method === 'POST' ? await readBody(req) : null;
  if (!url.pathname.startsWith('/control')) requests.push({ path: url.pathname, body });
  if (url.pathname === '/healthz') return send(res, 200, { ok: true });
  if (url.pathname === '/control/telegram/messages') {
    const { text, video } = body as { text: string; video?: boolean };
    const message = addMessage(text, Boolean(video));
    push(message);
    return send(res, 200, message);
  }
  if (url.pathname === '/control/requests') return send(res, 200, requests);
  if (url.pathname === '/control/media' && req.method === 'POST') {
    mediaOffline = (body as { offline: boolean }).offline;
    return send(res, 200, { offline: mediaOffline });
  }
  if (mediaOffline && url.pathname.startsWith('/mi/')) return send(res, 503, {});
  if (url.pathname.startsWith('/tg/')) return telegram(url, req, res);
  if (url.pathname.startsWith('/mi/')) return mediaIngest(url, req, body, res);
  send(res, 404, {});
}).listen(PORT, '127.0.0.1');
