import type { PublishingJob } from '../../../domain/showcase.js';
import type { PublisherStats } from '../../../showcase/showcase-publisher.js';
import { Icon } from '../components/icon.js';
import { PublisherPause } from '../components/showcase-admin.js';
import { TimeAgo } from '../components/time-ago.js';
import { Layout } from '../layout.js';
import { JobsTabs } from './jobs-page.js';

export interface PublishingProps {
  jobs: PublishingJob[];
  stats: PublisherStats;
}

export function JobsPublishingPage(props: PublishingProps) {
  return (
    <Layout title="Publishing jobs" section="jobs">
      <PublishingBoard {...props} />
    </Layout>
  );
}

const STATES = ['running', 'queued', 'retrying', 'failed', 'review'] as const;

function StateBadge({ job }: { job: PublishingJob }) {
  const reason = job.error ?? job.skipReason ?? undefined;
  if (job.state === 'running')
    return (
      <span class="badge running" data-tip={`Run ${job.attempts}`}>
        <span class="spinner"></span>
        {job.live && job.intent === 'withhold' ? 'Withdrawing' : 'Publishing'}
      </span>
    );
  if (job.state === 'queued') return <span class="badge">Queued</span>;
  if (job.state === 'retrying')
    return (
      <span class="badge" data-tip={reason}>
        Retry {job.attempts + 1}
      </span>
    );
  if (job.state === 'failed')
    return (
      <span class="badge danger" data-tip={reason ?? 'Failed'}>
        Failed
      </span>
    );
  return (
    <span class="badge accent" data-tip={reason ?? 'Held for a decision'}>
      {job.updateAvailable ? 'Update available' : 'Needs review'}
    </span>
  );
}

/** The refreshing part: the publisher's state and every entry with work or in need of someone. */
export function PublishingBoard({ jobs, stats }: PublishingProps) {
  const count = (state: PublishingJob['state']) => jobs.filter((job) => job.state === state).length;
  const busy = count('running') + count('queued') + count('retrying') > 0;
  const failed = count('failed');
  const parts = STATES.map((state) => [count(state), state] as const).filter(([n]) => n > 0);
  return (
    <div
      id="publishing-board"
      hx-get="/jobs/publishing/board"
      hx-trigger={`every ${busy ? 5 : 30}s [document.visibilityState === 'visible']`}
      hx-swap="outerHTML"
    >
      <div class="page-head">
        <h1>Jobs</h1>
        <JobsTabs current="publishing" />
        <span class="spacer"></span>
        <div class="toolbar">
          <PublisherPause
            stats={stats}
            resume="/jobs/publishing/resume"
            target="#publishing-board"
          />
          {parts.length > 0 ? (
            <span class="muted">{parts.map(([n, state]) => `${n} ${state}`).join(' · ')}</span>
          ) : null}
          {failed > 0 ? (
            <button
              type="button"
              class="icon-btn accent"
              data-tip={`Retry ${failed} failed`}
              aria-label="Retry failed"
              hx-post="/jobs/publishing/retry"
              hx-target="#publishing-board"
              hx-swap="outerHTML"
            >
              <Icon name="refresh" />
            </button>
          ) : null}
        </div>
      </div>
      {jobs.length === 0 ? (
        <p class="empty">Nothing is being published, and nothing waits for a decision.</p>
      ) : (
        <section class="card">
          <div class="rows">
            {jobs.map((job) => (
              <div class="job-row" data-status={job.state}>
                <StateBadge job={job} />
                <a
                  class="job-title"
                  href={
                    job.postId === null ? `/showcases/${job.showcaseId}` : `/posts/${job.postId}`
                  }
                >
                  {job.title}
                </a>
                <span class="spacer"></span>
                <a
                  class="job-channel muted"
                  href={`/showcases/${job.showcaseId}${job.state === 'review' ? '?status=review' : job.state === 'failed' ? '?status=failed' : ''}`}
                >
                  {job.showcaseSlug}
                </a>
                <span
                  class="job-when muted"
                  data-tip={job.state === 'retrying' ? 'Next run' : undefined}
                >
                  <TimeAgo date={job.state === 'retrying' ? job.retryAt : job.queuedAt} />
                </span>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
