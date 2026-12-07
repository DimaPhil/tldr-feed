import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, readFile, readlink, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { UsageError, parseCommand, parseSince } from '../src/args.js';
import { run } from '../src/cli.js';
import { configPath, loadConfig } from '../src/config.js';
import { formatChannels, formatPosts } from '../src/format.js';

const NOW = Date.parse('2026-12-06T12:00:00Z');
const TOKEN = 'secret-token-value';
const posts = [
  {
    id: 412,
    publishedAt: '2026-12-05T14:30:59.000Z',
    channel: { id: 3, title: 'A channel with a very long name indeed', provider: 'youtube' },
    title: 'How the widget\nis built',
  },
  {
    id: 9,
    publishedAt: '2026-12-01T08:00:00.000Z',
    channel: { id: 4, title: 'Notes', provider: 'telegram' },
    title: 'A note',
  },
];

const tempHome = () => mkdtemp(join(tmpdir(), 'tldr-cli-'));

/** Runs the CLI against a fake server; collects output and requests. */
async function cli(argv, { home, respond, stdin = '', env = {} } = {}) {
  const result = { out: [], err: [], requests: [] };
  result.code = await run(argv, {
    env: { HOME: home ?? (await tempHome()), ...env },
    out: (line) => result.out.push(line),
    err: (line) => result.err.push(line),
    readStdin: async () => stdin,
    fetch: async (url, init) => {
      result.requests.push({ url: String(url), authorization: init.headers.Authorization });
      const [status, body] = respond(new URL(url));
      return new Response(JSON.stringify(body), { status });
    },
  });
  return result;
}

const configured = { TLDR_API_URL: 'https://feed.test:8448/', TLDR_API_TOKEN: TOKEN };

test('parses relative and absolute --since values', () => {
  assert.equal(parseSince('24h', NOW), '2026-12-05T12:00:00.000Z');
  assert.equal(parseSince('7d', NOW), '2026-11-29T12:00:00.000Z');
  assert.equal(parseSince('30m', NOW), '2026-12-06T11:30:00.000Z');
  assert.equal(parseSince('2w', NOW), '2026-11-22T12:00:00.000Z');
  assert.equal(parseSince('2026-12-01', NOW), '2026-12-01T00:00:00.000Z');
  assert.equal(parseSince('2026-12-01T10:00:00+02:00', NOW), '2026-12-01T08:00:00.000Z');
  for (const bad of ['yesterday', '7', '7y', '', '-1d', '2026-13-45'])
    assert.throws(() => parseSince(bad, NOW), UsageError, bad);
});

test('parses commands and their options', () => {
  assert.deepEqual(parseCommand(['feed', '--since', '24h', '--channel', '12', '--limit=5'], NOW), {
    command: 'feed',
    args: [],
    options: { since: '2026-12-05T12:00:00.000Z', channel: 12, limit: 5 },
  });
  assert.deepEqual(parseCommand(['search', 'vector db', '--json']), {
    command: 'search',
    args: ['vector db'],
    options: { json: true },
  });
  assert.deepEqual(parseCommand(['get', '412', '--md']).args, ['412']);
  assert.equal(parseCommand(['skill', 'install', '--force']).command, 'skill install');
  assert.equal(parseCommand(['feed', '-h']).command, 'help');
  assert.equal(parseCommand(['--version']).command, 'version');
});

test('rejects wrong usage', () => {
  for (const argv of [
    [],
    ['bogus'],
    ['skill'],
    ['skill', 'remove'],
    ['feed', 'extra'],
    ['feed', '--limit', '0'],
    ['feed', '--limit', '101'],
    ['feed', '--channel', 'abc'],
    ['feed', '--nope'],
    ['channels', '--since', '1d'],
    ['search'],
    ['search', '  '],
    ['get'],
    ['get', 'abc'],
    ['get', '1', '--md', '--json'],
    ['setup', '--url', 'https://x'],
    ['setup', '--token-stdin'],
    ['constructor'],
  ])
    assert.throws(() => parseCommand(argv, NOW), UsageError, argv.join(' '));
});

test('formats posts and channels one per line', () => {
  assert.equal(
    formatPosts(posts),
    [
      '412  2026-12-05 14:30  A channel with a very l…  How the widget is built',
      '  9  2026-12-01 08:00  Notes                     A note',
    ].join('\n'),
  );
  assert.equal(formatPosts([]), 'No posts.');
  assert.equal(
    formatChannels([
      { id: 3, provider: 'youtube', title: 'Videos', handle: '@videos', section: 'AI' },
      { id: 14, provider: 'x', title: 'Someone', handle: '@some', section: null },
    ]),
    [' 3  youtube  Videos  @videos  [AI]', '14  x        Someone  @some'].join('\n'),
  );
});

