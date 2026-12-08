import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { COMMANDS as DECLARED, HELP } from '../src/args.js';
import { run } from '../src/cli.js';

const read = (path) => readFile(new URL(path, import.meta.url), 'utf8');
const section = (markdown, heading) =>
  markdown.split(/^## /m).find((part) => part.startsWith(heading)) ?? '';
/** `/posts/{id}` as a matcher for request paths. */
const pattern = (endpoint) => new RegExp(`^/api/v1${endpoint.replace(/\{\w+\}/g, '[^/]+')}$`);

const COMMANDS = Object.keys(DECLARED);
const OFFLINE = ['skill install'];
/** One invocation of each command that reads the API. */
const SAMPLES = {
  feed: ['feed'],
  search: ['search', 'x'],
  get: ['get', '1'],
  transcript: ['transcript', '1'],
  channels: ['channels'],
  setup: ['setup', '--url', 'https://feed.test', '--token-stdin'],
};

test('the skill and README "Agent access" cover every command, and every endpoint has one', async () => {
  const skill = await read('../skill/SKILL.md');
  const readme = section(await read('../../README.md'), 'Agent access');
  for (const command of COMMANDS) {
    assert.ok(HELP.includes(`tldr ${command}`), `HELP in cli/src/args.js lacks tldr ${command}`);
    for (const option of DECLARED[command].options)
      assert.ok(HELP.includes(`--${option}`), `HELP in cli/src/args.js lacks --${option}`);
    if (!OFFLINE.includes(command))
      assert.ok(skill.includes(`tldr ${command}`), `SKILL.md lacks tldr ${command}`);
    assert.ok(readme.includes(`tldr ${command}`), `README "Agent access" lacks tldr ${command}`);
    assert.ok(
      OFFLINE.includes(command) || SAMPLES[command],
      `add a sample invocation of tldr ${command} to SAMPLES in cli/test/contract.test.js`,
    );
  }

  const endpoints = [...readme.matchAll(/^\| `GET \/api\/v1(\S+)`/gm)].map((m) => m[1]);
  const used = new Set();
  const unknown = [];
  for (const argv of Object.values(SAMPLES)) {
    await run(argv, {
      env: {
        HOME: await mkdtemp(join(tmpdir(), 'tldr-contract-')),
        TLDR_API_URL: 'https://feed.test',
        TLDR_API_TOKEN: 't',
      },
      out: () => {},
      err: () => {},
      readStdin: async () => 't',
      // Only request paths are checked: the body is irrelevant, and `run` turns a throw into exit
      // code 1, so misses are collected and asserted below.
      fetch: async (url) => {
        const path = new URL(url).pathname;
        const endpoint = endpoints.find((candidate) => pattern(candidate).test(path));
        if (endpoint) used.add(endpoint);
        else unknown.push(`${argv.join(' ')} → ${path}`);
        return new Response('{}');
      },
    });
  }
  assert.deepEqual(unknown, [], 'requests to endpoints README "Agent access" does not list');
  assert.deepEqual(
    endpoints.filter((endpoint) => !used.has(endpoint)),
    [],
    'endpoints no command reads',
  );
});

test('the CLI stays dependency-free: it installs from a checkout with npm install -g ./cli', async () => {
  const manifest = JSON.parse(await read('../package.json'));
  for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies'])
    assert.deepEqual(Object.keys(manifest[field] ?? {}), [], `cli/package.json has ${field}`);
  const files = (
    await Promise.all(
      ['src', 'bin'].map(async (dir) =>
        (await readdir(new URL(`../${dir}`, import.meta.url), { recursive: true })).map(
          (name) => `${dir}/${name}`,
        ),
      ),
    )
  ).flat();
  for (const file of files.filter((name) => name.endsWith('.js'))) {
    const specifiers = (await read(`../${file}`)).matchAll(
      /\b(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g,
    );
    for (const [, specifier] of specifiers)
      assert.match(
        specifier,
        /^(node:|\.\.?\/)/,
        `${file} imports ${specifier}: cli/ ships without node_modules`,
      );
  }
});
