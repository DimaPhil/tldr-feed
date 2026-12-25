import {
  ASSET_CONTENT_TYPES,
  type AssetRef,
  type AssetUpload,
  type AssetsMissingResponse,
  CONTRACT_HEADER,
  CONTRACT_VERSION,
  type ConfigPutBody,
  type ItemPutBody,
  type ItemPutResponse,
  type PlatformResponse,
  type PreviewLinkResponse,
  type TenantPutBody,
  type TenantPutResponse,
  type TenantStateResponse,
  assetName,
  assetsMissingResponse,
  configPutResponse,
  errorEnvelope,
  ingestPaths,
  itemDeleteResponse,
  itemPutResponse,
  platformResponse,
  previewLinkResponse,
  tenantDeleteResponse,
  tenantPutResponse,
  tenantStateResponse,
  wireSchemas,
} from '@tldr-feed/showcase-contract';
import type { z } from 'zod';
import { TransientError, UserError, errorMessage, isTransient } from '../lib/errors.js';
import { HttpError, type RequestOptions, fetchTimed, joinUrl } from '../lib/http.js';
import { isPrivateHost } from '../lib/public-url.js';
import type { SettingsReader } from '../settings/settings-store.js';

/**
 * An answer of the ingest API that is not a success, by its error code (`ERROR_CODES` of the
 * contract; `redirect` and `http_<status>` for answers without an envelope).
 */
export class ShowcaseApiError extends HttpError {
  constructor(
    status: number,
    readonly code: string,
    message: string,
    retryAfterMs?: number,
    /** With `stale_revision` and `digest_conflict`: the revision the public app holds. */
    readonly currentRevision?: number,
    /** With `missing_assets`: the `<sha256>.<ext>` names that are not stored. */
    readonly missing: string[] = [],
  ) {
    super(status, message, undefined, retryAfterMs);
    this.name = 'ShowcaseApiError';
  }
}

/** The public app (or its storage) could not be reached at all: no answer, not even an error. */
export class ShowcaseUnreachableError extends TransientError {
  constructor(message: string, options?: ErrorOptions) {
    super(message);
    this.name = 'ShowcaseUnreachableError';
    this.cause = options?.cause;
  }
}

/** A request to the public app; a connection that fails is told apart from an answer. */
async function reach<T>(
  url: string | URL,
  options: RequestOptions,
  read: (response: Response) => Promise<T>,
): Promise<T> {
  try {
    return await fetchTimed(url, options, read);
  } catch (error) {
    if (error instanceof HttpError || !isTransient(error)) throw error;
    throw new ShowcaseUnreachableError(`The showcase is unreachable (${errorMessage(error)})`, {
      cause: error,
    });
  }
}

/** Where one image goes, as `/assets/missing` answered. */
export type UploadTarget = AssetsMissingResponse['missing'][number];

const SERVICE = 'showcase';
const TIMEOUT_MS = 60_000;
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1']);

/** Whether an address names a public app on this machine: development and tests. */
function isLocalApp(value: string | null): boolean {
  try {
    return value !== null && LOCAL_HOSTS.has(new URL(value).hostname);
  } catch {
    return false;
  }
}

/**
 * Only encrypted connections leave the private network, except to a public app on this machine
 * (development and tests).
 */
export function requireSecureUrl(value: string, what: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new UserError(`${what} is not a URL`);
  }
  const local = url.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname);
  if (url.protocol !== 'https:' && !local) throw new UserError(`${what} must be an https URL`);
  if (url.username || url.password) throw new UserError(`${what} must not carry credentials`);
  return url;
}

/** `Retry-After` as seconds or an HTTP date; undefined when absent, unreadable or already over. */
function retryAfterOf(response: Response): number | undefined {
  const value = response.headers.get('retry-after')?.trim();
  if (!value) return undefined;
  const ms = /^\d+(\.\d+)?$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return ms > 0 ? ms : undefined;
}

