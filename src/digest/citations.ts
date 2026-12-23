/**
 * How a digest points at its sources. The model never writes links: it cites ids it was given,
 * and the app turns those it knows into links. `[P12]` is a post, `[P12 4:05]` a moment of its
 * video, `[D7]` an earlier digest. One pair of brackets may hold several, and a time alone
 * belongs to the post before it: `[P12 4:05, 6:10; P13]`. An image is `![caption](I3)`.
 */
export type Citation =
  | { kind: 'post'; id: number; seconds: number | null }
  | { kind: 'digest'; id: number };

const BRACKETS = /\[([PD]\d[^\][]*)\]/gu;
const TIME = String.raw`\d+(?::[0-5]\d){1,2}`;
/** An id, a time, or both; of a time range, the start counts. */
const ITEM = new RegExp(
  String.raw`^(?=.)(?:([PD])(\d{1,9}))?(?:(?:^|\s+)(${TIME})(?:\s*[–-]\s*${TIME})?)?$`,
  'u',
);

function parse(inner: string): Citation[] | null {
  const citations: Citation[] = [];
  let post: number | null = null;
  for (const item of inner.split(/[,;]/u)) {
    const match = ITEM.exec(item.trim());
    if (!match) return null;
    const [, kind, digits, time] = match;
    if (kind === 'D') {
      if (time) return null;
      citations.push({ kind: 'digest', id: Number(digits) });
      post = null;
      continue;
    }
    if (digits) post = Number(digits);
    if (post === null) return null;
    const seconds = time ? time.split(':').reduce((sum, part) => sum * 60 + Number(part), 0) : null;
    citations.push({ kind: 'post', id: post, seconds });
  }
  return citations;
}

/** Text split into plain parts and the citations between them. */
export function splitCitations(text: string): (string | Citation[])[] {
  const parts: (string | Citation[])[] = [];
  let end = 0;
  for (const match of text.matchAll(BRACKETS)) {
    const citations = parse(match[1]!);
    if (!citations) continue;
    parts.push(text.slice(end, match.index), citations);
    end = match.index + match[0].length;
  }
  parts.push(text.slice(end));
  return parts;
}

/** Everything a digest cites, in order. */
export const citationsOf = (content: string): Citation[] =>
  splitCitations(content).flatMap((part) => (typeof part === 'string' ? [] : part));

const IMAGE = /!\[[^\]]*\]\(\s*I(\d{1,9})\s*\)/gu;

/** The number of an image reference (`I3`); null for anything else. */
export function imageRef(target: string): number | null {
  const digits = /^I(\d{1,9})$/u.exec(target.trim())?.[1];
  return digits ? Number(digits) : null;
}

/** The images a digest shows, each once, in order. */
export const imageRefsOf = (content: string): number[] => [
  ...new Set([...content.matchAll(IMAGE)].map((match) => Number(match[1]))),
];

/** The text without its citations and images: their ids mean nothing outside the digest. */
export const withoutCitations = (content: string): string =>
  splitCitations(content.replace(IMAGE, ''))
    .map((part) => (typeof part === 'string' ? part.replace(/ +$/u, '') : ''))
    .join('')
    .replace(/\n{3,}/gu, '\n\n');

/** The headline a digest starts with (`# …`), if it does, and the text under it. */
export function splitTitle(content: string): { title: string | null; content: string } {
  const match = /^\s*#[ \t]+(.+?)[ \t#]*(?:\n|$)/u.exec(content);
  if (!match) return { title: null, content: content.trim() };
  const title = withoutCitations(match[1]!)
    .replace(/[*_`]+/gu, '')
    .trim();
  return { title: title || null, content: content.slice(match[0].length).trim() };
}
