import type { Channel } from '../../../domain/models.js';

export function FollowToggle({ channel }: { channel: Channel }) {
  const tip = channel.autoFollow
    ? 'Auto-follow on: new posts are analyzed automatically'
    : 'Auto-follow off: posts are only analyzed on demand';
  return (
    <button
      type="button"
      class="switch"
      role="switch"
      aria-checked={channel.autoFollow ? 'true' : 'false'}
      aria-label="Auto-follow"
      data-tip={tip}
      hx-post={`/channels/${channel.id}/follow`}
      hx-vals={JSON.stringify({ enabled: String(!channel.autoFollow) })}
      hx-swap="outerHTML"
    >
      <span></span>
    </button>
  );
}
