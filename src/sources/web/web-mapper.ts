import type { MediaContentType } from '../../domain/content-type.js';
import type { FetchedMedia, FetchedPost } from '../../domain/models.js';
import { UserError } from '../../lib/errors.js';

const IMAGE = /\.(?:avif|gif|jpe?g|png|webp)$/i;
const AUDIO = /\.(?:aac|flac|m4a|mp3|oga|ogg|opus|wav)$/i;
const YOUTUBE_ID = /^[\w-]{11}$/;
const YOUTUBE_HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com']);

/**
 * A saved link as a post: one media item Media Ingest fetches itself, either a direct media
 * file or a public page with one embedded video (Media Ingest extracts it). A YouTube video
 * keeps YouTube's own source kind (captions, seekable timestamps). The post is keyed by its
 * link, so saving it twice to one collection keeps one copy.
 */
export function webPost(input: string, now: Date): FetchedPost {
  const url = parseLink(input);
  const video = youtubeVideoId(url);
  if (video) {
    const watch = `https://www.youtube.com/watch?v=${video}`;
    return post(video, watch, now, {
      contentType: 'video',
      url: watch,
      thumbnailUrl: `https://i.ytimg.com/vi/${video}/mqdefault.jpg`,
      source: { kind: 'youtube', uri: watch },
    });
  }
  const link = url.href;
  return post(link, link, now, {
    contentType: linkContentType(url),
    url: link,
    source: { kind: 'http', uri: link },
  });
}

function post(externalId: string, url: string, now: Date, media: FetchedMedia): FetchedPost {
  // The text stays empty: the media analysis is the post's summary.
  return { externalId, publishedAt: now, text: '', url, links: [url], media: [media] };
}

/** An absolute http(s) link; a bare `example.com/talk` is taken as https. */
function parseLink(input: string): URL {
  const text = input.trim();
  if (!text) throw new UserError('Enter a link');
  let url: URL;
  try {
    url = new URL(/^[a-z][\w+.-]*:/i.test(text) ? text : `https://${text}`);
  } catch {
    throw new UserError('Not a valid link');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:')
    throw new UserError('Only http and https links can be saved');
  if (!url.hostname.includes('.') && !url.hostname.startsWith('['))
    throw new UserError('Not a public link');
  if (url.username || url.password) throw new UserError('Links with credentials are not saved');
  url.hash = '';
  return url;
}

function youtubeVideoId(url: URL): string | null {
  const host = url.hostname.toLowerCase();
  const [first = '', second = ''] = url.pathname.split('/').filter(Boolean);
  const id =
    host === 'youtu.be'
      ? first
      : !YOUTUBE_HOSTS.has(host)
        ? null
        : first === 'watch'
          ? url.searchParams.get('v')
          : ['shorts', 'live', 'embed'].includes(first)
            ? second
            : null;
  return id && YOUTUBE_ID.test(id) ? id : null;
}

/** By file extension; a page (no media extension) is taken as a video page. */
function linkContentType(url: URL): MediaContentType {
  if (IMAGE.test(url.pathname)) return 'image';
  if (AUDIO.test(url.pathname)) return 'audio';
  return 'video';
}
