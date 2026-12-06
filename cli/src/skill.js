import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { home } from './config.js';

const NAME = 'tldr-feed';
const MARKER = '.tldr-cli-managed.json';
const LINK_TARGET = `../../.agents/skills/${NAME}`;
const BUNDLED = fileURLToPath(new URL('../skill/SKILL.md', import.meta.url));

const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const missing = (error) => {
  if (error.code === 'ENOENT') return undefined;
  throw error;
};

/**
 * Copies the bundled skill to `~/.agents/skills/tldr-feed` and links `~/.claude/skills/tldr-feed`
 * to it. A skill this command did not write, or one edited since, is replaced only with `force`.
 */
export async function installSkill({ env = process.env, force = false, source = BUNDLED } = {}) {
  const directory = join(home(env), '.agents', 'skills', NAME);
  const file = join(directory, 'SKILL.md');
  const link = join(home(env), '.claude', 'skills', NAME);
  const bundled = await readFile(source, 'utf8');

  const installed = await readFile(file, 'utf8').catch(missing);
  const changed = installed !== bundled;
  if (installed !== undefined && changed && !force) {
    const marker = await readFile(join(directory, MARKER), 'utf8').catch(missing);
    let hash;
    try {
      hash = JSON.parse(marker ?? 'null')?.hash;
    } catch {
      // An unreadable marker counts as none.
    }
    if (hash !== sha256(installed))
      throw new Error(`${file} was edited locally; pass --force to replace it`);
  }

  const existing = await lstat(link).catch(missing);
  const linked = existing?.isSymbolicLink() && (await readlink(link)) === LINK_TARGET;
  if (existing && !linked) {
    if (!existing.isSymbolicLink())
      throw new Error(`${link} exists and is not a link; move it away first`);
    if (!force) throw new Error(`${link} links elsewhere; pass --force to replace it`);
    await rm(link);
  }

  if (changed) {
    await mkdir(directory, { recursive: true });
    await writeFile(file, bundled);
    await writeFile(join(directory, MARKER), `${JSON.stringify({ hash: sha256(bundled) })}\n`);
  }
  if (!linked) {
    await mkdir(dirname(link), { recursive: true });
    await symlink(LINK_TARGET, link, 'dir');
  }
  return { directory, link, changed: changed || !linked };
}
