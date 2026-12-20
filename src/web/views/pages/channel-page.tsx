import type { FeedPage } from '../../../channels/post-feed.js';
import type { Category, Channel, Prompt, Section, SiteCount } from '../../../domain/models.js';
import type { SourceProvider } from '../../../sources/source-provider.js';
import { ChannelAvatar } from '../components/channel-avatar.js';
import { CheckStatus } from '../components/check-status.js';
import { ChannelOptionsMenu } from '../components/channel-options-menu.js';
import { type GlobalMedia, MediaProviderRow, hasSpeech } from '../components/media-provider-row.js';
import { FollowToggle } from '../components/follow-toggle.js';
import { Icon } from '../components/icon.js';
import { ChannelPosts } from '../components/post-list.js';
import { LinkTitleInput } from '../components/link-forms.js';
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
  /** The global media settings this channel follows unless it chooses its own. */
  globalMedia: GlobalMedia;
  /** Unsorted's sites, which group its links; null elsewhere. */
  sites: SiteCount[] | null;
}

export function ChannelPage(props: Props) {
  const { channel, source, page, categories, sections } = props;
  // A collection of saved links: links are added by hand, there is no source to check.
  const collection = Boolean(source.postFromLink);
  return (
    <Layout title={channel.title} section="channels">
      <div class="page-head">
        <div class="title-block">
          <h1>
            <ChannelAvatar
              channel={channel}
              label={collection ? 'Collection of saved links' : source.label}
              size={32}
            />
            {channel.title}
          </h1>
          {collection ? null : (
            <a class="muted handle-link" href={channel.url} target="_blank" rel="noopener">
              {channel.handle}
              <Icon name="external" size={12} />
            </a>
          )}
        </div>
        <div class="toolbar">
          <SectionPicker channel={channel} sections={sections} />
          <ChannelOptionsMenu channel={channel} toggles={source.toggles} />
          {collection ? (
            <>
              <button
                type="button"
                class="icon-btn"
                data-tip="Rename"
                aria-label="Rename collection"
                data-open="rename-collection"
              >
                <Icon name="pencil" />
              </button>
              <button type="button" class="btn primary" data-open="add-link">
                <Icon name="plus" />
                Add link
              </button>
            </>
          ) : (
            <>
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
            </>
          )}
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
            data-tip={collection ? 'Delete collection' : 'Delete channel'}
            aria-label={collection ? 'Delete collection' : 'Delete channel'}
            hx-delete={`/channels/${channel.id}`}
            hx-confirm={`Delete ${channel.title} and its ${collection ? 'links' : 'posts'}?`}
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
        <ChannelPosts channelId={channel.id} page={page} filter={{}} sites={props.sites} />
      </div>
      <PromptsDialog {...props} />
      {collection ? (
        <>
          <AddLinkDialog channel={channel} hint={source.inputHint} />
          <RenameDialog channel={channel} />
        </>
      ) : null}
    </Layout>
  );
}

function AddLinkDialog({ channel, hint }: { channel: Channel; hint: string }) {
  return (
    <dialog id="add-link" class="dialog">
      <form
        hx-post={`/channels/${channel.id}/links`}
        hx-target="#posts"
        hx-disabled-elt="find button[type=submit]"
        hx-on--after-request="if (event.detail.successful) { this.reset(); this.closest('dialog').close(); }"
      >
        <header>
          <h2 data-tip="A page with one embedded video, or a direct video, audio or image link">
            Add link
          </h2>
          <button type="button" class="icon-btn" data-close aria-label="Close">
            <Icon name="x" />
          </button>
        </header>
        <div class="row">
          <input name="input" required autocomplete="off" placeholder={hint} aria-label="Link" />
          <button type="submit" class="btn primary">
            <Icon name="sparkles" />
            Save and analyze
          </button>
        </div>
        <LinkTitleInput />
      </form>
    </dialog>
  );
}

function RenameDialog({ channel }: { channel: Channel }) {
  return (
    <dialog id="rename-collection" class="dialog small">
      <form hx-post={`/channels/${channel.id}/rename`} hx-disabled-elt="find button[type=submit]">
        <header>
          <h2>Rename collection</h2>
          <button type="button" class="icon-btn" data-close aria-label="Close">
            <Icon name="x" />
          </button>
        </header>
        <div class="row">
          <input
            name="name"
            required
            maxlength={100}
            value={channel.title}
            aria-label="Collection name"
          />
          <button type="submit" class="btn primary">
            Save
          </button>
        </div>
      </form>
    </dialog>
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
        <MediaProviderRow
          channel={channel}
          global={props.globalMedia}
          speech={hasSpeech(source.contentTypes)}
        />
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