async function apiError(response: Response): Promise<ShowcaseApiError> {
  const { status } = response;
  // A redirect could carry the key to another host: it is refused, never followed.
  if (status >= 300 && status < 400)
    return new ShowcaseApiError(
      status,
      'redirect',
      `The showcase answered with a redirect (${status})`,
    );
  const body = await response.text().catch(() => '');
  let envelope;
  try {
    envelope = errorEnvelope.safeParse(JSON.parse(body));
  } catch {
    envelope = undefined;
  }
  if (!envelope?.success)
    return new ShowcaseApiError(
      status,
      status === 401 || status === 403 ? 'unauthorized' : `http_${status}`,
      `${status} ${response.statusText} ${body.slice(0, 200)}`.trim(),
      retryAfterOf(response),
    );
  const { code, message, currentRevision, missing } = envelope.data.error;
  return new ShowcaseApiError(
    status,
    code,
    `${code}: ${message}`,
    retryAfterOf(response),
    currentRevision,
    missing,
  );
}

/**
 * The private app's side of the ingest API (`ingest.<domain>/v1/...`): every request goes out, none
 * comes in. Requests carry the ingest key and the contract version; bodies are checked against the
 * contract before they leave and answers after they arrive.
 */
export class ShowcaseClient {
  constructor(private readonly settings: SettingsReader) {}

  /** Whether a URL and a key are set; nothing can be published without them. */
  async isConfigured(): Promise<boolean> {
    const [url, key] = await Promise.all([
      this.settings.get('showcase_url'),
      this.settings.get('showcase_ingest_key'),
    ]);
    return Boolean(url && key);
  }

  /** `GET /v1/platform`: checks the key and tells what the public app accepts. */
  platform(): Promise<PlatformResponse> {
    return this.call('GET', ingestPaths.platform(), undefined, platformResponse);
  }

  /** Creates the showcase in the public app, or changes its subdomain or status. */
  async putTenant(tenantId: string, body: TenantPutBody): Promise<TenantPutResponse> {
    return this.call(
      'PUT',
      ingestPaths.tenant(tenantId),
      wire().tenantPut.parse(body),
      tenantPutResponse,
    );
  }

  /** Removes the showcase from the public app with everything it holds. */
  async deleteTenant(tenantId: string, revision: number): Promise<void> {
    await this.call(
      'DELETE',
      `${ingestPaths.tenant(tenantId)}?revision=${revision}`,
      undefined,
      tenantDeleteResponse,
    );
  }

  async putConfig(tenantId: string, body: ConfigPutBody): Promise<void> {
    await this.call(
      'PUT',
      ingestPaths.config(tenantId),
      wire().configPut.parse(body),
      configPutResponse,
    );
  }

  /** A link that shows the draft site for 24 hours. */
  previewLink(tenantId: string): Promise<PreviewLinkResponse> {
    return this.call('POST', ingestPaths.previewLinks(tenantId), {}, previewLinkResponse);
  }

  /** Which of these images the public app does not hold yet, and where to send each. */
  async assetsMissing(tenantId: string, assets: AssetUpload[]): Promise<UploadTarget[]> {
    const { missing } = await this.call(
      'POST',
      ingestPaths.assetsMissing(tenantId),
      wire().assetsMissing.parse({ assets }),
      assetsMissingResponse,
    );
    return missing;
  }

  /**
   * Sends one image where `/assets/missing` said: straight to object storage with exactly the
   * given headers and no key, or through the ingest API with the key.
   */
  async uploadAsset(
    tenantId: string,
    target: UploadTarget,
    data: Uint8Array<ArrayBuffer>,
  ): Promise<void> {
    if (target.via === 'proxy') return this.putAsset(tenantId, target, data);
    const url = await this.uploadUrl(target.uploadUrl);
    await reach(
      url,
      {
        service: SERVICE,
        method: 'PUT',
        headers: target.headers,
        body: data,
        redirect: 'manual',
        timeoutMs: TIMEOUT_MS,
      },
      async (response) => {
        if (!response.ok) throw await apiError(response);
      },
    );
  }

