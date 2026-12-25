import {
  EXTRACTION_PROVIDERS,
  RULE_CONTENT_TYPES,
  type ShowcaseConfigV1,
  type Track,
} from '@tldr-feed/showcase-contract';
import type { Category } from '../../../domain/models.js';
import type { ShowcaseDetail, SourceTopic } from '../../../showcase/showcase-service.js';
import { utcMinutes } from '../../showcase-forms.js';
import { Icon } from './icon.js';
import { AgentFields, type ProviderOption } from './prompt-row.js';
import { Check, Feedback, Field, type SaveFeedback } from './showcase-design.js';
import {
  ListEditor,
  RemoveRow,
  type SourceChannel,
  type SourceChoice,
  SourceRows,
} from './showcase-sources.js';

interface Choice {
  id: number;
  label: string;
}

/** Several of a list of ids; one the list no longer has stays chosen, shown by its number. */
function MultiSelect(props: {
  name: string;
  label: string;
  choices: Choice[];
  selected: number[] | undefined;
  tip?: string;
}) {
  const { name, label, choices, selected = [], tip } = props;
  const gone = selected.filter((id) => !choices.some((choice) => choice.id === id));
  const all = [...choices, ...gone.map((id) => ({ id, label: `#${id} (gone)` }))];
  return (
    <select
      multiple
      name={name}
      aria-label={label}
      data-tip={tip}
      size={Math.min(Math.max(all.length, 2), 5)}
    >
      {all.map((choice) => (
        <option value={String(choice.id)} selected={selected.includes(choice.id)}>
          {choice.label}
        </option>
      ))}
    </select>
  );
}

function TrackSelect(props: { name: string; id?: string; tracks: Track[]; selected: string }) {
  const { name, tracks, selected } = props;
  const known = tracks.some((track) => track.id === selected);
  return (
    <select name={name} id={props.id} aria-label="Track" required>
      {tracks.map((track) => (
        <option value={track.id} selected={track.id === selected}>
          {track.title}
        </option>
      ))}
      {selected && !known ? (
        <option value={selected} selected>
          {`${selected} (no such track)`}
        </option>
      ) : null}
    </select>
  );
}

type Mapping = ShowcaseConfigV1['pipeline']['mapping'][number];

function MappingRows(props: {
  config: ShowcaseConfigV1;
  topics: Choice[];
  categories: Choice[];
  channels: Choice[];
}) {
  const { config, topics, categories, channels } = props;
  const blank: Mapping = { when: {}, trackId: config.pipeline.defaultTrackId };
  return (
    <ListEditor
      items={config.pipeline.mapping}
      blank={blank}
      add="Add a mapping"
      row={(entry, token) => (
        <div class="list-row mapping-row" data-row>
          {topics.length > 0 || entry.when.topicIds ? (
            <MultiSelect
              name={`mapping.${token}.topicIds`}
              label="Topics"
              tip="Posts of any of these topics; none chosen: any topic"
              choices={topics}
              selected={entry.when.topicIds}
            />
          ) : null}
          {categories.length > 0 || entry.when.categoryIds ? (
            <MultiSelect
              name={`mapping.${token}.categoryIds`}
              label="Categories"
              tip="Posts with any of these categories; none chosen: any"
              choices={categories}
              selected={entry.when.categoryIds}
            />
          ) : null}
          <select name={`mapping.${token}.channelId`} aria-label="Channel">
            <option value="">Any channel</option>
            {channels.map((channel) => (
              <option value={String(channel.id)} selected={channel.id === entry.when.channelId}>
                {channel.label}
              </option>
            ))}
          </select>
          <Icon name="chevron" size={14} />
          <TrackSelect
            name={`mapping.${token}.trackId`}
            tracks={config.site.tracks}
            selected={entry.trackId}
          />
          <input
            name={`mapping.${token}.tags`}
            class="grow"
            value={entry.tags?.join(', ') ?? ''}
            placeholder="Tags"
            aria-label="Extra tags"
            data-tip="Extra tags, separated by commas"
          />
          <RemoveRow />
        </div>
      )}
    />
  );
}

