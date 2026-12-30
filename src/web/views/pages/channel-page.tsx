import { html } from 'hono/html';
import type { FeedPage } from '../../../channels/post-feed.js';
import type { Category, Channel, Prompt, Section, SiteCount } from '../../../domain/models.js';
import type { PublishBadge } from '../../../domain/showcase.js';
import type { SourceProvider } from '../../../sources/source-provider.js';
import { ChannelAvatar } from '../components/channel-avatar.js';
import { CheckStatus } from '../components/check-status.js';
import { ChannelOptionsMenu } from '../components/channel-options-menu.js';
import { type GlobalMedia, MediaProviderRow, hasSpeech } from '../components/media-provider-row.js';
import { FollowSelect } from '../components/follow-select.js';
import { LinkPrompts } from '../components/analyze-form.js';
import { Icon } from '../components/icon.js';
import { ChannelPosts } from '../components/post-list.js';
import { LinkTitleInput } from '../components/link-forms.js';
import { SectionPicker } from '../components/section-picker.js';
import { type ProviderOption, PromptRow } from '../components/prompt-row.js';
import { type FeedKey, STATUS_OPTIONS, TYPE_OPTIONS } from '../../feed-filter.js';
import { Layout } from '../layout.js';
import { FilterSelect } from '../components/filter-select.js';

interface Props {
  channel: Channel;
  source: SourceProvider;
  page: FeedPage;
  categories: Category[];
  topics: readonly { id: number; title: string; count: number }[];
  sections: Section[];
  prompts: Prompt[];
  globalPrompts: Prompt[];
  llmProviders: ProviderOption[];
  /** The global media settings this channel follows unless it chooses its own. */
  globalMedia: GlobalMedia;
  /** Unsorted's sites, which group its links; null elsewhere. */
  sites: SiteCount[] | null;
  /** The filters from the URL. */
  params: Partial<Record<FeedKey, string>>;
  /** The showcases that take this channel or its topics. */
  showcases?: { id: number; slug: string }[];
  /** What deleting the channel takes down: live showcase entries, on how many showcases. */
  withdraws?: { items: number; showcases: number };
  badges?: Map<number, PublishBadge[]> | undefined;
}

/** Opens the channel's showcase (a menu of them when several), or a new one made from it. */
function ShowcaseButton({ channel, showcases }: Pick<Props, 'channel' | 'showcases'>) {
  const sites = [...new Map((showcases ?? []).map((site) => [site.id, site])).values()];
  const [only] = sites;
  if (!only)
    return (
      <button
        type="button"
        class="icon-btn"
        data-tip="New showcase"
        aria-label="New showcase"
        hx-get={`/showcases/new?channel=${channel.id}`}
        hx-include="#topics"
        hx-target="body"
        hx-swap="beforeend"
      >
        <Icon name="web" />
      </button>
    );
  if (sites.length === 1)
    return (
      <a
        class="icon-btn accent"
        href={`/showcases/${only.id}`}
        data-tip={`Showcase ${only.slug}`}
        aria-label={`Showcase ${only.slug}`}
      >
        <Icon name="web" />
      </a>
    );
  return (
    <details class="menu">
      <summary class="icon-btn accent" data-tip="Showcases" aria-label="Showcases">
        <Icon name="web" />
      </summary>
      <div class="menu-panel" role="menu">
        {sites.map((site) => (
          <a role="menuitem" href={`/showcases/${site.id}`}>
            {site.slug}
          </a>
        ))}
      </div>
    </details>
  );
}

export function TopicPicker({
  topics,
  selected = '',
  oob,
}: {
  topics: Props['topics'];
  selected: string | undefined;
  oob?: boolean;
}) {
  const missing = selected && !topics.some((topic) => String(topic.id) === selected);
  const empty = topics.filter(({ count }) => !count);
  const option = ({ id, title, count }: Props['topics'][number]) => (
    <option value={String(id)} selected={String(id) === selected}>
      <span>{title}</span>
      {count ? (
        <small>
          <span> · </span>
          {count}
        </small>
      ) : null}
    </option>
  );
  return (
    <select
      id="topics"
      name="topic"
      aria-label="Topic"
      hidden={!topics.length && !selected}
      hx-swap-oob={oob ? 'outerHTML' : undefined}
    >
      {html`<button type="button"><selectedcontent></selectedcontent></button>`}
      <option value="" selected={!selected}>
        All topics
      </option>
      {topics.filter(({ count }) => count).map(option)}
      {missing ? (
        <option value={selected} selected>
          Topic #{selected}
        </option>
      ) : null}
      {empty.length ? <optgroup label="No posts yet">{empty.map(option)}</optgroup> : null}
    </select>
  );
}

