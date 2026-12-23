import { parseArgs } from 'node:util';

/** Wrong arguments: exit code 2. */
export class UsageError extends Error {}

export const HELP = `tldr: read the TLDR Feed (analysed YouTube, Telegram, X, Instagram and Discord posts and saved web pages)

Usage:
  tldr feed [--since 24h|7d|<ISO>] [--channel <id>] [--limit n] [--json]
  tldr search <query> [--since ...] [--channel <id>] [--limit n] [--json]
  tldr get <id> [--md|--json]        one post; Markdown by default
  tldr transcript <id> [--md|--json] a video's full transcript with timestamps
  tldr channels [--json]
  tldr setup --url <url> --token-stdin
  tldr skill install [--force]       install the agent skill for Claude Code and others
  tldr --help | --version

Lists are newest first, one post per line: id, published (UTC), channel, title.
Only analysed posts are listed. --since counts from the publication time.
--limit is 1..100 (default 20); when more exist, the --cursor to continue is printed.
--json prints the API response as is.

Configuration: ~/.config/tldr-feed/config.json (written by setup), or TLDR_API_URL and
TLDR_API_TOKEN. The token is set in the app: Admin → Integrations → Agent API.`;

const LIST = ['since', 'channel', 'limit', 'cursor', 'json'];
/** Options each command takes, and how many positional arguments. */
export const COMMANDS = {
  feed: { options: LIST, positionals: 0 },
  search: { options: LIST, positionals: 1, usage: 'tldr search <query>' },
  get: { options: ['md', 'json'], positionals: 1, usage: 'tldr get <id>' },
  transcript: { options: ['md', 'json'], positionals: 1, usage: 'tldr transcript <id>' },
  channels: { options: ['json'], positionals: 0 },
  setup: { options: ['url', 'token-stdin'], positionals: 0 },
  'skill install': { options: ['force'], positionals: 0 },
};

const OPTIONS = {
  since: { type: 'string' },
  channel: { type: 'string' },
  limit: { type: 'string' },
  cursor: { type: 'string' },
  url: { type: 'string' },
  'token-stdin': { type: 'boolean' },
  json: { type: 'boolean' },
  md: { type: 'boolean' },
  force: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean', short: 'V' },
};

const positiveInt = (value, name, max = Number.MAX_SAFE_INTEGER) => {
  const number = Number(value);
  if (!/^\d+$/.test(value) || number < 1 || number > max)
    throw new UsageError(
      `${name} must be a whole number${max === Number.MAX_SAFE_INTEGER ? '' : ` from 1 to ${max}`}`,
    );
  return number;
};

/**
 * `24h`, `7d`, `30m`, `2w` back from now, or an ISO 8601 time, as an ISO string.
 * @param {string} value
 * @param {number} now
 */
export function parseSince(value, now = Date.now()) {
  const relative = /^(\d+)([mhdw])$/.exec(value);
  const unit = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 };
  const time = relative ? now - Number(relative[1]) * unit[relative[2]] : Date.parse(value);
  if (Number.isNaN(time) || !(relative || /^\d{4}-\d{2}-\d{2}/.test(value)))
    throw new UsageError('--since takes 30m, 24h, 7d, 2w or an ISO 8601 time');
  return new Date(time).toISOString();
}

/**
 * The command line as a validated command.
 * @param {string[]} argv arguments after the program name
 * @param {number} [now]
 * @returns {{ command: string, args: string[], options: Record<string, any> }}
 */
export function parseCommand(argv, now) {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true });
  } catch (error) {
    throw new UsageError(error.message.split('. ')[0]);
  }
  const { values, positionals } = parsed;
  if (values.help) return { command: 'help', args: [], options: {} };
  if (values.version) return { command: 'version', args: [], options: {} };
  const command = positionals[0] === 'skill' ? positionals.slice(0, 2).join(' ') : positionals[0];
  if (!command) throw new UsageError('a command is required');
  const spec = Object.hasOwn(COMMANDS, command) ? COMMANDS[command] : undefined;
  if (!spec) throw new UsageError(`unknown command "${command}"`);
  const args = positionals.slice(command.split(' ').length);
  if (args.length !== spec.positionals)
    throw new UsageError(
      spec.positionals ? `usage: ${spec.usage}` : `"${command}" takes no arguments`,
    );
  const unknown = Object.keys(values).find((name) => !spec.options.includes(name));
  if (unknown) throw new UsageError(`"${command}" has no option --${unknown}`);

  const options = { ...values };
  if (options.since !== undefined) options.since = parseSince(options.since, now);
  if (options.limit !== undefined) options.limit = positiveInt(options.limit, '--limit', 100);
  if (options.channel !== undefined) options.channel = positiveInt(options.channel, '--channel');
  if (command === 'get' || command === 'transcript') {
    positiveInt(args[0], 'the post id');
    if (options.md && options.json) throw new UsageError('choose one of --md and --json');
  }
  if (command === 'search' && !args[0].trim()) throw new UsageError('the query is empty');
  if (command === 'setup' && !(options.url && options['token-stdin']))
    throw new UsageError('usage: tldr setup --url <url> --token-stdin  (token on standard input)');
  return { command, args, options };
}
