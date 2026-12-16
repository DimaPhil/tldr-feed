import type { ChannelActivity } from '../../../domain/models.js';

/**
 * A channel's analysis work right now, linking to the jobs dashboard. While there is any, it
 * refreshes itself every 10 s; once there is none it renders empty and stops.
 */
export function ChannelActivityBadge({
  channelId,
  activity,
}: {
  channelId: number;
  activity: ChannelActivity;
}) {
  const { running, retrying } = activity;
  const queued = activity.queued - retrying;
  if (running + queued + retrying === 0) return <span class="channel-activity"></span>;
  const parts = [
    [running, 'analyzing'],
    [queued, 'queued'],
    [retrying, 'retrying'],
  ].filter(([n]) => n) as [number, string][];
  const text = parts.map(([n, label]) => `${n} ${label}`).join(' · ');
  return (
    <a
      class={`channel-activity badge${running ? ' running' : ''}`}
      href="/jobs"
      data-tip={`${text}: open Jobs`}
      hx-get={`/channels/${channelId}/activity`}
      hx-trigger="every 10s"
      hx-swap="outerHTML"
    >
      {running ? <span class="spinner"></span> : null}
      {text}
    </a>
  );
}
