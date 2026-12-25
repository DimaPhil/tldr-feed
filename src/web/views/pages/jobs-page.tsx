import type { ActivityCount, PostActivity } from '../../../db/posts-repo.js';
import { type Channel, MAX_ATTEMPTS, STOPPED_ERROR } from '../../../domain/models.js';
import { mediaProviderLabel } from '../../../media-ingest/media-providers.js';
import { ChannelAvatar } from '../components/channel-avatar.js';
import { Icon } from '../components/icon.js';
import {
  JobLink,
  QueuedBadge,
  finishedJobId,
  href,
  hurryLabel,
  isRetrying,
  mediaJobId,
  postHeadline,
  postUrl,
} from '../components/post-card.js';
import { TimeAgo } from '../components/time-ago.js';
import { Layout } from '../layout.js';

export interface JobGroup {
  channel: Channel;
  /** The listed posts: the board shows at most a fixed number in all. */
  posts: PostActivity[];
  /** All of the channel's running, queued and recently failed posts, listed or not. */
  counts: Omit<ActivityCount, 'channelId'>;
}

type Counted = JobGroup['counts'];

export interface JobsBoardProps {
  groups: JobGroup[];
  /** Media Ingest stage of running posts, by post id. */
  stages: Map<number, string>;
  /** How far back failed posts are listed, in hours. */
  recentHours: number;
}

export function JobsPage(props: JobsBoardProps) {
  return (
    <Layout title="Jobs" section="jobs">
      <JobsBoard {...props} />
    </Layout>
  );
}

const active = (post: PostActivity) => post.status === 'queued' || post.status === 'running';

/** Polls quickly while work is under way, slowly to notice new work; never in a hidden tab. */
const refresh = (busy: boolean) =>
  `every ${busy ? 5 : 30}s [document.visibilityState === 'visible']`;

/** The refreshing part of the page: counts, bulk actions and every channel's posts. */
export function JobsBoard({ groups, stages, recentHours }: JobsBoardProps) {
  const total: Counted = { running: 0, queued: 0, failed: 0 };
  for (const { counts } of groups)
    for (const key of ['running', 'queued', 'failed'] as const) total[key] += counts[key];
  const activeCount = total.running + total.queued;
  return (
    <div
      id="jobs-board"
      hx-get="/jobs/board"
      hx-trigger={refresh(activeCount > 0)}
      hx-swap="outerHTML"
    >
      <div class="page-head">
        <h1>Jobs</h1>
        <JobsTabs current="active" />
        <span class="spacer"></span>
        <div class="toolbar">
          <Counts counts={total} />
          <BulkActions
            vals={{ scope: 'all' }}
            activeCount={activeCount}
            failedCount={total.failed}
            what="every channel"
          />
        </div>
      </div>
      {groups.length === 0 ? (
        <p class="empty">
          Nothing is being analyzed, and nothing failed in the last {recentHours} hours.
        </p>
      ) : (
        groups.map((group) => <ChannelJobs group={group} stages={stages} />)
      )}
    </div>
  );
}

function Counts({ counts }: { counts: Counted }) {
  const parts = [
    [counts.running, 'running'],
    [counts.queued, 'queued'],
    [counts.failed, 'failed'],
  ].filter(([n]) => n) as [number, string][];
  return parts.length ? (
    <span class="muted">{parts.map(([n, label]) => `${n} ${label}`).join(' · ')}</span>
  ) : null;
}

function BulkActions({
  vals,
  activeCount,
  failedCount,
  what,
}: {
  vals: Record<string, number | string>;
  activeCount: number;
  failedCount: number;
  what: string;
}) {
  const json = JSON.stringify(vals);
  return (
    <>
      {failedCount > 0 ? (
        <button
          type="button"
          class="icon-btn accent"
          data-tip={`Retry ${failedCount} failed`}
          aria-label="Retry failed"
          hx-post="/jobs/retry"
          hx-vals={json}
          hx-target="#jobs-board"
          hx-swap="outerHTML"
        >
          <Icon name="refresh" />
        </button>
      ) : null}
      {activeCount > 0 ? (
        <button
          type="button"
          class="icon-btn danger"
          data-tip={`Stop ${activeCount} queued or running`}
          aria-label="Stop all"
          hx-post="/jobs/stop"
          hx-vals={json}
          hx-confirm={`Stop ${activeCount} analyses of ${what}?`}
          hx-target="#jobs-board"
          hx-swap="outerHTML"
        >
          <Icon name="stop" />
        </button>
      ) : null}
    </>
  );
}

