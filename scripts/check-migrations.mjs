// Fails when a migration already on origin/main was edited, renamed or deleted, committed or not.
// The runner records only names, so such a change never reaches a database that already ran it.
// CI's `migrations` job does the same against the pull request's base.
import { execFileSync } from 'node:child_process';

const git = (...args) =>
  execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
let base;
for (const ref of ['origin/main', 'main']) {
  try {
    base = git('merge-base', 'HEAD', ref);
    break;
  } catch {
    // try the next ref
  }
}
if (!base) {
  console.log('check-migrations: no origin/main or main here; skipped');
  process.exit(0);
}
const changed = git('diff', '--name-only', '--diff-filter=DMRT', base, '--', 'migrations/');
if (changed) {
  console.error(
    `Migrations already on main changed:\n${changed}\nAdd a new numbered migration instead.`,
  );
  process.exit(1);
}
