import type { Channel } from '../../../domain/models.js';
import { Icon, sourceIcon } from './icon.js';

interface Props {
  channel: Pick<Channel, 'provider' | 'avatarUrl'>;
  /** Source name, shown as the tooltip. */
  label: string;
  size?: number;
}

/** Channel picture with a small source badge; the source icon alone when there is none. */
export function ChannelAvatar({ channel, label, size = 28 }: Props) {
  const icon = sourceIcon(channel.provider);
  return (
    <span class="channel-avatar" style={`--size: ${size}px`} data-tip={label}>
      <Icon name={icon} size={Math.round(size * 0.55)} />
      {channel.avatarUrl ? (
        <>
          <img src={channel.avatarUrl} referrerpolicy="no-referrer" alt="" loading="lazy" />
          <span class="source-badge">
            <Icon name={icon} size={9} />
          </span>
        </>
      ) : null}
    </span>
  );
}
