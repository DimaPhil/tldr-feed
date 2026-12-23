import type { MediaSource } from '../../domain/models.js';
import { UserError } from '../../lib/errors.js';
import { fetchJson, fetchTimed, httpError } from '../../lib/http.js';
import { RequestGate } from '../../lib/request-gate.js';
import type { SettingsReader } from '../../settings/settings-store.js';
import type {
  ChannelRef,
  MediaHold,
  PostPage,
  ResolvedChannel,
  SourceProvider,
} from '../source-provider.js';
import {
  type PlaylistItem,
  type VideoState,
  youtubeChannelQuery,
  youtubeFeedLatest,
  youtubeHold,
  youtubePosts,
} from './youtube-mapper.js';

const API = 'https://www.googleapis.com/youtube/v3';
/** Public per-channel Atom feed: no API key, no quota, cached by YouTube for ~15 minutes. */
const FEEDS = 'https://www.youtube.com/feeds/videos.xml';
const FEED_CONCURRENCY = 4;

interface ChannelsResponse {
  items?: {
    id: string;
    snippet: { title: string; customUrl?: string; thumbnails?: { default?: { url: string } } };
  }[];
}

interface PlaylistResponse {
  items: PlaylistItem[];
  nextPageToken?: string;
}

/** Channel uploads through the YouTube Data API v3. Videos only: no text prompts. */
export class YouTubeProvider implements SourceProvider {
  readonly id = 'youtube';
  readonly label = 'YouTube';
  readonly contentTypes = ['video'] as const;
  readonly inputHint = '@handle or channel URL';
  readonly videoArticles = true;
  private readonly apiGate = new RequestGate('YouTube');
  private readonly feedGate = new RequestGate('YouTube RSS');

  constructor(
    private readonly settings: SettingsReader,
    private readonly api = API,
    private readonly feeds = FEEDS,
  ) {}

  async resolve(input: string): Promise<ResolvedChannel> {
    const query = youtubeChannelQuery(input);
    const response = await this.get<ChannelsResponse>('/channels', { part: 'snippet', ...query });
    const channel = response.items?.[0];
    if (!channel) throw new UserError('YouTube channel not found');
    const handle = channel.snippet.customUrl ?? channel.id;
    const avatarUrl = channel.snippet.thumbnails?.default?.url;
    return {
      externalId: channel.id,
      handle,
      title: channel.snippet.title,
      url: handle.startsWith('@')
        ? `https://www.youtube.com/${handle}`
        : `https://www.youtube.com/channel/${channel.id}`,
      ...(avatarUrl ? { avatarUrl } : {}),
    };
  }

  async fetchPage(channel: ChannelRef, cursor: string | null, limit: number): Promise<PostPage> {
    const params: Record<string, string> = {
      part: 'snippet,contentDetails,status',
      // Every channel's uploads playlist id is its channel id with the `UC` prefix replaced by `UU`.
      playlistId: `UU${channel.externalId.slice(2)}`,
      maxResults: String(Math.min(limit, 50)),
    };
    if (cursor) params.pageToken = cursor;
    const response = await this.get<PlaylistResponse>('/playlistItems', params);
    return { posts: youtubePosts(response.items), nextCursor: response.nextPageToken ?? null };
  }

  async avatarUrl(channel: ChannelRef): Promise<string | null> {
    const response = await this.get<ChannelsResponse>('/channels', {
      part: 'snippet',
      id: channel.externalId,
    });
    return response.items?.[0]?.snippet.thumbnails?.default?.url ?? null;
  }

  /** One quota unit per analysis. */
  async mediaHold(source: MediaSource): Promise<MediaHold | null> {
    const id = new URL(source.uri).searchParams.get('v');
    if (!id) return null;
    const response = await this.get<{ items?: VideoState[] }>('/videos', {
      part: 'snippet,status,liveStreamingDetails',
      id,
    });
    return youtubeHold(response.items?.[0], Date.now());
  }

  /**
   * Newest video per channel from the free RSS feeds; the Data API is only used on change. A
   * channel whose feed failed is left out.
   */
  async latestMarkers(channels: ChannelRef[]): Promise<Map<string, string | null>> {
    const markers = new Map<string, string | null>();
    const queue = [...channels];
    const worker = async () => {
      for (let channel = queue.shift(); channel; channel = queue.shift()) {
        const url = `${this.feeds}?channel_id=${encodeURIComponent(channel.externalId)}`;
        const options = { service: 'youtube-rss', timeoutMs: 15_000 };
        const feed = await this.feedGate
          .run(() =>
            fetchTimed(url, options, async (response) => {
              if (!response.ok) throw await httpError(response);
              return response.text();
            }),
          )
          .catch(() => null);
        if (feed !== null) markers.set(channel.externalId, youtubeFeedLatest(feed));
      }
    };
    await Promise.all(Array.from({ length: FEED_CONCURRENCY }, worker));
    return markers;
  }

  private async get<T>(path: string, params: Record<string, string>): Promise<T> {
    const key = await this.settings.require('youtube_api_key', 'YouTube API key');
    const url = `${this.api}${path}?${new URLSearchParams({ ...params, key })}`;
    return this.apiGate.run(() => fetchJson<T>(url, { service: this.id }));
  }
}