test('feed and search call the API with the token and print compact lines', async () => {
  const respond = () => [200, { posts, nextCursor: '2026-12-01T08:00:00.000Z_9' }];
  const feed = await cli(['feed', '--since', '2026-12-01', '--channel', '3', '--limit', '2'], {
    respond,
    env: configured,
  });
  assert.equal(feed.code, 0);
  assert.deepEqual(feed.requests, [
    {
      url: 'https://feed.test:8448/api/v1/posts?since=2026-12-01T00%3A00%3A00.000Z&channel=3&limit=2',
      authorization: `Bearer ${TOKEN}`,
    },
  ]);
  assert.equal(feed.out.join('\n'), formatPosts(posts));
  assert.deepEqual(feed.err, ["More: repeat with --cursor '2026-12-01T08:00:00.000Z_9'"]);

  const search = await cli(['search', 'vector db', '--json'], { respond, env: configured });
  assert.equal(new URL(search.requests[0].url).searchParams.get('q'), 'vector db');
  assert.deepEqual(JSON.parse(search.out.join('\n')), respond()[1]);
  assert.deepEqual(search.err, []);
});

test('get prints Markdown by default, JSON on request, and fails without an analysis', async () => {
  const post = { id: 412, status: 'done', markdown: '# Title\n\nBody\n' };
  const md = await cli(['get', '412'], { respond: () => [200, post], env: configured });
  assert.equal(md.requests[0].url, 'https://feed.test:8448/api/v1/posts/412');
  assert.deepEqual(md.out, ['# Title\n\nBody']);
  const json = await cli(['get', '412', '--json'], { respond: () => [200, post], env: configured });
  assert.deepEqual(JSON.parse(json.out[0]), post);
  const none = await cli(['get', '5'], {
    respond: () => [200, { id: 5, status: 'new', markdown: null }],
    env: configured,
  });
  assert.equal(none.code, 1);
  assert.deepEqual(none.err, ['tldr: Post 5 has no analysis yet (status: new)']);
});

test('transcript prints the timed transcript, and says when a post has none', async () => {
  const transcript = { id: 412, segments: [], markdown: '# Transcript: Title\n\n[0:05] Hi\n' };
  const md = await cli(['transcript', '412'], {
    respond: () => [200, transcript],
    env: configured,
  });
  assert.equal(md.requests[0].url, 'https://feed.test:8448/api/v1/posts/412/transcript');
  assert.deepEqual(md.out, ['# Transcript: Title\n\n[0:05] Hi']);
  const json = await cli(['transcript', '412', '--json'], {
    respond: () => [200, transcript],
    env: configured,
  });
  assert.deepEqual(JSON.parse(json.out[0]), transcript);
  const none = await cli(['transcript', '9'], {
    respond: () => [404, { error: { code: 'not_found', message: 'Not found' } }],
    env: configured,
  });
  assert.equal(none.code, 1);
  assert.deepEqual(none.err, [
    'tldr: Post 9 has no transcript (only videos analysed as articles do)',
  ]);
  assert.equal((await cli(['transcript'], { env: configured })).code, 2);
});

test('failures are one line, exit non-zero and never show the token', async () => {
  const cases = [
    [() => [401, { error: { code: 'unauthorized', message: 'no' } }], /token was rejected/],
    [() => [503, { error: { code: 'api_disabled', message: 'The API is off' } }], /API is off/],
    [() => [404, { error: { code: 'not_found', message: 'Not found' } }], /Not found \(HTTP 404\)/],
    [() => [200, null], /Unexpected answer/],
    [
      () => {
        throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
      },
      /Cannot reach https:\/\/feed\.test:8448 \(ECONNREFUSED\)/,
    ],
  ];
  for (const [respond, message] of cases) {
    const result = await cli(['get', '1'], { respond, env: configured });
    assert.equal(result.code, 1);
    assert.equal(result.err.length, 1);
    assert.match(result.err[0], message);
    assert.ok(![...result.out, ...result.err].join('\n').includes(TOKEN));
  }
  const usage = await cli(['feed', '--limit', '500'], { env: configured });
  assert.equal(usage.code, 2);
  assert.match(
    usage.err[0],
    /^tldr: --limit must be a whole number from 1 to 100; see tldr --help$/,
  );
  const unconfigured = await cli(['feed']);
  assert.equal(unconfigured.code, 1);
  assert.match(unconfigured.err[0], /run tldr setup --url <url> --token-stdin/);
});

