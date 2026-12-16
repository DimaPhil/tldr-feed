import type { PostActivity } from '../../../db/posts-repo.js';
import { type Channel, MAX_ATTEMPTS, STOPPED_ERROR } from '../../../domain/models.js';
import { ChannelAvatar } from '../components/channel-avatar.js';
import { Icon } from '../components/icon.js';
import { JobLink, mediaJobId, retryTip } from '../components/post-card.js';
import { TimeAgo } from '../components/time-ago.js';
import { Layout } from '../layout.js';

export interface JobGroup {
  channel: Channel;
  posts: PostActivity[];
}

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

/** The refreshing part of the page: counts, bulk actions and every channel's posts. */
export function JobsBoard({ groups, stages, recentHours }: JobsBoardProps) {
  const posts = groups.flatMap((group) => group.posts);
  const activeCount = posts.filter(active).length;
  const failedCount = posts.length - activeCount;
  return (
    <div id="jobs-board" hx-get="/jobs/board" hx-trigger="every 5s" hx-swap="outerHTML">
      <div class="page-head">
        <h1>Jobs</h1>
        <div class="toolbar">
          <Counts posts={posts} />
          <BulkActions
            vals={{}}
            activeCount={activeCount}
            failedCount={failedCount}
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

function Counts({ posts }: { posts: PostActivity[] }) {
  const count = (status: string) => posts.filter((post) => post.status === status).length;
  const parts = [
    [count('running'), 'running'],
    [count('queued'), 'queued'],
    [count('failed'), 'failed'],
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
  vals: Record<string, number>;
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
  const { channel, posts } = group;
  const activeCount = posts.filter(active).length;
  return (
    <section class="card jobs-group">
      <header class="jobs-group-head">
        <ChannelAvatar channel={channel} label={channel.provider} size={24} />
        <a class="jobs-channel" href={`/channels/${channel.id}`}>
          {channel.title}
        </a>
        <Counts posts={posts} />
        <span class="spacer"></span>
        <BulkActions
          vals={{ channelId: channel.id }}
          activeCount={activeCount}
          failedCount={posts.length - activeCount}
          what={channel.title}
        />
      </header>
      <div class="rows">
        {posts.map((post) => (
          <JobRow post={post} stage={stages.get(post.id)} />
        ))}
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
  const retrying = post.status === 'queued' && post.error !== null;
  return (
    <div class="job-row" data-status={post.status}>
      <JobLink jobId={mediaJobId(post)}>
        <JobBadge post={post} stage={stage} />
      </JobLink>
      <a class="job-title" href={post.url} target="_blank" rel="noopener">
        {postTitle(post)}
      </a>
      <span class="spacer"></span>
      <span class="job-when muted">
        <JobTime post={post} />
      </span>
      {retrying ? action('/jobs/hurry', 'Retry now', 'refresh', true) : null}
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
  if (post.status === 'queued')
    return post.error ? (
      <span class="badge" data-tip={retryTip(post)}>
        Retry {post.attempts + 1}/{MAX_ATTEMPTS}
      </span>
    ) : (
      <span class="badge">Queued</span>
    );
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
      ? post.claimedAt
      : post.status === 'queued'
        ? (post.retryAt ?? post.queuedAt)
        : post.finishedAt;
  return at ? <TimeAgo date={at} /> : null;
}

const MAX_TITLE = 100;

function postTitle(post: PostActivity): string {
  const title =
    post.article?.title ||
    post.text
      .split('\n')
      .map((line) => line.trim())
      .find(Boolean) ||
    post.url;
  return title.length > MAX_TITLE ? `${title.slice(0, MAX_TITLE - 1)}…` : title;
}
