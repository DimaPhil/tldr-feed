import { type FetchedPost, type MediaSource, type Post, mediaKey } from '../../domain/models.js';
import { UserError } from '../../lib/errors.js';
import {
  AVATAR_TIMEOUT_MS,
  HttpError,
  type Image,
  type RequestOptions,
  fetchImage,
  fetchTimed,
  httpError,
} from '../../lib/http.js';
import { logEvent } from '../../lib/log.js';
import { RequestGate } from '../../lib/request-gate.js';
import type { ChannelRef, PostPage, ResolvedChannel, SourceProvider } from '../source-provider.js';
import {
  type IgPost,
  type IgPostDetails,
  type IgTimelineNode,
  type IgUser,
  instagramDetails,
  instagramFiles,
  instagramMarker,
  instagramPost,
  instagramUser,
  instagramUsername,
} from './instagram-mapper.js';

const SITE = 'https://www.instagram.com';
/**
 * Queries of the logged-out web app (`doc_id`), as Instaloader and yt-dlp send them. Instagram
 * retires them now and then; their sources then have the new ids:
 * instaloader/structures.py (`Profile.get_posts`), yt_dlp/extractor/instagram.py (`_real_extract`).
 */
const TIMELINE_QUERY = '28904005159232689';
const POST_QUERY = '27130156389949648';
/** Any value works as long as the header and the form field agree. */
const LSD = 'tldr-feed';
const BROWSER_HEADERS = {
  'user-agent':
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36',
  'accept-language': 'en-US,en;q=0.9',
};

/** Each listed post costs one more request, so a page stays small whatever is asked for. */
const PAGE_SIZE = 20;
const DETAIL_REQUESTS = 4;
/** Posts fingerprinted per change check: more than an account can pin. */
const MARKER_SIZE = 10;
/** An account pins at most three posts; they lead its newest page whatever their age. */
const MAX_PINNED = 3;
/** Instagram names no wait when it refuses anonymous requests. */
const REFUSED_WAIT_MS = 30 * 60_000;
/** Details kept in memory, about the newest page of 100 accounts. */
const DETAILS_KEPT = 2000;

interface Timeline {
  edges: { node: IgTimelineNode }[];
  page_info: { has_next_page: boolean; end_cursor: string | null };
}

/**
 * Public Instagram accounts, read the way the logged-out website does: no account or key. Posts,
 * reels and carousels; no stories. The timeline names neither a post's time nor a carousel's
 * items, so each new post is looked up once.
 */
export class InstagramProvider implements SourceProvider {
  readonly id = 'instagram';
  readonly label = 'Instagram';
  readonly contentTypes = ['text', 'image', 'video'] as const;
  readonly inputHint = '@username or profile URL';
  readonly videoArticles = true;
  private readonly gate = new RequestGate('Instagram');
  /** By post id. A published post keeps its time and items, so syncs look up only new posts. */
  private readonly details = new Map<string, IgPostDetails>();

  constructor(private readonly site = SITE) {}

  async resolve(input: string): Promise<ResolvedChannel> {
    const username = instagramUsername(input);
    const user = await this.profile(username);
    if (!user?.id || !user.username)
      throw new UserError(`Instagram account @${username} not found or not public`);
    if (user.is_private) throw new UserError('Private Instagram accounts are not supported');
    return {
      externalId: user.id,
      handle: `@${user.username}`,
      title: user.full_name || user.username,
      url: `${SITE}/${user.username}/`,
    };
  }

  /** Read from the CDN, whose link is only good for days. */
  async avatarImage(channel: ChannelRef): Promise<Image | null> {
    const user = await this.profile(channel.handle.replace(/^@/, ''));
    // After a rename the old name may belong to somebody else.
    if (user?.id !== channel.externalId || !user.profile_pic_url) return null;
    return fetchImage(user.profile_pic_url, { service: this.id, timeoutMs: AVATAR_TIMEOUT_MS });
  }

  /** The account a profile page shows; null when it shows none. */
  private async profile(username: string): Promise<IgUser | null> {
    const html = await this.request(`/${username}/`, {
      headers: {
        ...BROWSER_HEADERS,
        accept: 'text/html',
        'sec-fetch-dest': 'document',
        'sec-fetch-mode': 'navigate',
        'sec-fetch-site': 'none',
      },
    }).catch((error: unknown) => {
      if (error instanceof HttpError && error.status === 404) return null;
      throw error;
    });
    return html === null ? null : instagramUser(html);
  }

  async fetchPage(channel: ChannelRef, cursor: string | null, limit: number): Promise<PostPage> {
    const { edges, page_info: page } = await this.timeline(
      channel,
      Math.min(limit, PAGE_SIZE),
      cursor,
    );
    const nodes = edges.map((edge) => edge.node);
    const posts = await this.posts(nodes);
    const next = nodes.length > 0 && page.has_next_page ? page.end_cursor : null;
    return {
      posts,
      // Below the pinned posts the order is strict, so any known one ends a sync: the last alone
      // would not do, since a deleted post lets one in that was never stored.
      boundary: nodes.slice(cursor ? 0 : MAX_PINNED).map((node) => node.pk),
      nextCursor: next && next !== cursor ? next : null,
    };
  }

