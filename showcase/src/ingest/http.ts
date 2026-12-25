import { createHash, timingSafeEqual } from 'node:crypto';
import type { ErrorCode } from '@tldr-feed/showcase-contract';
import type { z } from 'zod';

const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'x-robots-tag': 'noindex, nofollow',
};

export const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });

const STATUS: Record<ErrorCode, number> = {
  unauthorized: 401,
  not_found: 404,
  invalid_request: 400,
  unsupported_contract: 400,
  payload_too_large: 413,
  slug_reserved: 409,
  slug_taken: 409,
  tenant_deleted: 410,
  stale_revision: 409,
  digest_conflict: 409,
  missing_assets: 422,
  asset_invalid: 422,
  invalidation_failed: 503,
  internal: 500,
};

/** A refusal the publisher is told about, in the contract's error envelope. */
export class ApiError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly extra: { currentRevision?: number; missing?: string[] } = {},
  ) {
    super(message);
  }

  response(): Response {
    return jsonResponse(
      { error: { code: this.code, message: this.message, ...this.extra } },
      STATUS[this.code],
    );
  }
}

/**
 * Whether the request carries an ingest key. The key is never stored: its SHA-256 is compared with
 * the configured digests, each in constant time and all of them every time, so the answer takes as
 * long for a wrong key as for the key in rotation.
 */
export function bearerAuthorized(header: string | null, digests: readonly string[]): boolean {
  const match = /^Bearer ([\x21-\x7e]+)$/.exec(header ?? '');
  const given = createHash('sha256')
    .update(match?.[1] ?? '')
    .digest();
  let ok = false;
  for (const digest of digests) {
    if (!/^[0-9a-f]{64}$/.test(digest)) continue;
    if (timingSafeEqual(given, Buffer.from(digest, 'hex'))) ok = true;
  }
  return ok && match !== null;
}

/** The request's body, refused as soon as it is known to be larger than `limit` bytes. */
export async function readBody(request: Request, limit: number): Promise<Uint8Array> {
  const tooLarge = () =>
    new ApiError('payload_too_large', `the body may be at most ${limit} bytes`);
  const declared = Number(request.headers.get('content-length') ?? Number.NaN);
  if (Number.isFinite(declared) && declared > limit) throw tooLarge();
  if (!request.body) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = request.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw tooLarge();
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return bytes;
}

export async function readJson(request: Request, limit: number): Promise<unknown> {
  const bytes = await readBody(request, limit);
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new ApiError('invalid_request', 'the body is not JSON');
  }
}

export function parseWith<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  const problems = parsed.error.issues
    .slice(0, 5)
    .map((issue) => `${issue.path.join('.') || 'body'}: ${issue.message}`);
  throw new ApiError('invalid_request', problems.join('; '));
}

/** `?revision=N` of a `DELETE`. */
export function revisionOf(request: Request): number {
  const value = new URL(request.url).searchParams.get('revision') ?? '';
  const revision = /^[1-9]\d{0,9}$/.test(value) ? Number(value) : Number.NaN;
  if (!(revision >= 1 && revision <= 2_000_000_000))
    throw new ApiError('invalid_request', 'revision must be a positive integer');
  return revision;
}
