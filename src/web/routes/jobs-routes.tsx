import { type Context, Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { FinishedCursor, PostScope } from '../../db/posts-repo.js';
import { UserError } from '../../lib/errors.js';
import { joinUrl } from '../../lib/http.js';
import { logEvent } from '../../lib/log.js';
import type { WebDeps } from '../deps.js';
import { formFields, renderPage } from '../http-helpers.js';
import {
  type FinishedProps,
  FinishedRows,
  type JobGroup,
  JobsBoard,
  type JobsBoardProps,
  JobsFinishedPage,
  JobsPage,
} from '../views/pages/jobs-page.js';
import {
  JobsPublishingPage,
  PublishingBoard,
  type PublishingProps,
} from '../views/pages/jobs-publishing-page.js';

/** Finished posts per page of the Finished tab. */
const FINISHED_PAGE = 50;

const encodeFinished = (post: { finishedAt: Date | null; id: number }) =>
  `${post.finishedAt!.toISOString()}_${post.id}`;

function decodeFinished(cursor: string | undefined): FinishedCursor | null {
  const match = cursor ? /^(.+)_(\d+)$/.exec(cursor) : null;
  const finishedAt = match ? new Date(match[1]!) : null;
  return match && finishedAt && !Number.isNaN(finishedAt.getTime())
    ? { finishedAt, id: Number(match[2]) }
    : null;
}

/** Failed (and stopped) posts stay on the board this long. */
const RECENT_HOURS = 24;
/** A slow Media Ingest leaves a running post without its stage rather than delaying the board. */
const STAGE_TIMEOUT_MS = 2000;

const since = () => new Date(Date.now() - RECENT_HOURS * 3_600_000);

/** Channels with running work first, then those with queued work. */
const rank = ({ counts }: JobGroup) => (counts.running ? 0 : counts.queued ? 1 : 2);

/** `postId` or `channelId` from the form, or `scope=all` for every post; anything else is refused. */
const scopeOf = async (c: Context): Promise<PostScope> => {
  const fields = await formFields(c);
  for (const key of ['postId', 'channelId'] as const) {
    if (fields[key] === undefined) continue;
    const id = Number(fields[key]);
    if (!Number.isSafeInteger(id) || id <= 0) throw new HTTPException(400);
    return key === 'postId' ? { postId: id } : { channelId: id };
  }
  if (fields.scope === 'all') return {};
  throw new HTTPException(400);
};

/** The jobs dashboard: what is analyzed, waiting or recently failed, by channel, with actions. */
export function jobsRoutes(deps: WebDeps): Hono {
  const app = new Hono();

  const board = async (): Promise<JobsBoardProps> => {
    const from = since();
    const [posts, counts, channels] = await Promise.all([
      deps.posts.activity(from),
      deps.posts.activityCounts(from),
      deps.channels.list(),
    ]);
    const byId = new Map(channels.map((channel) => [channel.id, channel]));
    const listed = Map.groupBy(posts, (post) => post.channelId);
    // Every channel with work gets a group, also one whose posts fell past the listing limit.
    const groups: JobGroup[] = counts.flatMap(({ channelId, ...count }) => {
      const channel = byId.get(channelId);
      return channel ? [{ channel, posts: listed.get(channelId) ?? [], counts: count }] : [];
    });
    groups.sort((a, b) => rank(a) - rank(b) || a.channel.title.localeCompare(b.channel.title));
    return { groups, stages: await stages(posts), recentHours: RECENT_HOURS };
  };

  /** Media Ingest's stage of each running post's unfinished job (one per post at a time). */
  const stages = async (posts: JobGroup['posts']): Promise<Map<number, string>> => {
    const client = deps.mediaJobs;
    if (!client) return new Map();
    const pending = posts.flatMap((post) => {
      if (post.status !== 'running') return [];
      const item = post.media.find((media) => media.jobId && media.jobPending);
      return item?.jobId ? [{ postId: post.id, jobId: item.jobId }] : [];
    });
    const results = await Promise.allSettled(
      pending.map(({ jobId }) =>
        Promise.race([
          client.get(jobId),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error('timed out')), STAGE_TIMEOUT_MS),
          ),
        ]),
      ),
    );
    const map = new Map<number, string>();
    results.forEach((result, index) => {
      // A finished job's last stage (completed, failed) says nothing about the run.
      if (
        result.status === 'fulfilled' &&
        result.value.stage &&
        (result.value.status === 'queued' || result.value.status === 'running')
      )
        map.set(pending[index]!.postId, result.value.stage);
    });
    return map;
  };

  const renderBoard = async (c: Context) => c.html(<JobsBoard {...await board()} />);

  /** A Media Ingest job's own page (its timeline and error), where the browser can reach it. */
  app.get('/media-jobs/:id', async (c) => {
    const id = c.req.param('id');
    if (!/^[\w-]{1,128}$/.test(id)) throw new HTTPException(404);
    const base =
      (await deps.settings.get('media_ingest_admin_url')) ??
      (await deps.settings.get('media_ingest_url'));
    if (!base) throw new UserError('Set the Media Ingest URL in Admin → Integrations');
    return c.redirect(joinUrl(base, `/admin/jobs/${encodeURIComponent(id)}`));
  });

  app.get('/jobs', async (c) => renderPage(c, <JobsPage {...await board()} />));

  /** A page of finished posts, after `cursor`, of one channel (`channel`) or all. */
  const finished = async (c: Context): Promise<FinishedProps> => {
    const { channel = '', cursor } = c.req.query();
    const channelId = Number(channel);
    const scoped = Number.isSafeInteger(channelId) && channelId > 0 ? channelId : null;
    const [rows, channels] = await Promise.all([
      deps.posts.finished(FINISHED_PAGE + 1, decodeFinished(cursor), scoped ?? undefined),
      deps.channels.list(),
    ]);
    const posts = rows.slice(0, FINISHED_PAGE);
    const next = rows.length > FINISHED_PAGE ? encodeFinished(posts.at(-1)!) : null;
    return { posts, next, channels, channelId: scoped };
  };

  app.get('/jobs/finished', async (c) =>
    renderPage(c, <JobsFinishedPage {...await finished(c)} />),
  );
  app.get('/jobs/finished/rows', async (c) => c.html(<FinishedRows {...await finished(c)} />));
  app.get('/jobs/board', renderBoard);

  /** What the showcase publisher works on or waits with, and its own state (kept in memory). */
  const publishing = async (): Promise<PublishingProps> => ({
    jobs: await deps.showcases.jobs(),
    stats: deps.showcases.stats(),
  });
  const renderPublishing = async (c: Context) =>
    c.html(<PublishingBoard {...await publishing()} />);

  app.get('/jobs/publishing', async (c) =>
    renderPage(c, <JobsPublishingPage {...await publishing()} />),
  );
  app.get('/jobs/publishing/board', renderPublishing);

  app.post('/jobs/publishing/retry', async (c) => {
    await deps.showcases.retryFailed();
    return renderPublishing(c);
  });

  /** Ends a pause the publisher took by itself (an outage, a refused key). */
  app.post('/jobs/publishing/resume', (c) => {
    deps.showcases.retryPublishing();
    return renderPublishing(c);
  });

  app.post('/jobs/stop', async (c) => {
    await deps.queue.stopAnalysis(await scopeOf(c));
    return renderBoard(c);
  });

  app.post('/jobs/retry', async (c) => {
    await deps.queue.retryFailed(await scopeOf(c), since());
    return renderBoard(c);
  });

  /** Runs a post held back for an automatic retry now. */
  app.post('/jobs/hurry', async (c) => {
    const scope = await scopeOf(c);
    if (!('postId' in scope)) throw new HTTPException(400);
    await deps.queue.enqueue(scope.postId);
    logEvent('info', 'analysis.hurried', { postId: scope.postId });
    return renderBoard(c);
  });

  return app;
}
