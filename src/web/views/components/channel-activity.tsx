import type { ChannelActivity } from '../../../domain/models.js';

const slot = (channelId: number) => `channel-activity-${channelId}`;

/**
 * A channel's analysis work right now, linking to the jobs dashboard; an empty slot without
 * any, so a later refresh can fill it. `oob`: sent by `ChannelActivityRefresh` to replace it.
 */
export function ChannelActivityBadge({
  channelId,
  activity,
  oob = false,
}: {
  channelId: number;
  activity: ChannelActivity;
  oob?: boolean;
}) {
  const { running, retrying } = activity;
  const queued = activity.queued - retrying;
  const swap = oob ? { 'hx-swap-oob': 'true' } : {};
  if (running + queued + retrying === 0)
    return <span id={slot(channelId)} class="channel-activity" {...swap}></span>;
  const parts = [
    [running, 'analyzing'],
    [queued, 'queued'],
    [retrying, 'retrying'],
  ].filter(([n]) => n) as [number, string][];
  const text = parts.map(([n, label]) => `${n} ${label}`).join(' · ');
  return (
    <a
      id={slot(channelId)}
      class={`channel-activity badge${running ? ' running' : ''}`}
      href="/jobs"
      data-tip={`${text}: open Jobs`}
      {...swap}
    >
      {running ? <span class="spinner"></span> : null}
      {text}
    </a>
  );
}

/**
 * One poller for every row's badge (one query per refresh): quick while any channel has work,
 * slow otherwise to notice new work, and never in a hidden tab. Its response replaces each badge
 * and itself out of band.
 */
export function ChannelActivityPoller({ busy, oob = false }: { busy: boolean; oob?: boolean }) {
  return (
    <span
      id="channel-activity-poller"
      hidden
      hx-get="/channels/activity"
      hx-trigger={`every ${busy ? 10 : 60}s [document.visibilityState === 'visible']`}
      hx-swap="none"
      {...(oob ? { 'hx-swap-oob': 'true' } : {})}
    ></span>
  );
}

const busy = (activity: ChannelActivity) => activity.running + activity.queued > 0;

/** The refresh response: every channel's badge and the poller, all out of band. */
export function ChannelActivityRefresh({
  channels,
}: {
  channels: (ChannelActivity & { channelId: number })[];
}) {
  return (
    <>
      {channels.map(({ channelId, ...activity }) => (
        <ChannelActivityBadge channelId={channelId} activity={activity} oob />
      ))}
      <ChannelActivityPoller busy={channels.some(busy)} oob />
    </>
  );
}

/** Whether any of the channels has work, for the first render of the poller. */
export const anyBusy = (channels: ChannelActivity[]) => channels.some(busy);
