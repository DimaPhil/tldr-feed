import { FOLLOW_MODES, type Channel, type FollowMode, followMode } from '../../../domain/models.js';

const LABELS: Record<FollowMode, string> = {
  off: 'Off',
  update: 'Update',
  analyze: 'Analyze',
};

function tip(channel: Channel, mode: FollowMode): string {
  if (mode === 'analyze') return 'New posts are added and analyzed automatically';
  if (mode === 'update') return 'New posts are added automatically and analyzed on demand';
  return channel.provider === 'telegram'
    ? 'New posts are added on demand. Updating joins the channel, muted and archived'
    : 'New posts are added on demand';
}

/** What happens to a channel's new posts; a failed change puts the saved choice back. */
export function FollowSelect({ channel }: { channel: Channel }) {
  const current = followMode(channel);
  return (
    <span class="follow" data-mode={current} data-tip={tip(channel, current)}>
      <select
        id={`follow-${channel.id}`}
        name="mode"
        aria-label="New posts"
        autocomplete="off"
        hx-post={`/channels/${channel.id}/follow`}
        hx-target="closest .follow"
        hx-swap="outerHTML"
        hx-disabled-elt="this"
        hx-on--after-request="if (!event.detail.successful) this.value = this.parentElement.dataset.mode"
      >
        {FOLLOW_MODES.map((mode) => (
          <option value={mode} selected={mode === current}>
            {LABELS[mode]}
          </option>
        ))}
      </select>
    </span>
  );
}
