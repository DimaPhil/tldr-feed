import { getFromApp } from './self';

/**
 * Whether search engines may list a showcase, as the proxy can learn it.
 *
 * A page cannot set a response header, and the proxy has no data cache to read (Next.js documents
 * both). So the proxy asks the app itself: the showcase's own `/robots.txt` is a cached route
 * which the write that changes the answer expires, and it carries `X-Robots-Tag` exactly when the
 * showcase is hidden. That asks no database. What a live showcase answers is kept in this process
 * for a minute, so a busy showcase costs one such request a minute per server instance; after
 * `indexable` changes, the header of its pages follows within that minute, while `/robots.txt`
 * and the `<meta name="robots">` of the pages change at once.
 */

const KEEP_MS = 60_000;
/** How long a failure stands before the app is asked again. */
const RETRY_MS = 15_000;
const TIMEOUT_MS = 2_000;
const MAX_KEPT = 2_000;

/** `true`: may be listed; `false`: hidden; `null`: could not be learned and was never known. */
type Listed = boolean | null;

const kept = new Map<string, { listed: Listed; until: number }>();
const asking = new Map<string, Promise<Listed>>();

/**
 * Every 404 of this app and every file of a hidden showcase carries `X-Robots-Tag`; an answer
 * without it that is not a 200 came from something else and says nothing about the showcase.
 */
async function ask(
  url: string,
  host: string,
  proxySecret?: string,
): Promise<'listed' | 'hidden' | 'absent'> {
  // The `Host` the routing decision was made on, and no cookie: the public answer, never a preview.
  const { status, headers } = await getFromApp(url, host, TIMEOUT_MS, proxySecret);
  const marked = headers['x-robots-tag'] !== undefined;
  if (status === 200) return marked ? 'hidden' : 'listed';
  if (status === 404 && marked) return 'absent';
  throw new Error(`${url} answered ${status}`);
}

const keep = (key: string, listed: Listed, until: number) => {
  kept.delete(key);
  if (kept.size >= MAX_KEPT) kept.delete(kept.keys().next().value!);
  kept.set(key, { listed, until });
};

/**
 * `true`: the showcase asks to be listed. `false`: it is hidden, or nothing is served there.
 * `null`: the app could not be asked and nothing was known before; the caller then claims nothing.
 *
 * `url` is the showcase's `/robots.txt` at the address this server knows itself by, and `host` the
 * `Host` header of the request being answered.
 */
export function listedBySearchEngines(
  url: string,
  host: string,
  now: number = Date.now(),
  proxySecret?: string,
): Promise<Listed> {
  const key = `${host.toLowerCase()} ${url}`;
  const known = kept.get(key);
  if (known && known.until > now) return Promise.resolve(known.listed);
  let answer = asking.get(key);
  if (!answer) {
    answer = ask(url, host, proxySecret)
      .then(
        (said) => {
          // Nothing served is not kept: a showcase that goes live is asked about at once.
          if (said === 'absent') kept.delete(key);
          else keep(key, said === 'listed', now + KEEP_MS);
          return said === 'listed';
        },
        (error: unknown) => {
          console.error('proxy: could not learn whether a showcase may be listed', error);
          const listed = known?.listed ?? null;
          keep(key, listed, now + RETRY_MS);
          return listed;
        },
      )
      .finally(() => asking.delete(key));
    asking.set(key, answer);
  }
  return answer;
}

/** For tests: forget every answer. */
export function forgetListings(): void {
  kept.clear();
  asking.clear();
}
