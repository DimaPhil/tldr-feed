import type { Channel } from '../../../domain/models.js';
import { type ChannelToggle, readOptions } from '../../../sources/channel-options.js';
import { Icon } from './icon.js';

/** The source's per-channel toggles (X: include reposts); nothing when it offers none. */
export function ChannelOptionsMenu(props: {
  channel: Channel;
  toggles?: readonly ChannelToggle[];
}) {
  const { channel, toggles = [] } = props;
  if (toggles.length === 0) return null;
  const options = readOptions(toggles, channel.options);
  return (
    <details class="menu" id="channel-options">
      <summary class="menu-button" data-tip="Channel options" aria-label="Channel options">
        <Icon name="sliders" size={14} />
        <Icon name="chevron" size={12} />
      </summary>
      <div class="menu-panel" role="menu">
        {toggles.map((toggle) => {
          const enabled = options[toggle.key] ?? toggle.default;
          return (
            <button
              type="button"
              role="menuitemcheckbox"
              aria-checked={enabled ? 'true' : 'false'}
              title={toggle.tip}
              hx-post={`/channels/${channel.id}/options`}
              hx-vals={JSON.stringify({ key: toggle.key, enabled: String(!enabled) })}
              hx-target="#channel-options"
              hx-swap="outerHTML"
            >
              <span>{toggle.label}</span>
              {enabled ? <Icon name="check" size={14} /> : null}
            </button>
          );
        })}
      </div>
    </details>
  );
}