function ChannelJobs({ group, stages }: { group: JobGroup; stages: Map<number, string> }) {
  const { channel, posts, counts } = group;
  const activeCount = counts.running + counts.queued;
  const unlisted = activeCount + counts.failed - posts.length;
  return (
    <section class="card jobs-group">
      <header class="jobs-group-head">
        <ChannelAvatar channel={channel} label={channel.provider} size={24} />
        <a class="jobs-channel" href={`/channels/${channel.id}`}>
          {channel.title}
        </a>
        <Counts counts={counts} />
        <span class="spacer"></span>
        <BulkActions
          vals={{ channelId: channel.id }}
          activeCount={activeCount}
          failedCount={counts.failed}
          what={channel.title}
        />
      </header>
      <div class="rows">
        {posts.map((post) => (
          <JobRow post={post} stage={stages.get(post.id)} />
        ))}
        {unlisted > 0 ? <p class="muted job-more">and {unlisted} more not listed</p> : null}
      </div>
    </section>
  );
}

function JobRow({ post, stage }: { post: PostActivity; stage: string | undefined }) {
  const vals = JSON.stringify({ postId: post.id });
  const action = (path: string, tip: string, icon: 'stop' | 'refresh', accent = false) => (
    <button
      type="button"
      class={`icon-btn${accent ? ' accent' : ''}`}
      data-tip={tip}
      aria-label={tip}
      hx-post={path}
      hx-vals={vals}
      hx-target="#jobs-board"
      hx-swap="outerHTML"
    >
      <Icon name={icon} size={14} />
    </button>
  );
  return (
    <div class="job-row" data-status={post.status}>
      <JobLink jobId={mediaJobId(post)}>
        <JobBadge post={post} stage={stage} />
      </JobLink>
      <a class="job-title" href={postUrl(post)}>
        {postHeadline(post)}
      </a>
      <span class="spacer"></span>
      <span class="job-when muted">
        <JobTime post={post} />
      </span>
      <OriginalLink post={post} />
      {isRetrying(post) ? action('/jobs/hurry', hurryLabel(post), 'refresh', true) : null}
      {post.status === 'failed' ? action('/jobs/retry', 'Retry', 'refresh', true) : null}
      {active(post) ? action('/jobs/stop', 'Stop', 'stop') : null}
    </div>
  );
}

function JobBadge({ post, stage }: { post: PostActivity; stage: string | undefined }) {
  if (post.status === 'running')
    return (
      <span
        class="badge running"
        data-tip={`Run ${post.attempts} of ${MAX_ATTEMPTS}${stage ? ` · Media Ingest: ${stage}` : ''}`}
      >
        <span class="spinner"></span>
        {stage ?? 'Analyzing'}
      </span>
    );
  if (post.status === 'queued') return <QueuedBadge post={post} />;
  if (post.error === STOPPED_ERROR) return <span class="badge">Stopped</span>;
  return (
    <span class="badge danger" data-tip={post.error ?? 'Failed'}>
      Failed
    </span>
  );
}

/** Started (running), due (held-back retry), waiting since (queued) or ended (failed). */
function JobTime({ post }: { post: PostActivity }) {
  const at =
    post.status === 'running'
      ? post.startedAt
      : post.status === 'queued'
        ? (post.retryAt ?? post.queuedAt)
        : post.finishedAt;
  return at ? <TimeAgo date={at} /> : null;
}

/** The post at its source, beside its title (which opens the post's page). */
function OriginalLink({ post }: { post: PostActivity }) {
  return (
    <a
      class="icon-btn"
      href={href(post.url)}
      target="_blank"
      rel="noopener"
      data-tip="Open original"
      aria-label="Open original"
    >
      <Icon name="external" size={14} />
    </a>
  );
}

/**
 * Active analyses (refreshing), finished posts (paged, never refreshing) and what the showcase
 * publisher works on.
 */
