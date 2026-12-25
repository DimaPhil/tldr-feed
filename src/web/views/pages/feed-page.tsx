import type { FeedPage as Page } from '../../../channels/post-feed.js';
import type { Category, Channel, Section } from '../../../domain/models.js';
import type { PublishBadge } from '../../../domain/showcase.js';
import { type FeedKey, SINCE_OPTIONS, STATUS_OPTIONS, TYPE_OPTIONS } from '../../feed-filter.js';
import { FilterSelect } from '../components/filter-select.js';
import { Icon } from '../components/icon.js';
import { PostList } from '../components/post-list.js';
import { Layout } from '../layout.js';

interface Props {
  page: Page;
  params: Partial<Record<FeedKey, string>>;
  channels: Channel[];
  sections: Section[];
  categories: Category[];
  badges?: Map<number, PublishBadge[]> | undefined;
}

/** Posts of every channel, newest first, under day headings, with filters kept in the URL. */
export function FeedPage({ page, params, channels, sections, categories, badges }: Props) {
  const byTitle = channels.toSorted((a, b) => a.title.localeCompare(b.title));
  return (
    <Layout title="Feed" section="feed" search={false}>
      <div class="page-head">
        <h1>Feed</h1>
      </div>
      <form
        id="filters"
        class="filters wrap"
        hx-get="/feed/posts"
        hx-trigger="input delay:400ms, change, submit"
        hx-target="#posts"
        hx-sync="this:replace"
      >
        <label class="search">
          <Icon name="search" />
          <input
            type="search"
            name="q"
            value={params.q ?? ''}
            placeholder="Search all posts"
            aria-label="Search posts"
          />
        </label>
        <FilterSelect
          name="section"
          label="Section"
          value={params.section}
          options={[['', 'All sections'], ...sections.map((s) => [String(s.id), s.name] as const)]}
        />
        <FilterSelect
          name="channel"
          label="Channel"
          value={params.channel}
          options={[['', 'All channels'], ...byTitle.map((c) => [String(c.id), c.title] as const)]}
        />
        {categories.length > 0 ? (
          <FilterSelect
            name="category"
            label="Category"
            value={params.category}
            options={[['', 'All categories'], ...categories.map((c) => [c.name, c.name] as const)]}
          />
        ) : null}
        <FilterSelect name="status" label="Status" value={params.status} options={STATUS_OPTIONS} />
        <FilterSelect name="type" label="Content type" value={params.type} options={TYPE_OPTIONS} />
        <FilterSelect name="since" label="Published" value={params.since} options={SINCE_OPTIONS} />
      </form>
      <div id="posts" class="posts dated">
        {channels.length === 0 ? (
          <div class="empty-state">
            <Icon name="rss" size={28} />
            <p>
              No channels yet: <a href="/channels">add one</a>
            </p>
          </div>
        ) : (
          <PostList
            url="/feed/posts"
            page={page}
            filter={params}
            channels={new Map(channels.map((channel) => [channel.id, channel]))}
            badges={badges}
          />
        )}
      </div>
    </Layout>
  );
}
