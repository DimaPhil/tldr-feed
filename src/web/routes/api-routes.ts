import { createHash, timingSafeEqual } from 'node:crypto';
import { type Context, Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { postMarkdown, postTitle } from '../../article/article-markdown.js';
import { transcriptMarkdown } from '../../article/transcript.js';
import { decodeCursor, encodeCursor } from '../../channels/post-feed.js';
import type { PostListFilter } from '../../db/posts-repo.js';
import {
  type Channel,
  POST_STATUSES,
  type Post,
  type PostPreview,
  isPostStatus,
} from '../../domain/models.js';
import { errorFields, logEvent } from '../../lib/log.js';
import type { WebDeps } from '../deps.js';
import { found, intParam, requestOrigin } from '../http-helpers.js';

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const MAX_BRIEF = 300;

class ApiError extends Error {
  constructor(
    readonly status: ContentfulStatusCode,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const fail = (c: Context, { status, code, message }: ApiError) =>
  c.json({ error: { code, message } }, status);

const invalid = (message: string) => new ApiError(400, 'invalid_parameter', message);

const digest = (value: string) => createHash('sha256').update(value).digest();

/** Compared as digests: constant time whatever the lengths. */
function sameToken(given: string, expected: string): boolean {
  return timingSafeEqual(digest(given), digest(expected));
}

/**
 * Read-only JSON API for agents (`cli/`). Closed until the `api_token` setting is saved; every
 * request carries it as a Bearer token. Errors are `{ error: { code, message } }`.
 */
export function apiRoutes(deps: WebDeps): Hono {
  const api = new Hono();

  api.onError((error, c) => {
    if (error instanceof ApiError) return fail(c, error);
    if (error instanceof HTTPException && error.status === 404)
      return fail(c, new ApiError(404, 'not_found', 'Not found'));
    logEvent('error', 'http.error', errorFields(error));
    return fail(c, new ApiError(500, 'internal_error', 'Unexpected error'));
  });

  api.use(async (c, next) => {
    c.header('Cache-Control', 'no-store');
    if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
      c.header('Allow', 'GET');
      throw new ApiError(405, 'method_not_allowed', 'The API is read-only: use GET');
    }
    const expected = await deps.settings.get('api_token');
    if (!expected)
      throw new ApiError(
        503,
        'api_disabled',
        'The API is off: save an API token in Admin → Integrations → Agent API',
      );
    const given = /^Bearer +(\S+)$/i.exec(c.req.header('authorization') ?? '')?.[1];
    if (!given || !sameToken(given, expected)) {
      c.header('WWW-Authenticate', 'Bearer');
      throw new ApiError(401, 'unauthorized', 'Missing or wrong Bearer token');
    }
    return next();
  });

  api.get('/posts', async (c) => {
    const { filter, limit, before } = listParams(c.req.query());
    const [rows, channels] = await Promise.all([
      deps.posts.list(limit + 1, before, filter),
      deps.channels.list(),
    ]);
    const byId = new Map(channels.map((channel) => [channel.id, channel]));
    const origin = requestOrigin(c, deps.publicUrl);
    const posts = rows.slice(0, limit);
    return c.json({
      posts: posts.map((post) => postItem(post, byId.get(post.channelId), origin)),
      nextCursor: rows.length > limit ? encodeCursor(posts.at(-1)!) : null,
    });
  });

  api.get('/posts/:id', async (c) => {
    const post = found(await deps.posts.get(intParam(c, 'id')));
    const channel = found(await deps.channels.get(post.channelId));
    return c.json(postDetail(post, channel, requestOrigin(c, deps.publicUrl)));
  });

  api.get('/posts/:id/transcript', async (c) => {
    const post = found(await deps.posts.get(intParam(c, 'id')));
    const transcript = found(await deps.posts.transcript(post));
    const channel = found(await deps.channels.get(post.channelId));
    const origin = requestOrigin(c, deps.publicUrl);
    return c.json({
      id: post.id,
      title: postTitle(post),
      url: post.url,
      ...transcript,
      markdown: transcriptMarkdown(post, channel, transcript, origin),
    });
  });

  api.get('/channels', async (c) => {
    const [channels, sections] = await Promise.all([deps.channels.list(), deps.sections.list()]);
    const names = new Map(sections.map((section) => [section.id, section.name]));
    return c.json({
      channels: channels.map(({ id, title, provider, handle, url, sectionId }) => ({
        id,
        title,
        provider,
        handle,
        url,
        section: (sectionId === null ? undefined : names.get(sectionId)) ?? null,
      })),
    });
  });

  api.all('*', () => {
    throw new ApiError(404, 'not_found', 'Unknown endpoint');
  });

  return api;
}

function listParams(query: Record<string, string>) {
  const filter: PostListFilter = { status: 'done' };
  if (query.status === 'any') delete filter.status;
  else if (query.status !== undefined) {
    if (!isPostStatus(query.status))
      throw invalid(`status must be one of: ${POST_STATUSES.join(', ')}, any`);
    filter.status = query.status;
  }
  if (query.q?.trim()) filter.query = query.q.trim();
  if (query.channel !== undefined) {
    filter.channelId = Number(query.channel);
    if (!Number.isSafeInteger(filter.channelId) || filter.channelId <= 0)
      throw invalid('channel must be a channel id');
  }
  if (query.since !== undefined) {
    filter.since = new Date(query.since);
    if (Number.isNaN(filter.since.getTime())) throw invalid('since must be an ISO 8601 time');
  }
  const limit = query.limit === undefined ? DEFAULT_LIMIT : Number(query.limit);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIMIT)
    throw invalid(`limit must be between 1 and ${MAX_LIMIT}`);
  const before = decodeCursor(query.cursor ?? null);
  if (query.cursor !== undefined && !before) throw invalid('cursor is not one this API returned');
  return { filter, limit, before };
}

/** A post as listed: enough to pick what to read. */
export function postItem(post: PostPreview, channel: Channel | undefined, origin: string) {
  const brief = (post.article?.dek || post.summary || '').replace(/\s+/gu, ' ').trim();
  const page = `${origin}/posts/${post.id}/article`;
  return {
    id: post.id,
    channel: channel
      ? { id: channel.id, title: channel.title, provider: channel.provider }
      : { id: post.channelId, title: '', provider: '' },
    url: post.url,
    publishedAt: post.publishedAt,
    analyzedAt: post.analyzedAt,
    status: post.status,
    categories: post.categories,
    title: postTitle(post),
    brief: brief.length > MAX_BRIEF ? `${brief.slice(0, MAX_BRIEF - 1)}…` : brief,
    hasArticle: post.article !== null,
    hasTranscript: post.transcript !== null,
    links: {
      html: post.article ? page : null,
      markdown: post.article || post.summary ? `${page}.md` : null,
      transcript: post.transcript ? `${origin}/posts/${post.id}/transcript.md` : null,
    },
  };
}

/** A post in full: its summary, the article with frame links, and the Markdown twin. */
export function postDetail(post: Post, channel: Channel, origin: string) {
  const stored = new Set(post.frames.map((frame) => frame.frameId));
  return {
    ...postItem(post, channel, origin),
    summary: post.summary,
    /** How the article was made; the segments are at `/posts/:id/transcript`. */
    transcript: post.transcript,
    article: post.article && {
      ...post.article,
      sections: post.article.sections.map(({ figure, ...section }) =>
        figure
          ? {
              ...section,
              figure: {
                ...figure,
                frameUrl: stored.has(figure.frameId)
                  ? `${origin}/frames/${figure.frameId}.webp`
                  : null,
              },
            }
          : section,
      ),
    },
    markdown: postMarkdown(post, channel, origin),
  };
}