test('setup stores the configuration privately and checks the API', async () => {
  const home = await tempHome();
  const ok = await cli(['setup', '--url', 'https://feed.test:8448/', '--token-stdin'], {
    home,
    stdin: `${TOKEN}\n`,
    respond: () => [200, { channels: [{}, {}] }],
  });
  assert.equal(ok.code, 0);
  const path = configPath({ HOME: home });
  assert.equal(path, join(home, '.config', 'tldr-feed', 'config.json'));
  assert.equal((await lstat(path)).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), {
    url: 'https://feed.test:8448',
    token: TOKEN,
  });
  assert.equal(ok.requests[0].authorization, `Bearer ${TOKEN}`);
  assert.deepEqual(ok.out, [`Saved ${path}; the API answers (2 channels).`]);

  // Environment variables win, but the saved token is never sent to another server.
  assert.deepEqual(await loadConfig({ HOME: home, TLDR_API_TOKEN: 'other' }), {
    url: 'https://feed.test:8448',
    token: 'other',
  });
  await assert.rejects(
    loadConfig({ HOME: home, TLDR_API_URL: 'https://evil.test' }),
    /TLDR_API_TOKEN/,
  );

  const rejected = await cli(['setup', '--url', 'https://feed.test', '--token-stdin'], {
    home,
    stdin: TOKEN,
    respond: () => [401, { error: { code: 'unauthorized', message: 'no' } }],
  });
  assert.equal(rejected.code, 1);
  assert.match(rejected.err[0], /^tldr: Nothing saved: The API token was rejected/);
  assert.equal(JSON.parse(await readFile(path, 'utf8')).url, 'https://feed.test:8448');
  for (const [url, stdin] of [
    ['ftp://feed.test', TOKEN],
    ['https://user:pw@feed.test', TOKEN],
    ['https://feed.test', ''],
    ['https://feed.test', 'two words'],
  ]) {
    const bad = await cli(['setup', '--url', url, '--token-stdin'], {
      home,
      stdin,
      respond: () => [200, { channels: [] }],
    });
    assert.equal(bad.code, 1, url);
    assert.equal(JSON.parse(await readFile(path, 'utf8')).token, TOKEN);
  }
  // Some other service that answers 200 at the same path.
  const other = await cli(['setup', '--url', 'https://other.test', '--token-stdin'], {
    home,
    stdin: TOKEN,
    respond: () => [200, { ok: true }],
  });
  assert.equal(other.code, 1);
  assert.match(other.err[0], /Nothing saved: .*does not answer like TLDR Feed/);
  assert.equal(JSON.parse(await readFile(path, 'utf8')).url, 'https://feed.test:8448');
});

test('skill install copies the skill, links it for Claude and keeps local edits', async () => {
  const home = await tempHome();
  const file = join(home, '.agents', 'skills', 'tldr-feed', 'SKILL.md');
  const link = join(home, '.claude', 'skills', 'tldr-feed');
  const bundled = await readFile(new URL('../skill/SKILL.md', import.meta.url), 'utf8');
  assert.match(bundled, /^---\nname: tldr-feed\ndescription: .+\n---\n/);
  assert.ok(bundled.split('\n').length <= 60);

  const first = await cli(['skill', 'install'], { home });
  assert.equal(first.code, 0);
  assert.match(first.out[0], /^Installed /);
  assert.equal(await readFile(file, 'utf8'), bundled);
  assert.equal(await readlink(link), '../../.agents/skills/tldr-feed');
  assert.equal(await readFile(join(link, 'SKILL.md'), 'utf8'), bundled);
  assert.match((await cli(['skill', 'install'], { home })).out[0], /^Up to date/);

  await writeFile(file, `${bundled}\nMy note\n`);
  const kept = await cli(['skill', 'install'], { home });
  assert.equal(kept.code, 1);
  assert.match(kept.err[0], /edited locally; pass --force/);
  assert.match(await readFile(file, 'utf8'), /My note/);
  assert.equal((await cli(['skill', 'install', '--force'], { home })).code, 0);
  assert.equal(await readFile(file, 'utf8'), bundled);

  // A skill some other tool put there is not ours to replace either.
  const other = await tempHome();
  await mkdir(join(other, '.agents', 'skills', 'tldr-feed'), { recursive: true });
  await writeFile(join(other, '.agents', 'skills', 'tldr-feed', 'SKILL.md'), 'theirs');
  assert.equal((await cli(['skill', 'install'], { home: other })).code, 1);
  const linked = await tempHome();
  await mkdir(join(linked, '.claude', 'skills'), { recursive: true });
  await symlink('/somewhere/else', join(linked, '.claude', 'skills', 'tldr-feed'));
  assert.match((await cli(['skill', 'install'], { home: linked })).err[0], /links elsewhere/);
  assert.equal((await cli(['skill', 'install', '--force'], { home: linked })).code, 0);
});

test('help lists every command and the version matches the package', async () => {
  const help = await cli(['--help']);
  for (const word of ['feed', 'search', 'get', 'transcript', 'channels', 'setup', 'skill install'])
    assert.ok(help.out[0].includes(`tldr ${word}`), word);
  const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.deepEqual((await cli(['--version'])).out, [manifest.version]);
});
