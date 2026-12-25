/**
 * Headers every response of the app carries. The policy has no `default-src`: it restricts only
 * framing, `<base>` and plugins, so scripts, styles, fonts and images load as before.
 */
export const SECURITY_HEADERS: readonly (readonly [name: string, value: string])[] = [
  ['x-content-type-options', 'nosniff'],
  ['referrer-policy', 'strict-origin-when-cross-origin'],
  ['content-security-policy', "frame-ancestors 'none'; base-uri 'self'; object-src 'none'"],
];
