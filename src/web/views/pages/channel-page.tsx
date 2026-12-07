import type { FeedPage } from '../../../channels/post-feed.js';
import type { Category, Channel, Prompt, Section } from '../../../domain/models.js';
import type { SourceProvider } from '../../../sources/source-provider.js';
import { ChannelAvatar } from '../components/channel-avatar.js';
import { CheckStatus } from '../components/check-status.js';
import { ChannelOptionsMenu } from '../components/channel-options-menu.js';
import { MediaProviderRow } from '../components/media-provider-row.js';
import { FollowToggle } from '../components/follow-toggle.js';
import { Icon } from '../components/icon.js';
import { PostList } from '../components/post-list.js';
import { SectionPicker } from '../components/section-picker.js';
import { type ProviderOption, PromptRow } from '../components/prompt-row.js';
import { Layout } from '../layout.js';

interface Props {
  channel: Channel;
  source: SourceProvider;
  page: FeedPage;
  categories: Category[];
  sections: Section[];
  prompts: Prompt[];
  globalPrompts: Prompt[];
  llmProviders: ProviderOption[];
  /** The global media provider this channel follows unless it chooses its own. */
  mediaProvider: string;
}

export function ChannelPage(props: Props) {
  const { channel, source, page, categories, sections } = props;
  return (
    <Layout title={channel.title} section="channels">
      <div class="page-head">
        <div class="title-block">
          <h1>
            <ChannelAvatar channel={channel} label={source.label} size={32} />
            {channel.title}
          </h1>
          <a class="muted handle-link" href={channel.url} target="_blank" rel="noopener">
            {channel.handle}
            <Icon name="external" size={12} />
          </a>
        </div>
        <div class="toolbar">
          {sections.length > 0 ? <SectionPicker channel={channel} sections={sections} /> : null}
          <ChannelOptionsMenu channel={channel} toggles={source.toggles} />
          <CheckStatus channel={channel} id="check-status" />
          <FollowToggle channel={channel} />
          <button
            type="button"
            class="icon-btn"
            data-tip="Check for new posts"
            aria-label="Check for new posts"
            hx-post={`/channels/${channel.id}/sync`}
            hx-target="#posts"
            hx-include=".filters"
            hx-disabled-elt="this"
          >
            <Icon name="refresh" />
          </button>
          <button
            type="button"
            class="icon-btn"
            data-tip="Prompts"
            aria-label="Prompts"
            data-open="prompts-dialog"
          >
            <Icon name="sliders" />
          </button>
          <button
            type="button"
            class="icon-btn"
            data-tip="Delete channel"
            aria-label="Delete channel"
            hx-delete={`/channels/${channel.id}`}
            hx-confirm={`Delete ${channel.title} and its posts?`}
          >
            <Icon name="trash" />
          </button>
        </div>
      </div>
      <form
        class="filters"
        hx-get={`/channels/${channel.id}/posts`}
        hx-trigger="input delay:400ms, change, submit"
        hx-target="#posts"
        hx-sync="this:replace"
      >
        <label class="search">
          <Icon name="search" />
          <input type="search" name="q" placeholder="Search" aria-label="Search posts" />
        </label>
        {categories.length > 0 ? (
          <select name="category" aria-label="Category">
            <option value="">All categories</option>
            {categories.map((category) => (
              <option value={category.name}>{category.name}</option>
            ))}
          </select>
        ) : null}
      </form>
      <div id="posts" class="posts">
        <PostList channelId={channel.id} page={page} filter={{}} />
      </div>
      <PromptsDialog {...props} />
    </Layout>
  );
}

function PromptsDialog(props: Props) {
  const { channel, source, prompts, globalPrompts, llmProviders } = props;
  return (
    <dialog id="prompts-dialog" class="dialog wide">
      <header>
        <h2 data-tip="Channel prompts override the global ones for the same content type">
          Prompts
        </h2>
        <button type="button" class="icon-btn" data-close aria-label="Close">
          <Icon name="x" />
        </button>
      </header>
      {source.contentTypes.some((type) => type !== 'text') ? (
        <MediaProviderRow channel={channel} globalProvider={props.mediaProvider} />
      ) : null}
      {source.contentTypes.map((type) => (
        <PromptRow
          baseUrl={`/channels/${channel.id}/prompts`}
          contentType={type}
          prompt={prompts.find((prompt) => prompt.contentType === type) ?? null}
          inherited={globalPrompts.find((prompt) => prompt.contentType === type) ?? null}
          llmProviders={llmProviders}
        />
      ))}
    </dialog>
  );
}
