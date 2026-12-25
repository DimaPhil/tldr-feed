import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const { ignoreCommand } = JSON.parse(
  readFileSync(path.join(import.meta.dirname, '..', 'vercel.json'), 'utf8'),
) as { ignoreCommand: string };

/** A throwaway repository laid out like this one: the app in `showcase/`, the rest around it. */
const root = mkdtempSync(path.join(tmpdir(), 'showcase-ignore-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const git = (...args: string[]): string => {
  const run = spawnSync(
    'git',
    [
      '-c',
      'user.name=test',
      '-c',
      'user.email=test@example.test',
      '-c',
      'commit.gpgsign=false',
      ...args,
    ],
    { cwd: root, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } },
  );
  if (run.status !== 0) throw new Error(`git ${args.join(' ')}: ${run.stderr}`);
  return run.stdout.trim();
};

/** Changes one file and commits it; answers the commit before the change. */
function commit(file: string): string {
  const before = git('rev-parse', 'HEAD');
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), `${Math.random()}\n`);
  git('add', '-A');
  git('commit', '-q', '-m', `change ${file}`);
  return before;
}

/** Vercel runs the command in the project's root directory and builds unless it exits with 0. */
function builds(previousSha: string | undefined): boolean {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' };
  delete env.VERCEL_GIT_PREVIOUS_SHA;
  if (previousSha !== undefined) env.VERCEL_GIT_PREVIOUS_SHA = previousSha;
  const run = spawnSync('sh', ['-c', ignoreCommand], { cwd: path.join(root, 'showcase'), env });
  expect(run.status).not.toBeNull();
  return run.status !== 0;
}

const WATCHED = [
  'showcase/app/page.tsx',
  'showcase/vercel.json',
  'packages/showcase-contract/src/api.ts',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'package.json',
];

describe('the Vercel ignore command', () => {
  it('builds for every change since the last deployment that the app is built from, and only those', () => {
    git('init', '-q', '-b', 'main');
    for (const file of [...WATCHED, 'src/private-app.ts', 'README.md']) {
      mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      writeFileSync(path.join(root, file), 'first\n');
    }
    git('add', '-A');
    git('commit', '-q', '-m', 'first');

    // Nothing to compare with: a first deployment, or a variable Vercel left empty.
    expect(builds(undefined)).toBe(true);
    expect(builds('')).toBe(true);
    // A commit this clone does not have: a shallow clone, or a rewritten history.
    expect(builds('0123456789abcdef0123456789abcdef01234567')).toBe(true);
    expect(builds('not-a-sha')).toBe(true);

    expect(builds(commit('src/private-app.ts'))).toBe(false);
    expect(builds(commit('README.md'))).toBe(false);
    expect(builds(git('rev-parse', 'HEAD'))).toBe(false);
    for (const file of WATCHED) expect(builds(commit(file)), file).toBe(true);

    // The change is not in the latest commit: comparing `HEAD^` with `HEAD` would skip it.
    const deployed = commit('showcase/app/page.tsx');
    commit('src/private-app.ts');
    expect(builds(git('rev-parse', 'HEAD^'))).toBe(false);
    expect(builds(deployed)).toBe(true);
  });
});