/** The private half of the configuration as a form: what is published, where, and how. */
function RulesForm(props: {
  id: number;
  config: ShowcaseConfigV1;
  topics: Choice[];
  categories: Choice[];
  channels: Choice[];
  llmProviders: ProviderOption[];
  feedback: SaveFeedback | undefined;
}) {
  const { id, config, topics, categories, channels, feedback } = props;
  const { publish, extraction } = config.pipeline;
  const { rules } = publish;
  const agents = props.llmProviders.filter((provider) =>
    (EXTRACTION_PROVIDERS as readonly string[]).includes(provider.id),
  );
  return (
    <form
      id="rules-form"
      hx-post={`/showcases/${id}/rules`}
      hx-target="#showcase-tab"
      hx-swap="outerHTML"
      hx-disabled-elt="find button.save"
      hx-disinherit="hx-disabled-elt"
    >
      <section class="card stack">
        <h2>Publishing</h2>
        <Field label="New posts" for="publish-mode">
          <select id="publish-mode" name="mode">
            <option value="manual" selected={publish.mode === 'manual'}>
              Published by hand
            </option>
            <option value="auto" selected={publish.mode === 'auto'}>
              Published when analyzed
            </option>
          </select>
          <input
            type="datetime-local"
            name="autoSince"
            value={utcMinutes(publish.autoSince)}
            aria-label="Published since"
            data-tip="Only posts published from this time on (UTC); empty: from now on"
          />
        </Field>
        <Field
          label="Analyzed again"
          for="publish-sync"
          tip="What a new analysis of a published post does"
        >
          <select id="publish-sync" name="syncOnReanalysis">
            <option value="auto" selected={publish.syncOnReanalysis === 'auto'}>
              Publish the new version
            </option>
            <option value="review" selected={publish.syncOnReanalysis === 'review'}>
              Hold it for review
            </option>
            <option value="ignore" selected={publish.syncOnReanalysis === 'ignore'}>
              Keep the published version
            </option>
          </select>
        </Field>
      </section>
      <section class="card stack">
        <h2 data-tip="A post is published by itself only when every rule that is set holds">
          Rules
        </h2>
        {topics.length > 0 || rules.topicAllow || rules.topicDeny ? (
          <Field label="Topics" top>
            <MultiSelect
              name="topicAllow"
              label="Allowed topics"
              tip="Only these topics; none chosen: all"
              choices={topics}
              selected={rules.topicAllow}
            />
            <MultiSelect
              name="topicDeny"
              label="Excluded topics"
              tip="Never these topics"
              choices={topics}
              selected={rules.topicDeny}
            />
          </Field>
        ) : null}
        {categories.length > 0 || rules.categoryAny || rules.categoryDeny ? (
          <Field label="Categories" top>
            <MultiSelect
              name="categoryAny"
              label="Required categories"
              tip="At least one of these; none chosen: any"
              choices={categories}
              selected={rules.categoryAny}
            />
            <MultiSelect
              name="categoryDeny"
              label="Excluded categories"
              tip="None of these"
              choices={categories}
              selected={rules.categoryDeny}
            />
          </Field>
        ) : null}
        <Field label="Content" tip="At least one of the checked kinds; none checked: any">
          {RULE_CONTENT_TYPES.map((type) => (
            <label class="check">
              <input
                type="checkbox"
                name="contentTypes"
                value={type}
                checked={rules.contentTypes?.includes(type) ?? false}
              />
              {type[0]!.toUpperCase() + type.slice(1)}
            </label>
          ))}
          <Check
            name="requireArticle"
            checked={rules.requireArticle === true}
            label="Has an article"
          />
        </Field>
        <Field
          label="Analysis length"
          for="rule-chars"
          tip="Shortest analysis published, in characters"
        >
          <input
            id="rule-chars"
            type="number"
            name="minChars"
            class="short"
            min={0}
            max={100000}
            value={rules.minChars === undefined ? '' : String(rules.minChars)}
            placeholder="Any"
          />
        </Field>
        <Field
          label="Excluded phrases"
          for="rule-excludes"
          tip="One per line; a post or analysis containing one is not published"
          top
        >
          <textarea id="rule-excludes" name="textExcludes" rows={2}>
            {rules.textExcludes?.join('\n') ?? ''}
          </textarea>
        </Field>
        <Field
          label="Fit check"
          for="rule-fit"
          tip="The extraction model also judges whether a post belongs; what it doubts waits in Needs review"
          top
        >
          <Check name="requireFit" checked={publish.requireFit} label="Ask the model" />
          <textarea
            id="rule-fit"
            name="fitCriteria"
            rows={2}
            maxlength={2000}
            placeholder="What belongs on the site"
          >
            {publish.fitCriteria ?? ''}
          </textarea>
        </Field>
      </section>
      <section class="card stack">
        <h2 data-tip="The first matching line gives a post its track and extra tags">Mapping</h2>
        <MappingRows config={config} topics={topics} categories={categories} channels={channels} />
        <Field label="Otherwise" for="default-track" tip="The track of posts no line matches">
          <TrackSelect
            name="defaultTrackId"
            id="default-track"
            tracks={config.site.tracks}
            selected={config.pipeline.defaultTrackId}
          />
        </Field>
      </section>
      <section class="card stack">
        <h2>Extraction</h2>
        <Field label="Entries are" for="extraction-mode">
          <select id="extraction-mode" name="extractionMode">
            <option value="direct" selected={extraction.mode === 'direct'}>
              The stored analysis as it is
            </option>
            <option value="structured_llm" selected={extraction.mode === 'structured_llm'}>
              Extracted by a model (one call per post)
            </option>
          </select>
        </Field>
        <Field label="Model" tip="Needed for extraction by a model and for the fit check">
          <AgentFields
            listId={`models-extraction-${id}`}
            providers={agents}
            chosen={
              extraction.provider
                ? { provider: extraction.provider, model: extraction.model ?? null }
                : null
            }
            required={false}
            eager
          />
        </Field>
        <Field
          label="Instructions"
          for="extraction-addendum"
          tip="Added to the extraction prompt"
          top
        >
          <textarea id="extraction-addendum" name="promptAddendum" rows={3} maxlength={4000}>
            {extraction.promptAddendum ?? ''}
          </textarea>
        </Field>
      </section>
      <Feedback feedback={feedback} />
      <div class="actions">
        <button type="submit" class="btn primary save">
          <Icon name="check" />
          Save
        </button>
      </div>
    </form>
  );
}

