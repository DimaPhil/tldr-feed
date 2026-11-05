import type { ChannelWithStats } from '../../../db/channels-repo.js';
import type { SourceProvider } from '../../../sources/source-provider.js';
import { AddChannelDialog } from '../components/add-channel-dialog.js';
import { CheckStatus } from '../components/check-status.js';
import { FollowToggle } from '../components/follow-toggle.js';
import { Icon, sourceIcon } from '../components/icon.js';
import { Layout } from '../layout.js';

interface Props {
  channels: ChannelWithStats[];
  sources: SourceProvider[];
}

export function ChannelsPage({ channels, sources }: Props) {
  const labels = new Map(sources.map((source) => [source.id, source.label]));
  return (
    <Layout title="Channels" section="channels">
      <div class="page-head">
        <h1>Channels</h1>
        <button type="button" class="btn primary" data-open="add-channel">
          <Icon name="plus" />
          Add
        </button>
      </div>
      {channels.length === 0 ? (
        <div class="empty-state">
          <Icon name="rss" size={28} />
          <p>No channels yet</p>
        </div>
      ) : (
        <ul class="channel-list">
          {channels.map((channel) => (
            <li class="channel-row">
              <a class="channel-link" href={`/channels/${channel.id}`}>
                <span
                  class="source-icon"
                  data-tip={labels.get(channel.provider) ?? channel.provider}
                >
                  <Icon name={sourceIcon(channel.provider)} />
                </span>
                <span class="title">{channel.title}</span>
                <span class="muted handle">{channel.handle}</span>
              </a>
              <span
                class="stats"
                data-tip={`${channel.analyzed} of ${channel.posts} posts analyzed`}
              >
                {channel.analyzed}/{channel.posts}
              </span>
              <CheckStatus channel={channel} />
              <FollowToggle channel={channel} />
            </li>
          ))}
        </ul>
      )}
      <AddChannelDialog sources={sources} />
    </Layout>
  );
}