export function ChannelPage(props: Props) {
  const { channel, source, page, categories, sections, params } = props;
  // A collection of saved links: links are added by hand, there is no source to check.
  const collection = Boolean(source.postFromLink);
  const { items = 0, showcases: sites = 0 } = props.withdraws ?? {};
  const withdrawal =
    items > 0
      ? ` This withdraws ${items} live showcase ${items === 1 ? 'entry' : 'entries'} from ${sites} ${sites === 1 ? 'showcase' : 'showcases'}.`
      : '';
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
              <FollowSelect channel={channel} />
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
          <ShowcaseButton channel={channel} showcases={props.showcases} />
          <button
            type="button"
            class="icon-btn"
            data-tip={collection ? 'Delete collection' : 'Delete channel'}
            aria-label={collection ? 'Delete collection' : 'Delete channel'}
            hx-delete={`/channels/${channel.id}`}
            hx-confirm={`Delete ${channel.title} and its ${collection ? 'links' : 'posts'}?${withdrawal}`}
          >
            <Icon name="trash" />
          </button>
        </div>
      </div>
      <form
        id="filters"
        class="filters wrap"
        hx-get={`/channels/${channel.id}/posts`}
        hx-trigger="input delay:400ms from:find .search, change[target.type!='search'], submit"
        hx-target="#posts"
        hx-sync="this:replace"
      >
        <label class="search">
          <Icon name="search" />
          <input
            type="search"
            name="q"
            value={params.q ?? ''}
            placeholder="Search"
            aria-label="Search posts"
          />
        </label>
        {channel.provider === 'telegram' ? (
          <TopicPicker topics={props.topics} selected={params.topic} />
        ) : null}
        {params.site ? <input type="hidden" name="site" value={params.site} /> : null}
        {categories.length > 0 ? (
          <FilterSelect
            name="category"
            label="Category"
            value={params.category}
            options={[['', 'All categories'], ...categories.map((c) => [c.name, c.name] as const)]}
          />
        ) : null}
        <FilterSelect name="status" label="Status" value={params.status} options={STATUS_OPTIONS} />
        {source.contentTypes.length > 1 ? (
          <FilterSelect
            name="type"
            label="Content type"
            value={params.type}
            options={TYPE_OPTIONS.filter(
              ([type]) => !type || (source.contentTypes as readonly string[]).includes(type),
            )}
          />
        ) : null}
      </form>
      <div id="posts" class="posts">
        <ChannelPosts
          channelId={channel.id}
          page={page}
          filter={params}
          sites={props.sites}
          badges={props.badges}
        />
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
        hx-on--after-request="if (event.detail.elt === this && event.detail.successful) { this.reset(); this.querySelector('.link-prompts').replaceChildren(); this.closest('dialog').close(); }"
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
        <input type="hidden" name="collection" value={String(channel.id)} />
        <LinkPrompts trigger="input[target.name=='input'] delay:600ms from:closest form" />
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
      {channel.provider === 'telegram' ? (
        <select
          id="prompt-scope"
          hidden
          name="topicId"
          aria-label="Prompt scope"
          data-tip="Topic prompts override channel prompts for the selected topic only"
          hx-get={`/channels/${channel.id}/prompts`}
          hx-target="#prompt-rows"
          hx-sync="this:replace"
        >
          <option value="">Channel defaults</option>
          <optgroup label="Topics"></optgroup>
        </select>
      ) : null}
      <div id="prompt-rows">
        {source.contentTypes.map((type) => (
          <PromptRow
            baseUrl={`/channels/${channel.id}/prompts`}
            contentType={type}
            prompt={prompts.find((prompt) => prompt.contentType === type) ?? null}
            inherited={globalPrompts.find((prompt) => prompt.contentType === type) ?? null}
            llmProviders={llmProviders}
          />
        ))}
      </div>
    </dialog>
  );
}
