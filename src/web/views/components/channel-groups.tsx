import type { ChannelWithStats } from '../../../db/channels-repo.js';
import type { Section } from '../../../domain/models.js';
import type { SourceProvider } from '../../../sources/source-provider.js';
import { ChannelActivityBadge, ChannelActivityPoller, anyBusy } from './channel-activity.js';
import { ChannelAvatar } from './channel-avatar.js';
import { CheckStatus } from './check-status.js';
import { FollowSelect } from './follow-select.js';
import { Icon } from './icon.js';

interface Props {
  sections: Section[];
  channels: ChannelWithStats[];
  sources: SourceProvider[];
}

/**
 * Slack-style sections: channels are dragged between them, sections are dragged to reorder
 * and collapse per browser. Unsectioned channels are listed last under "Channels".
 */
export function ChannelGroups({ sections, channels, sources }: Props) {
  if (channels.length === 0 && sections.length === 0)
    return (
      <div id="channel-groups" class="empty-state">
        <Icon name="rss" size={28} />
        <p>No channels yet</p>
      </div>
    );
  const labels = new Map(sources.map((source) => [source.id, source.label]));
  const collections = new Set(
    sources.filter((source) => source.postFromLink).map((source) => source.id),
  );
  const bySection = Map.groupBy(channels, (channel) => channel.sectionId);
  return (
    <div id="channel-groups" class="channel-groups">
      {sections.map((section) => (
        <Group
          section={section}
          channels={bySection.get(section.id) ?? []}
          labels={labels}
          collections={collections}
        />
      ))}
      <Group
        section={null}
        channels={bySection.get(null) ?? []}
        labels={labels}
        collections={collections}
      />
      <ChannelActivityPoller busy={anyBusy(channels)} />
    </div>
  );
}

function Group(props: {
  section: Section | null;
  channels: ChannelWithStats[];
  labels: Map<string, string>;
  /** Sources whose channels are collections of saved links. */
  collections: Set<string>;
}) {
  const { section, channels, labels, collections } = props;
  const name = section?.name ?? 'Channels';
  return (
    <section class="channel-group" data-section={section?.id ?? ''}>
      <header class="group-head" draggable={section ? 'true' : undefined}>
        <button
          type="button"
          class="group-toggle"
          data-collapse
          aria-expanded="true"
          aria-label={`Collapse ${name}`}
        >
          <Icon name="chevron" size={14} />
          <span class="group-name">{name}</span>
        </button>
        <span class="count">{channels.length}</span>
        {section ? <SectionActions section={section} /> : null}
        <button
          type="button"
          class="icon-btn add-to-section"
          data-open="add-channel"
          data-section-id={section?.id ?? ''}
          data-tip={`Add channel to ${name}`}
          aria-label={`Add channel to ${name}`}
        >
          <Icon name="plus" size={15} />
        </button>
      </header>
      <ul class="channel-list">
        {channels.map((channel) => (
          <ChannelRow
            channel={channel}
            label={
              collections.has(channel.provider)
                ? 'Collection of saved links'
                : (labels.get(channel.provider) ?? channel.provider)
            }
            collection={collections.has(channel.provider)}
          />
        ))}
      </ul>
    </section>
  );
}

function SectionActions({ section }: { section: Section }) {
  return (
    <>
      <form
        class="rename"
        hidden
        hx-post={`/sections/${section.id}`}
        hx-target="#channel-groups"
        hx-swap="outerHTML"
      >
        <input name="name" value={section.name} required aria-label="Section name" />
      </form>
      <span class="group-actions">
        <button
          type="button"
          class="icon-btn"
          data-rename
          data-tip="Rename"
          aria-label="Rename section"
        >
          <Icon name="pencil" size={13} />
        </button>
        <button
          type="button"
          class="icon-btn"
          data-tip="Delete section"
          aria-label="Delete section"
          hx-delete={`/sections/${section.id}`}
          hx-target="#channel-groups"
          hx-swap="outerHTML"
          hx-confirm={`Delete section “${section.name}”? Its channels move to Channels; its digests are deleted.`}
        >
          <Icon name="trash" size={13} />
        </button>
      </span>
    </>
  );
}

function ChannelRow(props: { channel: ChannelWithStats; label: string; collection: boolean }) {
  const { channel, label, collection } = props;
  return (
    <li
      class="channel-row"
      draggable="true"
      data-channel-id={channel.id}
      data-provider={collection ? 'collection' : channel.provider}
      data-failed={channel.failed > 0 ? 'true' : undefined}
      data-name={`${channel.title} ${channel.handle}`.toLowerCase()}
    >
      <a class="channel-link" href={`/channels/${channel.id}`}>
        <ChannelAvatar channel={channel} label={label} />
        <span class="title">{channel.title}</span>
        <span class="muted handle">{channel.handle}</span>
      </a>
      <ChannelActivityBadge channelId={channel.id} activity={channel} />
      <span
        class="stats"
        data-tip={`${channel.analyzed} of ${channel.posts} posts analyzed${
          channel.failed > 0 ? `, ${channel.failed} failed` : ''
        }`}
      >
        {channel.analyzed}/{channel.posts}
        {channel.failed > 0 ? <span class="failed"> · {channel.failed} failed</span> : null}
      </span>
      {/* A collection is saved to by hand: nothing to check or follow. */}
      {collection ? (
        <span class="no-follow"></span>
      ) : (
        <>
          <CheckStatus channel={channel} />
          <FollowSelect channel={channel} />
        </>
      )}
    </li>
  );
}
