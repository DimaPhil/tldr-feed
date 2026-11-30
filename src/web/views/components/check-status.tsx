import type { Channel } from '../../../domain/models.js';

/**
 * A dot summarizing the last source check; details live in the tooltip. With `oob`, an htmx
 * response replaces the dot carrying the same `id`.
 */
export function CheckStatus(props: { channel: Channel; id?: string; oob?: boolean }) {
  const { channel, id, oob = false } = props;
  const checked = channel.lastCheckedAt;
  const state = channel.lastError ? 'error' : checked ? 'ok' : 'idle';
  const tip = channel.lastError
    ? `Last check failed: ${channel.lastError}`
    : checked
      ? `Last checked ${checked.toISOString().slice(0, 16).replace('T', ' ')} UTC`
      : 'Not checked yet';
  return (
    <span
      class={`dot ${state}`}
      data-tip={tip}
      aria-label={tip}
      id={id}
      {...(oob ? { 'hx-swap-oob': 'outerHTML' } : {})}
    ></span>
  );
}