export function JobsTabs({ current }: { current: 'active' | 'finished' | 'publishing' }) {
  return (
    <nav class="tabs" aria-label="Jobs">
      <a href="/jobs" aria-current={current === 'active' ? 'page' : undefined}>
        Active
      </a>
      <a href="/jobs/finished" aria-current={current === 'finished' ? 'page' : undefined}>
        Finished
      </a>
      <a href="/jobs/publishing" aria-current={current === 'publishing' ? 'page' : undefined}>
        Publishing
      </a>
    </nav>
  );
}

export interface FinishedProps {
  posts: PostActivity[];
  /** Cursor of the next page; null at the end. */
  next: string | null;
  /** Every channel, to name each post's and to filter by one. */
  channels: Channel[];
  channelId: number | null;
}

/** Done and failed posts, newest first, filterable by channel. */
export function JobsFinishedPage(props: FinishedProps) {
  const { channels, channelId } = props;
  return (
    <Layout title="Finished jobs" section="jobs">
      <div class="page-head">
        <h1>Jobs</h1>
        <JobsTabs current="finished" />
        <span class="spacer"></span>
        <form class="toolbar" method="get" action="/jobs/finished">
          <select name="channel" aria-label="Channel" data-autosubmit>
            <option value="">All channels</option>
            {channels
              .toSorted((a, b) => a.title.localeCompare(b.title))
              .map((channel) => (
                <option value={String(channel.id)} selected={channel.id === channelId}>
                  {channel.title}
                </option>
              ))}
          </select>
        </form>
      </div>
      <section class="card">
        <div class="rows">
          {props.posts.length === 0 ? (
            <p class="empty">Nothing finished yet</p>
          ) : (
            <FinishedRows {...props} />
          )}
        </div>
      </section>
    </Layout>
  );
}

/** A page of finished posts and the button that loads the next one in its place. */
export function FinishedRows({ posts, next, channels, channelId }: FinishedProps) {
  const byId = new Map(channels.map((channel) => [channel.id, channel]));
  const more =
    next === null
      ? null
      : `/jobs/finished/rows?${new URLSearchParams({
          cursor: next,
          ...(channelId ? { channel: String(channelId) } : {}),
        })}`;
  return (
    <>
      {posts.map((post) => (
        <FinishedRow post={post} channel={channelId ? undefined : byId.get(post.channelId)} />
      ))}
      {more ? (
        <button
          type="button"
          class="load-more"
          hx-get={more}
          hx-target="this"
          hx-swap="outerHTML"
          hx-disabled-elt="this"
        >
          Load more
        </button>
      ) : null}
    </>
  );
}

function FinishedRow({ post, channel }: { post: PostActivity; channel: Channel | undefined }) {
  const jobId = finishedJobId(post) ?? mediaJobId(post);
  const took = duration(post.startedAt, post.finishedAt);
  const { transcript } = post;
  const made = transcript?.writer
    ? `Written by ${mediaProviderLabel(transcript.writer)}${transcript.writerModel ? ` (${transcript.writerModel})` : ''}`
    : '';
  return (
    <div class="job-row" data-status={post.status}>
      <JobLink jobId={jobId}>
        {post.status === 'done' ? (
          <span class="badge ok">Done</span>
        ) : post.error === STOPPED_ERROR ? (
          <span class="badge">Stopped</span>
        ) : (
          <span class="badge danger" data-tip={post.error ?? 'Failed'}>
            Failed
          </span>
        )}
      </JobLink>
      <a class="job-title" href={postUrl(post)}>
        {postHeadline(post)}
      </a>
      <span class="spacer"></span>
      {channel ? (
        <a class="job-channel muted" href={`/channels/${channel.id}`}>
          {channel.title}
        </a>
      ) : null}
      <span
        class="job-when muted"
        data-tip={[took ? `Run took ${took}` : '', made].filter(Boolean).join(' · ') || undefined}
      >
        <TimeAgo date={post.finishedAt} />
      </span>
      <OriginalLink post={post} />
    </div>
  );
}

/** How long a run took, as `1h 2m`, `3m 5s` or `40s`; empty when unknown. */
function duration(from: Date | null, to: Date | null): string {
  if (!from || !to) return '';
  const seconds = Math.round((to.getTime() - from.getTime()) / 1000);
  if (seconds < 0) return '';
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  return h ? `${h}h ${m}m` : m ? `${m}m ${s}s` : `${s}s`;
}
