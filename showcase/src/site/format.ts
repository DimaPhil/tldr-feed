import type { SiteConfig } from '@tldr-feed/showcase-contract';

/** A date as the site's locale writes it. UTC, so the server and the browser print the same. */
export function formatDate(iso: string, locale: string): string {
  try {
    return new Intl.DateTimeFormat(locale, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      timeZone: 'UTC',
    }).format(new Date(iso));
  } catch {
    return iso.slice(0, 10);
  }
}

const two = (value: number) => String(value).padStart(2, '0');

/** A position in a video: `m:ss`, or `h:mm:ss` from one hour on. */
export function formatClock(ms: number): string {
  const total = Math.floor(ms / 1000);
  const [h, m, s] = [Math.floor(total / 3600), Math.floor((total % 3600) / 60), total % 60];
  return h > 0 ? `${h}:${two(m)}:${two(s)}` : `${m}:${two(s)}`;
}

/** An amount without noise digits: `400`, `1.5`, `0.25`. */
export function formatAmount(value: number, locale: string): string {
  const digits = value >= 100 ? 0 : value >= 10 ? 1 : 2;
  try {
    return new Intl.NumberFormat(locale, { maximumFractionDigits: digits }).format(value);
  } catch {
    return String(Number(value.toFixed(digits)));
  }
}

const isYouTube = (url: string): boolean => {
  try {
    return /(^|\.)(youtube\.com|youtu\.be)$/.test(new URL(url).hostname);
  } catch {
    return false;
  }
};

const isHttps = (url: string): boolean => {
  try {
    return new URL(url).protocol === 'https:';
  } catch {
    return false;
  }
};

/** A link the site may show for `url` under the showcase's source-link setting, or null. */
export function allowedLink(
  url: string | undefined,
  mode: SiteConfig['item']['sourceLinks'],
): string | null {
  if (!url || mode === 'none' || !isHttps(url)) return null;
  return mode === 'all' || isYouTube(url) ? url : null;
}

/**
 * Where a timestamp leads: the entry's video at that second, or null when the showcase shows no
 * timestamp links, the video may not be linked, or the moment is in another video of the post.
 */
export function timestampHref(
  item: { source: { videoUrl?: string } },
  settings: SiteConfig['item'],
  atMs: number,
  videoNumber?: number,
): string | null {
  if (!settings.timestamps || (videoNumber !== undefined && videoNumber !== 1)) return null;
  const video = allowedLink(item.source.videoUrl, settings.sourceLinks);
  if (!video) return null;
  const seconds = Math.floor(atMs / 1000);
  const url = new URL(video);
  if (isYouTube(video)) url.searchParams.set('t', `${seconds}s`);
  else url.hash = `t=${seconds}`;
  return url.toString();
}

/** Text for XML: the five characters that are markup, and the controls XML cannot carry. */
export const xmlText = (text: string): string =>
  text
    // oxlint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .replace(/[<>&'"]/g, (char) => `&#${char.charCodeAt(0)};`);
