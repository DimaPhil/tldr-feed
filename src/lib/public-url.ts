import { BlockList, isIP } from 'node:net';

/** Addresses that are this machine, a private network or not a single server at all. */
const PRIVATE = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 3],
] as const)
  PRIVATE.addSubnet(network, prefix, 'ipv4');
// IPv4-mapped addresses (`::ffff:a.b.c.d`) are judged by the IPv4 list.
for (const [network, prefix] of [
  // Unspecified, loopback and the IPv4-compatible form (`::a.b.c.d`).
  ['::', 96],
  // NAT64: an IPv4 address behind a prefix.
  ['64:ff9b::', 96],
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
] as const)
  PRIVATE.addSubnet(network, prefix, 'ipv6');

/** Names that resolve inside a network, never on the internet. */
const PRIVATE_NAME = /(^|\.)(localhost|local|internal)$/u;

/**
 * Whether a URL's host is this machine or inside a private network: loopback, private and
 * link-local IP literals (IPv4, IPv6 and IPv4 written as IPv6), `localhost`, and names without a
 * domain. Takes `URL.hostname`, where every spelling of an IP address is already the usual one.
 * A public name that resolves to a private address is not caught: nothing is resolved here.
 */
export function isPrivateHost(hostname: string): boolean {
  const host = hostname
    .toLowerCase()
    .replace(/^\[|\]$/gu, '')
    .replace(/\.$/u, '');
  const family = isIP(host);
  if (family !== 0) return PRIVATE.check(host, family === 4 ? 'ipv4' : 'ipv6');
  return !host.includes('.') || PRIVATE_NAME.test(host);
}

/** The URL when it is http(s) to a public server; throws for anything else. */
export function publicHttpUrl(value: string | URL): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Not a URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    throw new Error(`Not an http(s) address: ${url.protocol}`);
  if (isPrivateHost(url.hostname)) throw new Error(`Not a public address: ${url.hostname}`);
  return url;
}
