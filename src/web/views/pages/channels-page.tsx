import type { ChannelWithStats } from '../../../db/channels-repo.js';
import type { Section } from '../../../domain/models.js';
import type { SourceProvider } from '../../../sources/source-provider.js';
import { AddChannelDialog } from '../components/add-channel-dialog.js';
import { ChannelGroups } from '../components/channel-groups.js';
import { Icon } from '../components/icon.js';
import { Layout } from '../layout.js';

interface Props {
  channels: ChannelWithStats[];
  sections: Section[];
  sources: SourceProvider[];
}

export function ChannelsPage({ channels, sections, sources }: Props) {
  return (
    <Layout title="Channels" section="channels">
      <div class="page-head">
        <h1>Channels</h1>
        <div class="toolbar">
          <button
            type="button"
            class="icon-btn"
            data-tip="New section"
            aria-label="New section"
            data-open="new-section"
          >
            <Icon name="folder" />
          </button>
          <button type="button" class="btn primary" data-open="add-channel" data-section-id="">
            <Icon name="plus" />
            Add
          </button>
        </div>
      </div>
      <ChannelGroups sections={sections} channels={channels} sources={sources} />
      <NewSectionDialog />
      <AddChannelDialog sources={sources} sections={sections} />
    </Layout>
  );
}

function NewSectionDialog() {
  return (
    <dialog id="new-section" class="dialog small">
      <form
        hx-post="/sections"
        hx-target="#channel-groups"
        hx-swap="outerHTML"
        hx-on--after-request="if (event.detail.successful) { this.reset(); this.closest('dialog').close(); }"
      >
        <header>
          <h2>New section</h2>
          <button type="button" class="icon-btn" data-close aria-label="Close">
            <Icon name="x" />
          </button>
        </header>
        <div class="row">
          <input name="name" required placeholder="AI, Trading…" aria-label="Section name" />
          <button type="submit" class="btn primary">
            Create
          </button>
        </div>
      </form>
    </dialog>
  );
}
