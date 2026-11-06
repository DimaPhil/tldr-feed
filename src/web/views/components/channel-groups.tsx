import type { ChannelWithStats } from '../../../db/channels-repo.js';
import type { Section } from '../../../domain/models.js';
import type { SourceProvider } from '../../../sources/source-provider.js';
import { CheckStatus } from './check-status.js';
import { FollowToggle } from './follow-toggle.js';
import { Icon, sourceIcon } from './icon.js';

interface Props {
  sections: Section[];
  channels: ChannelWithStats[];
  sources: SourceProvider[];
}

/** Channels grouped by section, unsectioned ones last; rows are dragged between groups. */
export function ChannelGroups({ sections, channels, sources }: Props) {
  const labels = new Map(sources.map((source) => [source.id, source.label]));
  if (channels.length === 0 && sections.length === 0)
    return (
      <div id="channel-groups" class="empty-state">
        <Icon name="rss" size={28} />
        <p>No channels yet</p>
      </div>
    );
  const bySection = Map.groupBy(channels, (channel) => channel.sectionId);
  return (
    <div id="channel-groups" class="channel-groups">
      {sections.map((section) => (
        <Group section={section} channels={bySection.get(section.id) ?? []} labels={labels} />
      ))}
      <Group section={null} channels={bySection.get(null) ?? []} labels={labels} />
    </div>
  );
}

function Group(props: {
  section: Section | null;
  channels: ChannelWithStats[];
  labels: Map<string, string>;
}) {
  const { section, channels, labels } = props;
  return (
    <section class="channel-group" data-section={section?.id ?? ''}>
      <header class="group-head">
        {section ? (
          <form hx-post={`/sections/${section.id}`} hx-trigger="change" hx-swap="none">
            <input
              class="group-name"
              name="name"
              value={section.name}
              required
              aria-label="Section name"
            />
          </form>
        ) : (
          <span class="group-name">Channels</span>
        )}
        <span class="muted count">{channels.length}</span>
        {section ? (
          <button
            type="button"
            class="icon-btn"
            data-tip="Delete section"
            aria-label="Delete section"
            hx-delete={`/sections/${section.id}`}
            hx-target="#channel-groups"
            hx-swap="outerHTML"
            hx-confirm={`Delete section “${section.name}”? Its channels move to Channels.`}
          >
            <Icon name="trash" size={14} />
          </button>
        ) : null}
      </header>
      <ul class="channel-list">
        {channels.map((channel) => (
          <ChannelRow channel={channel} label={labels.get(channel.provider) ?? channel.provider} />
        ))}
      </ul>
    </section>
  );
}

function ChannelRow({ channel, label }: { channel: ChannelWithStats; label: string }) {
  return (
    <li class="channel-row" draggable="true" data-channel-id={channel.id}>
      <a class="channel-link" href={`/channels/${channel.id}`} draggable="false">
        <span class="source-icon" data-tip={label}>
          <Icon name={sourceIcon(channel.provider)} />
        </span>
        <span class="title">{channel.title}</span>
        <span class="muted handle">{channel.handle}</span>
      </a>
      <span class="stats" data-tip={`${channel.analyzed} of ${channel.posts} posts analyzed`}>
        {channel.analyzed}/{channel.posts}
      </span>
      <CheckStatus channel={channel} />
      <FollowToggle channel={channel} />
    </li>
  );
}
