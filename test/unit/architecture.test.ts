import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';
import { createContainer } from '../../src/container.js';
import type { Sql } from '../../src/db/client.js';
import type { SecretBox } from '../../src/settings/secret-box.js';

const root = new URL('../../', import.meta.url);
const files = (dir: string): string[] =>
  readdirSync(new URL(dir, root), { recursive: true, encoding: 'utf8' })
    .filter((name) => /\.tsx?$/.test(name))
    .map((name) => `${dir}/${name}`);
const source = (file: string) => readFileSync(new URL(file, root), 'utf8');
const code = (file: string) => source(file).replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');

describe('architecture', () => {
  it('only the composition root constructs services, repos and providers', () => {
    const offenders = files('src')
      .filter((file) => !['src/container.ts', 'src/main.ts'].includes(file))
      .flatMap((file) =>
        [
          ...code(file).matchAll(
            /\bnew (\w+(?:Repo|Provider|Store|Client|Registry|Service|Queue|Monitor|Analyzer|Feed))\(/g,
          ),
        ].map((match) => `${file}: new ${match[1]}`),
      );
    expect(offenders, 'construct these in src/container.ts and pass them in').toEqual([]);
  });

  it('every source folder is registered and parses through a tested, I/O-free mapper', () => {
    const folders = readdirSync(new URL('src/sources', root), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
    const container = createContainer(
      {} as Sql,
      {} as SecretBox,
      loadConfig({ DATABASE_URL: 'postgres://unused' }),
    );
    expect(
      container.sources
        .list()
        .map((provider) => provider.id)
        .toSorted(),
    ).toEqual(folders.toSorted());

    const tests = files('test/unit').map(source).join('\n');
    for (const folder of folders) {
      const mapper = `src/sources/${folder}/${folder}-mapper.ts`;
      expect(code(mapper), `${mapper} must stay I/O-free: fetch in the provider`).not.toMatch(
        /\bfetch\(|from '(\.\.\/\.\.\/(db|settings)\/|\.\.\/\.\.\/lib\/(http|sse)\.js|node:(fs|http|https|net)\b)/,
      );
      expect(tests, `no unit test imports ${mapper}`).toContain(
        `sources/${folder}/${folder}-mapper.js'`,
      );
    }
  });
});
