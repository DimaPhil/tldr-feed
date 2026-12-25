import { z } from 'zod';

/** A showcase's subdomain label: 3–32 characters. */
export const SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{1,30}[a-z0-9])$/;

/** Labels that are, or may become, part of the platform itself. */
export const RESERVED_SLUGS: readonly string[] = [
  'www',
  'ingest',
  'publish',
  'api',
  'admin',
  'assets',
  'media',
  'cdn',
  'static',
  'preview',
  'status',
  'docs',
  'mail',
  'auth',
  'login',
];

export type SlugProblem = 'format' | 'reserved';

/** Why a label cannot be a showcase's subdomain, or null when it can. */
export function slugProblem(slug: string): SlugProblem | null {
  // `xn--` labels are punycode: a browser shows them as other characters.
  if (!SLUG_PATTERN.test(slug) || slug.startsWith('xn--')) return 'format';
  return RESERVED_SLUGS.includes(slug) ? 'reserved' : null;
}

export const tenantSlug = z.string().superRefine((value, ctx) => {
  const problem = slugProblem(value);
  if (problem === 'format')
    ctx.addIssue({
      code: 'custom',
      message: 'must be 3–32 lowercase letters, digits or hyphens, not starting or ending with one',
    });
  if (problem === 'reserved') ctx.addIssue({ code: 'custom', message: 'is a reserved name' });
});

/**
 * The showcase a request's host names, or null when the host is not `<slug>.<baseDomain>`: the
 * apex, a deeper subdomain, another domain, a reserved or malformed label. A port is ignored.
 */
export function slugOfHost(host: string, baseDomain: string): string | null {
  const name = host.trim().toLowerCase().replace(/:\d+$/, '').replace(/\.$/, '');
  const suffix = `.${baseDomain.toLowerCase()}`;
  if (!name.endsWith(suffix)) return null;
  const label = name.slice(0, -suffix.length);
  return slugProblem(label) === null ? label : null;
}

/** An entry's readable URL part: `/p/<slug>-<key>`. */
export const ENTRY_SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const ENTRY_SLUG_MAX = 80;

const CYRILLIC: Record<string, string> = {
  а: 'a',
  б: 'b',
  в: 'v',
  г: 'g',
  ґ: 'g',
  д: 'd',
  е: 'e',
  ё: 'e',
  є: 'ye',
  ж: 'zh',
  з: 'z',
  и: 'i',
  і: 'i',
  ї: 'yi',
  й: 'y',
  к: 'k',
  л: 'l',
  м: 'm',
  н: 'n',
  о: 'o',
  п: 'p',
  р: 'r',
  с: 's',
  т: 't',
  у: 'u',
  ф: 'f',
  х: 'kh',
  ц: 'ts',
  ч: 'ch',
  ш: 'sh',
  щ: 'shch',
  ъ: '',
  ы: 'y',
  ь: '',
  э: 'e',
  ю: 'yu',
  я: 'ya',
};

/** A URL part made from a title: transliterated, lowercase, hyphenated; `post` when nothing is left. */
export function entrySlug(title: string): string {
  const latin = [...title.toLowerCase()]
    .map((char) => CYRILLIC[char] ?? char)
    .join('')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '');
  const slug = latin
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, ENTRY_SLUG_MAX)
    .replace(/-+$/, '');
  return slug || 'post';
}

export const ITEM_KEY_PATTERN = /^[0-9a-f]{16}$/;

/** The path of an entry on its showcase. */
export const entryPath = (entry: { slug: string; key: string }): string =>
  `/p/${entry.slug}-${entry.key}`;

/**
 * The key in an entry's URL part (`<slug>-<key>`). Only the key identifies the entry, so a link
 * keeps working after a retitle changes the slug.
 */
export function keyOfEntryPath(slugKey: string): string | null {
  const key = slugKey.slice(-16);
  const rest = slugKey.slice(0, -16);
  if (!ITEM_KEY_PATTERN.test(key)) return null;
  return rest === '' || rest.endsWith('-') ? key : null;
}
