import { createHash } from 'node:crypto';
import type { MediaContentType } from '../../domain/content-type.js';
import {
  type FetchedMedia,
  type FetchedPost,
  type MediaSource,
  mediaKey,
} from '../../domain/models.js';
import { UserError } from '../../lib/errors.js';
import { extractUrls, uniqueStrings } from '../../lib/links.js';

/** The subset of Instagram's logged-out web data this source reads. */
export interface IgUser {
  /** The account id the timeline query takes; it survives a rename. */
  id?: string;
  username?: string;
  full_name?: string | null;
  is_private?: boolean | null;
  /** Small picture; the link expires within days. */
  profile_pic_url?: string | null;
}

/** A post as the timeline lists it: neither its time nor a carousel's items. */
export interface IgTimelineNode {
  pk: string;
  code: string;
  caption?: { text?: string | null } | null;
}

interface IgMediaItem {
  /** 1 photo, 2 video or reel, 8 carousel. */
  media_type: number;
  display_uri?: string | null;
  image_versions2?: { candidates?: { url: string }[] | null } | null;
  video_versions?: { url: string }[] | null;
}

/** One post in full; its media links are signed and expire within days. */
export interface IgPost extends IgMediaItem {
  code: string;
  taken_at: number;
  carousel_media?: IgMediaItem[] | null;
}

/** What a listed post lacks. Holds no expiring link, so it can be kept. */
export interface IgPostDetails {
  publishedAt: Date;
  media: FetchedMedia[];
}

const CAROUSEL = 8;
const CONTENT_TYPES = new Map<number, MediaContentType>([
  [1, 'image'],
  [2, 'video'],
]);

interface Item {
  media: FetchedMedia;
  /** Signed link to the file itself. */
  file: string | null;
}

/** A post's photos and videos in order, numbered as in Instagram's own `img_index` links. */
function items(post: IgPost): Item[] {
  const url = instagramPostUrl(post.code);
  const carousel = post.carousel_media ?? [];
  return (carousel.length > 0 ? carousel : [post]).flatMap((item, index): Item[] => {
    const contentType = CONTENT_TYPES.get(item.media_type);
    if (!contentType) return [];
    const link = carousel.length > 0 ? `${url}?img_index=${index + 1}` : url;
    const image = item.image_versions2?.candidates?.[0]?.url ?? item.display_uri;
    return [
      {
        media: {
          contentType,
          url: link,
          // Redirects to the post's cover through a fresh link; the CDN's own links expire.
          thumbnailUrl: `${url}media/?size=m`,
          source: { kind: 'instagram', uri: link },
        },
        file: (contentType === 'video' ? item.video_versions?.[0]?.url : image) ?? null,
      },
    ];
  });
}

/** Throws on an incomplete answer: stored as it is, the post would lack media or be dropped. */
export function instagramDetails(post: IgPost): IgPostDetails {
  if (!post.code || !Number.isFinite(post.taken_at))
    throw new Error('Instagram answered without a post’s time');
  if (post.media_type === CAROUSEL && !post.carousel_media?.length)
    throw new Error('Instagram answered without a carousel’s items');
  return {
    publishedAt: new Date(post.taken_at * 1000),
    media: items(post).map((item) => item.media),
  };
}

/** Direct links to a post's files, by the identity (`mediaKey`) of the stored media. */
export function instagramFiles(post: IgPost): Map<string, MediaSource> {
  return new Map(
    items(post).flatMap(({ media, file }) =>
      file ? [[mediaKey(media.source), { kind: 'http', uri: file }] as const] : [],
    ),
  );
}

export function instagramPost(node: IgTimelineNode, details: IgPostDetails): FetchedPost {
  const text = node.caption?.text?.trim() ?? '';
  return {
    externalId: node.pk,
    publishedAt: details.publishedAt,
    text,
    url: instagramPostUrl(node.code),
    links: uniqueStrings(extractUrls(text)),
    media: details.media,
  };
}

function instagramPostUrl(code: string): string {
  return `https://www.instagram.com/p/${code}/`;
}

/** Change marker of a newest page: its posts in order, so pinned posts can't hide a new one. */
export function instagramMarker(nodes: IgTimelineNode[]): string {
  return createHash('sha256')
    .update(nodes.map((node) => node.pk).join(','))
    .digest('base64url')
    .slice(0, 22);
}

const JSON_SCRIPT = /<script\b[^>]*\btype="application\/json"[^>]*>(.*?)<\/script>/gs;

/** The account a profile page embeds, spread over several query results; null when it has none. */
export function instagramUser(html: string): IgUser | null {
  const found: IgUser[] = [];
  for (const [, json] of html.matchAll(JSON_SCRIPT)) {
    if (!json!.includes('xig_user_by_username')) continue;
    try {
      collectUsers(JSON.parse(json!), found);
    } catch {
      // Not the data this source reads.
    }
  }
  // A result that leaves a field out must not undo another's, least of all `is_private`.
  const known = found.flatMap((user) =>
    Object.entries(user).filter(([, value]) => value !== null && value !== undefined),
  );
  return found.length > 0 ? Object.fromEntries(known) : null;
}

function collectUsers(value: unknown, found: IgUser[]): void {
  if (typeof value !== 'object' || value === null) return;
  for (const [key, child] of Object.entries(value)) {
    if (key === 'xig_user_by_username' && child) found.push(child as IgUser);
    else collectUsers(child, found);
  }
}

/** First path segments that are not accounts. */
const RESERVED = new Set([
  'accounts',
  'direct',
  'explore',
  'p',
  'reel',
  'reels',
  'share',
  'stories',
  'tv',
]);
const PROFILE_URL = /^(?:https?:\/\/)?(?:www\.|m\.)?instagram\.com\/([\w.]{1,30})(?:[/?#].*)?$/i;
const USERNAME = /^@?([\w.]{1,30})$/;

/** Accepts `@username`, `username` and profile URLs; returns the bare username. */
export function instagramUsername(input: string): string {
  const value = input.trim();
  const username = (PROFILE_URL.exec(value) ?? USERNAME.exec(value))?.[1]?.toLowerCase();
  if (
    !username ||
    !/\w/.test(username) ||
    username.endsWith('instagram.com') ||
    RESERVED.has(username)
  )
    throw new UserError('Enter the Instagram @username or profile URL');
  return username;
}
