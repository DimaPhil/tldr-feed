const TIMEOUT_MS = 30_000;

/**
 * GET an `/api/v1` path; resolves to the parsed JSON, rejects with a one-line message.
 * @param {{ url: string, token: string }} config
 * @param {string} path
 * @param {Record<string, string | number | undefined>} [params]
 * @param {typeof fetch} [fetchImpl]
 */
export async function apiGet(config, path, params = {}, fetchImpl = fetch) {
  const url = new URL(`${config.url}/api/v1${path}`);
  for (const [name, value] of Object.entries(params))
    if (value !== undefined) url.searchParams.set(name, String(value));
  let response;
  try {
    response = await fetchImpl(url, {
      headers: { Authorization: `Bearer ${config.token}`, Accept: 'application/json' },
      // The token goes only to the configured address, never where a redirect points.
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    const reason = error.name === 'TimeoutError' ? 'timed out' : error.cause?.code || error.message;
    throw new Error(`Cannot reach ${config.url} (${reason})`, { cause: error });
  }
  const body = await response.json().catch(() => null);
  if (response.ok && body) return body;
  if (response.status === 401)
    throw new Error(
      'The API token was rejected; run tldr setup --url <url> --token-stdin with the current one',
    );
  const message = body?.error?.message;
  // `status` lets a command say what a 404 means for it.
  throw Object.assign(
    new Error(
      typeof message === 'string'
        ? `${message} (HTTP ${response.status})`
        : `Unexpected answer from ${config.url} (HTTP ${response.status}); is it a TLDR Feed URL?`,
    ),
    { status: response.status },
  );
}