export interface RulesTabProps {
  detail: ShowcaseDetail;
  topics: SourceTopic[];
  categories: Category[];
  /** Every channel, for the sources. */
  channels: SourceChannel[];
  llmProviders: ProviderOption[];
  /** The form as it was sent, when it was not saved. */
  attempt?: { config: ShowcaseConfigV1; feedback: SaveFeedback };
}

/** Rules & Extraction: the sources, and the private half of the configuration. */
export function RulesTab(props: RulesTabProps) {
  const { detail, topics, attempt } = props;
  const { showcase, sources } = detail;
  const config = attempt?.config ?? detail.draft?.config;
  const listed = topics.filter((topic) => topic.visible);
  const rows: SourceChoice[] = sources.map((source) => ({
    channelId: source.channelId,
    topicId: source.topicId,
    topics: [
      ...listed
        .filter((topic) => topic.channelId === source.channelId)
        .map((topic) => ({ id: topic.topicId, title: topic.title })),
      // A source topic that left the directory stays chosen until it is replaced.
      ...(source.topicId !== null && source.topicHidden
        ? [{ id: source.topicId, title: `${source.topicTitle ?? `#${source.topicId}`} (hidden)` }]
        : []),
    ],
  }));
  const sourceChannels = [...new Map(sources.map((s) => [s.channelId, s.channelTitle]))].map(
    ([id, label]) => ({ id, label }),
  );
  return (
    <div id="showcase-tab">
      <section class="card">
        <form
          class="stack"
          hx-post={`/showcases/${showcase.id}/sources`}
          hx-target="#showcase-tab"
          hx-swap="outerHTML"
        >
          <h2 data-tip="Whole channels, or single topics of a Telegram forum">Sources</h2>
          <SourceRows channels={props.channels} rows={rows} />
          <div class="actions">
            <button type="submit" class="btn">
              Save sources
            </button>
          </div>
        </form>
      </section>
      {config ? (
        <RulesForm
          id={showcase.id}
          config={config}
          topics={listed.map((topic) => ({ id: topic.topicId, label: topic.title }))}
          categories={props.categories.map((category) => ({
            id: category.id,
            label: category.name,
          }))}
          channels={sourceChannels}
          llmProviders={props.llmProviders}
          feedback={attempt?.feedback}
        />
      ) : (
        <p class="post-error">
          The stored configuration cannot be read: repair it under Design &amp; Taxonomy.
        </p>
      )}
    </div>
  );
}
