import type { FeedPage } from '../../../channels/post-feed.js';
import type { Category, Channel, Prompt, Section } from '../../../domain/models.js';
import type { SourceProvider } from '../../../sources/source-provider.js';
import { CheckStatus } from '../components/check-status.js';
import { FollowToggle } from '../components/follow-toggle.js';
import { Icon, sourceIcon } from '../components/icon.js';
import { PostList } from '../components/post-list.js';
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
}

export function ChannelPage(props: Props) {
  const { channel, source, page, categories, sections } = props;
  return (
    <Layout title={channel.title} section="channels">
      <div class="page-head">
        <div class="title-block">
          <h1>
            <span class="source-icon" data-tip={source.label}>
              <Icon name={sourceIcon(source.id)} size={20} />
            </span>
            {channel.title}
          </h1>
          <a class="muted handle-link" href={channel.url} target="_blank" rel="noopener">
            {channel.handle}
            <Icon name="external" size={12} />
          </a>
        </div>
        <div class="toolbar">
          {sections.length > 0 ? (
            <select
              name="sectionId"
              aria-label="Section"
              hx-post={`/channels/${channel.id}/section`}
              hx-trigger="change"
              hx-swap="none"
            >
              <option value="">No section</option>
              {sections.map((section) => (
                <option value={String(section.id)} selected={section.id === channel.sectionId}>
                  {section.name}
                </option>
              ))}
            </select>
          ) : null}
          <CheckStatus channel={channel} />
          <FollowToggle channel={channel} />
          <button
            type="button"
            class="icon-btn"
            data-tip="Check for new posts"
            aria-label="Check for new posts"
            hx-post={`/channels/${channel.id}/sync`}
            hx-target="#posts"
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

function PromptsDialog({ channel, source, prompts, globalPrompts, llmProviders }: Props) {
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
