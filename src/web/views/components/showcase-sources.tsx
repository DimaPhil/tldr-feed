import type { Child } from 'hono/jsx';
import { Icon } from './icon.js';

export interface SourceChannel {
  id: number;
  title: string;
  provider: string;
}

export interface TopicChoice {
  id: number;
  title: string;
}

/** A source as its row shows it: the channel, the topic (null: all of it) and the topics to offer. */
export interface SourceChoice {
  channelId: number | null;
  topicId: number | null;
  topics: TopicChoice[];
}

/**
 * A list of rows the browser adds, removes and reorders (see `app.js`): `row` renders one for a
 * token, and the template's `__row__` token is replaced for every row added.
 */
export function ListEditor<T>(props: {
  items: T[];
  /** What a new row starts as. */
  blank: T;
  row: (item: T, token: string) => Child;
  add: string;
  class?: string;
}) {
  const { items, blank, row, add } = props;
  return (
    <div class={`list-editor${props.class ? ` ${props.class}` : ''}`} data-list>
      {items.map((item, index) => row(item, String(index)))}
      <template data-list-template>{row(blank, '__row__')}</template>
      <button type="button" class="btn ghost" data-list-add>
        <Icon name="plus" size={14} />
        {add}
      </button>
    </div>
  );
}

export function RemoveRow() {
  return (
    <button type="button" class="icon-btn" data-list-remove data-tip="Remove" aria-label="Remove">
      <Icon name="x" size={14} />
    </button>
  );
}

/** The topics of a channel as options: its whole feed first. Filled in when a channel is chosen. */
export function TopicOptions({
  topics,
  selected,
}: {
  topics: TopicChoice[];
  selected?: number | null;
}) {
  return (
    <>
      <option value="">Whole channel</option>
      {topics.map((topic) => (
        <option value={String(topic.id)} selected={topic.id === selected}>
          {topic.title}
        </option>
      ))}
    </>
  );
}

/** The channels a showcase takes, each as a whole or by one of its (Telegram) topics. */
export function SourceRows({
  channels,
  rows,
}: {
  channels: SourceChannel[];
  rows: SourceChoice[];
}) {
  const sorted = channels.toSorted((a, b) => a.title.localeCompare(b.title));
  return (
    <ListEditor
      class="source-rows"
      items={rows}
      blank={{ channelId: null, topicId: null, topics: [] }}
      add="Add a source"
      row={(source, token) => (
        <div class="list-row" data-row>
          <select
            name={`source.${token}.channel`}
            required
            aria-label="Channel"
            hx-get="/showcases/topics"
            hx-trigger="change"
            hx-target="next select"
            hx-swap="innerHTML"
          >
            <option value="" disabled selected={source.channelId === null}>
              Channel…
            </option>
            {sorted.map((channel) => (
              <option value={String(channel.id)} selected={channel.id === source.channelId}>
                {channel.title}
              </option>
            ))}
          </select>
          <select name={`source.${token}.topic`} aria-label="Topic">
            <TopicOptions topics={source.topics} selected={source.topicId} />
          </select>
          <RemoveRow />
        </div>
      )}
    />
  );
}
