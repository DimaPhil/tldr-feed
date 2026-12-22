import type { FetchedPost } from '../../domain/models.js';
import { UserError } from '../../lib/errors.js';
import { HttpError, fetchJson } from '../../lib/http.js';
import { RequestGate } from '../../lib/request-gate.js';
import type { ChannelToggle } from '../channel-options.js';
import type { ChannelRef, PostPage, ResolvedChannel, SourceProvider } from '../source-provider.js';
import { type FxTimelineEntry, type FxUser, xHandle, xPageMarker, xPosts } from './x-mapper.js';

/** Public FxTwitter API: no account or key; media links point at X's own CDN. */
const API = 'https://api.fxtwitter.com/2';

interface ProfileResponse {
  user?: FxUser;
}

interface TimelineResponse {
  results?: FxTimelineEntry[];
  cursor?: { bottom?: string | null };
}

/** Posts fingerprinted per change check; enough that a pinned post can't hide new ones. */
const MARKER_SIZE = 10;

const TOGGLES = [
  {
    key: 'reposts',
    label: 'Include reposts',
    tip: 'Also keep posts this account reposts from others',
  },
] as const satisfies readonly ChannelToggle[];

/**
 * X accounts through FxTwitter. Own posts and self-threads, plus reposts when the channel opts
 * in; replies to others are skipped.
 * Photos and videos go to Media Ingest as direct CDN links. FxTwitter has no cheaper change
 * check, so `latestMarkers` reads each newest page: the same request a sync starts with, but an
 * unchanged account then costs no database work (one extra request only when it changed).
 */
export class XProvider implements SourceProvider {
  readonly id = 'x';
  readonly label = 'X';
  readonly contentTypes = ['text', 'image', 'video'] as const;
  readonly inputHint = '@handle or profile URL';
  readonly toggles = TOGGLES;
  private readonly gate = new RequestGate('X');

  constructor(
    private readonly api = API,
    private readonly now: () => number = Date.now,
  ) {}

  async resolve(input: string): Promise<ResolvedChannel> {
    const user = await this.profile(xHandle(input));
    if (user.protected) throw new UserError('Protected X accounts are not supported');
    return {
      externalId: user.id,
      handle: `@${user.screen_name}`,
      title: user.name || user.screen_name,
      url: `https://x.com/${user.screen_name}`,
      ...(user.avatar_url ? { avatarUrl: user.avatar_url } : {}),
    };
  }

  async fetchPage(channel: ChannelRef, cursor: string | null, limit: number): Promise<PostPage> {
    const params = new URLSearchParams({
      count: String(Math.min(limit, 100)),
      groupthreads: 'true',
    });
    if (cursor) params.set('cursor', cursor);
    const page = await this.get<TimelineResponse>(
      `/profile/${encodeURIComponent(bareHandle(channel))}/statuses?${params}`,
    );
    const entries = page.results ?? [];
    const next = page.cursor?.bottom ?? null;
    const { reposts = false } = channel;
    const posts = xPosts(entries, channel.externalId, {
      reposts,
      newest: cursor ? null : new Date(this.now()),
    });
    return {
      posts,
      boundary: syncBoundary(posts, entries),
      nextCursor: entries.length > 0 && next !== cursor ? next : null,
    };
  }

  /** Sequential, like the syncs it replaces; a channel whose request failed is left out. */
  async latestMarkers(channels: ChannelRef[]): Promise<Map<string, string | null>> {
    const markers = new Map<string, string | null>();
    for (const channel of channels) {
      const page = await this.fetchPage(channel, null, MARKER_SIZE).catch(() => null);
      if (page) markers.set(channel.externalId, xPageMarker(page.posts));
    }
    return markers;
  }

  async avatarUrl(channel: ChannelRef): Promise<string | null> {
    return (await this.profile(bareHandle(channel))).avatar_url ?? null;
  }

  private async profile(handle: string): Promise<FxUser> {
    try {
      const { user } = await this.get<ProfileResponse>(`/profile/${encodeURIComponent(handle)}`);
      if (user) return user;
    } catch (error) {
      if (!(error instanceof HttpError && error.status === 404)) throw error;
    }
    throw new UserError(`X account @${handle} not found`);
  }

  private get<T>(path: string): Promise<T> {
    return this.gate.run(() => fetchJson<T>(`${this.api}${path}`, { service: this.id }));
  }
}

/**
 * The oldest kept post, unless it is the page's first entry while others follow: that can be the
 * pinned post (any age), shown above reposts and replies this channel skips.
 */
function syncBoundary(posts: FetchedPost[], entries: FxTimelineEntry[]): string | null {
  const oldest = posts.at(-1);
  if (!oldest) return null;
  const first = entries[0];
  const firstId = first?.type === 'thread' ? first.statuses?.[0]?.id : first?.id;
  return entries.length > 1 && oldest.externalId === firstId ? null : oldest.externalId;
}

function bareHandle(channel: ChannelRef): string {
  return channel.handle.replace(/^@/, '');
}
