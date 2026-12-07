import { readFile } from 'node:fs/promises';
import { text } from 'node:stream/consumers';
import { apiGet } from './api.js';
import { HELP, UsageError, parseCommand } from './args.js';
import { loadConfig, normalizeUrl, saveConfig } from './config.js';
import { formatChannels, formatPosts } from './format.js';
import { installSkill } from './skill.js';

const json = (value) => JSON.stringify(value, null, 2);

/**
 * Runs one command; resolves to the exit code (0 ok, 1 failure, 2 usage).
 * @param {string[]} argv arguments after the program name
 * @param {object} [io] replaceable surroundings, for tests
 */
export async function run(argv, io = {}) {
  const {
    env = process.env,
    out = (line) => console.log(line),
    err = (line) => console.error(line),
    readStdin = () => text(process.stdin),
    fetch: fetchImpl = fetch,
  } = io;
  try {
    const { command, args, options } = parseCommand(argv);
    const get = async (path, params) => apiGet(await loadConfig(env), path, params, fetchImpl);

    if (command === 'help') out(HELP);
    else if (command === 'version') {
      const manifest = await readFile(new URL('../package.json', import.meta.url), 'utf8');
      out(JSON.parse(manifest).version);
    } else if (command === 'feed' || command === 'search') {
      const { since, channel, limit, cursor } = options;
      const page = await get('/posts', { q: args[0], since, channel, limit, cursor });
      if (options.json) out(json(page));
      else {
        out(formatPosts(page.posts));
        if (page.nextCursor) err(`More: repeat with --cursor '${page.nextCursor}'`);
      }
    } else if (command === 'get') {
      const post = await get(`/posts/${args[0]}`);
      if (options.json) out(json(post));
      else if (post.markdown) out(post.markdown.trimEnd());
      else throw new Error(`Post ${post.id} has no analysis yet (status: ${post.status})`);
    } else if (command === 'transcript') {
      const transcript = await get(`/posts/${args[0]}/transcript`).catch((error) => {
        if (error.status !== 404 || !error.message.startsWith('Not found')) throw error;
        throw new Error(`Post ${args[0]} has no transcript (only videos analysed as articles do)`, {
          cause: error,
        });
      });
      out(options.json ? json(transcript) : transcript.markdown.trimEnd());
    } else if (command === 'channels') {
      const result = await get('/channels');
      out(options.json ? json(result) : formatChannels(result.channels));
    } else if (command === 'setup') {
      const config = { url: normalizeUrl(options.url), token: (await readStdin()).trim() };
      if (!config.token) throw new Error('No token on standard input');
      if (/\s/.test(config.token)) throw new Error('Nothing saved: the token contains whitespace');
      // Saved only once the server accepts it, so a typo never replaces a working setup.
      const { channels } = await apiGet(config, '/channels', {}, fetchImpl).catch((error) => {
        throw new Error(`Nothing saved: ${error.message}`, { cause: error });
      });
      if (!Array.isArray(channels))
        throw new Error(`Nothing saved: ${config.url} does not answer like TLDR Feed`);
      const path = await saveConfig(config, env);
      out(`Saved ${path}; the API answers (${channels.length} channels).`);
    } else if (command === 'skill install') {
      const { directory, link, changed } = await installSkill({ env, force: options.force });
      out(`${changed ? 'Installed' : 'Up to date:'} ${directory} (linked from ${link})`);
    }
    return 0;
  } catch (error) {
    if (error instanceof UsageError) {
      err(`tldr: ${error.message}; see tldr --help`);
      return 2;
    }
    err(`tldr: ${error?.message ?? error}`);
    return 1;
  }
}
