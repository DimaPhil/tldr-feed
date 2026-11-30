const URL_PATTERN = /https?:\/\/[^\s<>"'`)\]]+/gi;
const TRAILING_PUNCTUATION = /[.,;:!?]+$/;

export function extractUrls(text: string): string[] {
  return [...text.matchAll(URL_PATTERN)].map((match) => match[0].replace(TRAILING_PUNCTUATION, ''));
}

export function uniqueStrings(values: Iterable<string | null | undefined>): string[] {
  return [...new Set([...values].filter((value): value is string => Boolean(value)))];
}

/** Only http(s) links are rendered as links; anything else (`javascript:`, `data:`) is dropped. */
export function isHttpUrl(value: string): boolean {
  return /^https?:\/\//i.test(value);
}