  /** Stored media is named by its place in the post; the links to the files expire. */
  async refreshMedia(_channel: ChannelRef, post: Post): Promise<Map<string, MediaSource>> {
    const current = await this.post(post.externalId);
    if (current === null || current === 'gated')
      throw new UserError('This post is no longer public on Instagram');
    const files = instagramFiles(current);
    if (post.media.some((item) => !files.has(mediaKey(item.source))))
      throw new UserError('Instagram has no file for some of this post’s media');
    return files;
  }

  /** One request per account, without looking up posts; one whose request failed is left out. */
  async latestMarkers(channels: ChannelRef[]): Promise<Map<string, string | null>> {
    const markers = new Map<string, string | null>();
    for (const channel of channels) {
      const page = await this.timeline(channel, MARKER_SIZE, null).catch(() => null);
      if (page)
        markers.set(channel.externalId, instagramMarker(page.edges.map((edge) => edge.node)));
    }
    return markers;
  }

  private async timeline(
    channel: ChannelRef,
    first: number,
    after: string | null,
  ): Promise<Timeline> {
    const data = await this.query<{
      node?: { polaris_ordered_timeline_connection?: Timeline | null } | null;
    }>(TIMELINE_QUERY, {
      id: channel.externalId,
      first,
      after,
      __relay_internal__pv__PolarisSEOIsCrawlerrelayprovider: false,
    });
    const timeline = data.node?.polaris_ordered_timeline_connection;
    if (!timeline) throw new UserError('This Instagram account is no longer public');
    return timeline;
  }

  /** Looks up the listed posts not seen before; one that is not public is left out. */
  private async posts(nodes: IgTimelineNode[]): Promise<FetchedPost[]> {
    const found = new Map<string, IgPostDetails>();
    const missing = nodes.filter((node) => {
      const known = this.details.get(node.pk);
      if (known) found.set(node.pk, known);
      return !known;
    });
    const queue = missing.values();
    let failed = false;
    let gated = 0;
    const lookups = await Promise.allSettled(
      Array.from({ length: DETAIL_REQUESTS }, async () => {
        for (const { pk } of queue) {
          // The page fails as a whole: ask for nothing more.
          if (failed) return;
          try {
            const post = await this.post(pk);
            if (post === 'gated') gated++;
            if (post === null || post === 'gated') {
              logEvent('warn', 'instagram.skipped_post', { postId: pk });
              continue;
            }
            found.set(pk, instagramDetails(post));
          } catch (error) {
            failed = true;
            throw error;
          }
        }
      }),
    );
    for (const [pk, details] of found) this.remember(pk, details);
    const failure = lookups.find((lookup) => lookup.status === 'rejected');
    if (failure) throw failure.reason;
    if (nodes.length > 0 && found.size === 0 && gated === 0)
      throw new Error('Instagram listed posts but returned none of them');
    return nodes.flatMap((node) => {
      const details = found.get(node.pk);
      return details ? [instagramPost(node, details)] : [];
    });
  }

  /** The details used last are dropped last. */
  private remember(pk: string, details: IgPostDetails): void {
    this.details.delete(pk);
    this.details.set(pk, details);
    if (this.details.size > DETAILS_KEPT) this.details.delete(this.details.keys().next().value!);
  }

  /** Null when the post is gone, `gated` when it is shown only to people who logged in. */
  private async post(pk: string): Promise<IgPost | 'gated' | null> {
    const data = await this.query<{
      xig_polaris_media?: { if_not_gated_logged_out?: IgPost | null } | null;
    }>(POST_QUERY, { media_id: pk });
    const media = data.xig_polaris_media;
    if (media === undefined) throw new Error('Instagram answered without the post');
    return media && (media.if_not_gated_logged_out ?? 'gated');
  }

  private async query<T>(id: string, variables: Record<string, unknown>): Promise<T> {
    const body = await this.request('/api/graphql', {
      method: 'POST',
      headers: {
        ...BROWSER_HEADERS,
        'x-fb-lsd': LSD,
        'sec-fetch-dest': 'empty',
        'sec-fetch-mode': 'cors',
        'sec-fetch-site': 'same-origin',
      },
      body: new URLSearchParams({ doc_id: id, variables: JSON.stringify(variables), lsd: LSD }),
    });
    const { data, errors } = JSON.parse(body) as {
      data?: T | null;
      errors?: { message?: string }[];
    };
    if (errors?.length || !data)
      throw new Error(`Instagram: ${errors?.[0]?.message ?? 'empty answer'}`);
    return data;
  }

  private request(path: string, options: RequestOptions): Promise<string> {
    return this.gate.run(() =>
      fetchTimed(`${this.site}${path}`, { ...options, service: this.id }, async (response) => {
        const error = response.ok ? null : await httpError(response);
        if (error ? [401, 403, 429].includes(error.status) : refused(response, options.method)) {
          await response.body?.cancel().catch(() => {});
          throw new HttpError(
            429,
            'Instagram refused the request',
            undefined,
            error?.retryAfterMs ?? REFUSED_WAIT_MS,
          );
        }
        if (error) throw error;
        return response.text();
      }),
    );
  }
}

/** A successful answer that still is a refusal: the login or checkpoint page, or a page for data. */
function refused(response: Response, method: string | undefined): boolean {
  const { pathname } = new URL(response.url || SITE);
  return (
    /^\/(?:accounts|challenge)\//.test(pathname) ||
    (method === 'POST' && Boolean(response.headers.get('content-type')?.includes('text/html')))
  );
}
