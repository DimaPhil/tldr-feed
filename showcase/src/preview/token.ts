import { createHmac, timingSafeEqual } from 'node:crypto';

/** How long a preview link, and the cookie it sets, lets a visitor in. */
export const PREVIEW_TTL_MS = 24 * 60 * 60 * 1000;
export const PREVIEW_COOKIE = 'showcase_preview';
export const PREVIEW_PARAM = 'preview';

export interface PreviewClaim {
  tenantId: string;
  expiresAt: Date;
}

const sign = (secret: string, body: string): Buffer =>
  createHmac('sha256', secret).update(`v1.${body}`).digest();

/** A token that proves its holder may preview one showcase until `expiresAt`. */
export function mintPreviewToken(secret: string, tenantId: string, expiresAt: Date): string {
  const body = Buffer.from(
    JSON.stringify({ t: tenantId, e: Math.floor(expiresAt.getTime() / 1000) }),
  ).toString('base64url');
  return `v1.${body}.${sign(secret, body).toString('base64url')}`;
}

/**
 * The claim of a token this app signed that has not expired, or null. It says which showcase the
 * token is for; the caller must still check that it is the showcase being asked for.
 */
export function readPreviewToken(
  secret: string | undefined,
  token: string | null | undefined,
  now: Date = new Date(),
): PreviewClaim | null {
  if (!secret || !token || token.length > 512) return null;
  const [version, body, signature, ...rest] = token.split('.');
  if (version !== 'v1' || !body || !signature || rest.length > 0) return null;
  const given = Buffer.from(signature, 'base64url');
  const expected = sign(secret, body);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const claim: unknown = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (typeof claim !== 'object' || claim === null) return null;
    const { t, e } = claim as { t?: unknown; e?: unknown };
    if (typeof t !== 'string' || typeof e !== 'number') return null;
    const expiresAt = new Date(e * 1000);
    return expiresAt.getTime() > now.getTime() ? { tenantId: t, expiresAt } : null;
  } catch {
    return null;
  }
}