  /** `PUT /assets/{sha256}.{ext}`: the image's bytes through the ingest API. */
  async putAsset(
    tenantId: string,
    asset: Pick<AssetRef, 'sha256' | 'ext'>,
    data: Uint8Array<ArrayBuffer>,
  ): Promise<void> {
    const { url, headers } = await this.request(ingestPaths.asset(tenantId, assetName(asset)));
    await reach(
      url,
      {
        service: SERVICE,
        method: 'PUT',
        headers: { ...headers, 'content-type': ASSET_CONTENT_TYPES[asset.ext] },
        body: data,
        redirect: 'manual',
        timeoutMs: TIMEOUT_MS,
      },
      async (response) => {
        if (!response.ok) throw await apiError(response);
      },
    );
  }

  /** Publishes an entry at its revision; a repeat of the same write succeeds again. */
  async putItem(tenantId: string, body: ItemPutBody): Promise<ItemPutResponse> {
    return this.call(
      'PUT',
      ingestPaths.item(tenantId, body.item.key),
      wire().itemPut.parse(body),
      itemPutResponse,
    );
  }

  /** Withdraws an entry at a revision, also one the public app never saw. */
  async deleteItem(tenantId: string, key: string, revision: number): Promise<void> {
    await this.call(
      'DELETE',
      `${ingestPaths.item(tenantId, key)}?revision=${revision}`,
      undefined,
      itemDeleteResponse,
    );
  }

  /** One page of what the public app holds for a showcase. */
  state(tenantId: string, cursor: string | null): Promise<TenantStateResponse> {
    const query = cursor === null ? '' : `?cursor=${encodeURIComponent(cursor)}`;
    return this.call(
      'GET',
      `${ingestPaths.state(tenantId)}${query}`,
      undefined,
      tenantStateResponse,
    );
  }

  /**
   * The status a reader gets for a public page, without following redirects or sending the key:
   * how a withdrawal is checked.
   */
  publicStatus(url: string): Promise<number> {
    return fetchTimed(
      requireSecureUrl(url, 'The public address'),
      { service: SERVICE, redirect: 'manual', timeoutMs: 30_000, headers: { accept: 'text/html' } },
      async (response) => {
        await response.body?.cancel();
        return response.status;
      },
    );
  }

  /**
   * Where storage takes an image. The public app names the address, so it is held to what object
   * storage looks like: https on a public server, never this machine or the private network. A
   * public app on this machine (development and tests) may name any http(s) address.
   */
  private async uploadUrl(value: string): Promise<URL> {
    const what = 'The upload URL';
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      throw new UserError(`${what} is not a URL`);
    }
    if (url.username || url.password) throw new UserError(`${what} must not carry credentials`);
    const local = isLocalApp(await this.settings.get('showcase_url'));
    if (url.protocol !== 'https:' && !(local && url.protocol === 'http:'))
      throw new UserError(`${what} must be an https URL`);
    if (!local && isPrivateHost(url.hostname))
      throw new UserError(`${what} must name a public server`);
    return url;
  }

  private async request(path: string): Promise<{ url: string; headers: Record<string, string> }> {
    const base = await this.settings.require('showcase_url', 'Showcase URL');
    const key = await this.settings.require('showcase_ingest_key', 'Showcase ingest key');
    requireSecureUrl(base, 'Showcase URL');
    return {
      url: joinUrl(base, path),
      headers: { authorization: `Bearer ${key}`, [CONTRACT_HEADER]: String(CONTRACT_VERSION) },
    };
  }

  private async call<Schema extends z.ZodType>(
    method: string,
    path: string,
    body: unknown,
    answer: Schema,
  ): Promise<z.infer<Schema>> {
    const { url, headers } = await this.request(path);
    return reach(
      url,
      {
        service: SERVICE,
        method,
        headers: body === undefined ? headers : { ...headers, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: 'manual',
        timeoutMs: TIMEOUT_MS,
      },
      async (response) => {
        if (!response.ok) throw await apiError(response);
        const parsed = answer.safeParse(await response.json().catch(() => null));
        if (!parsed.success)
          throw new ShowcaseApiError(
            response.status,
            'invalid_response',
            `The showcase answered ${method} ${path.split('?')[0]} with something else than the contract says`,
          );
        return parsed.data;
      },
    );
  }
}

/** The request schemas of the contract version this build speaks. */
function wire() {
  const schemas = wireSchemas(CONTRACT_VERSION);
  if (!schemas) throw new Error(`Contract version ${CONTRACT_VERSION} has no schemas`);
  return schemas;
}
