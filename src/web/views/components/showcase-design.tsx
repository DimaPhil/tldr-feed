import {
  ARCHETYPE_IDS,
  FONT_IDS,
  type HomeBlock,
  type Issue,
  type ShowcaseConfigV1,
  SOURCE_LINK_MODES,
  THEME_COLOR_KEYS,
  THEME_DENSITIES,
  THEME_PRESETS,
  THEME_PRESET_IDS,
  THEME_RADII,
  type ThemeColors,
  type Track,
} from '@tldr-feed/showcase-contract';
import type { Child } from 'hono/jsx';
import type { ShowcaseDraft } from '../../../domain/showcase.js';
import type {
  ConfigImpact,
  ShowcaseDetail,
  SourceTopic,
} from '../../../showcase/showcase-service.js';
import { topicDrift } from '../../showcase-forms.js';
import { Icon } from './icon.js';
import { AgentFields, type ProviderOption } from './prompt-row.js';
import { ListEditor, RemoveRow } from './showcase-sources.js';
import { TimeAgo } from './time-ago.js';

/** Why a configuration was not saved: what is wrong with it, or what it would change. */
export interface SaveFeedback {
  issues?: Issue[];
  impact?: ConfigImpact;
}

const title = (id: string) => id[0]!.toUpperCase() + id.slice(1).replaceAll('-', ' ');

function Options(props: {
  values: readonly string[];
  selected: string | undefined;
  /** What to call a value; the others are named after themselves. */
  labels?: Record<string, string>;
}) {
  const { values, selected, labels = {} } = props;
  // A value the form does not offer (typed into the JSON editor) stays visible and chosen.
  const all = selected && !values.includes(selected) ? [...values, selected] : values;
  return (
    <>
      {all.map((value) => (
        <option value={value} selected={value === selected}>
          {labels[value] ?? title(value)}
        </option>
      ))}
    </>
  );
}

/** A labelled line of a form; `top` aligns the label with the first line of a tall control. */
export function Field(props: {
  label: string;
  tip?: string;
  for?: string;
  top?: boolean;
  children: Child;
}) {
  return (
    <div class={props.top ? 'field top' : 'field'}>
      <label class="setting-label" for={props.for} data-tip={props.tip}>
        {props.label}
      </label>
      {props.children}
    </div>
  );
}

export function Check(props: { name: string; checked: boolean; label: string; tip?: string }) {
  return (
    <label class="check" data-tip={props.tip}>
      <input type="checkbox" name={props.name} value="1" checked={props.checked} />
      {props.label}
    </label>
  );
}

/**
 * What stands between the form and a saved revision: the problems, or the entries a pipeline
 * change publishes and withdraws, with the button that saves it all the same.
 */
export function Feedback({ feedback }: { feedback: SaveFeedback | undefined }) {
  if (!feedback) return null;
  const { issues, impact } = feedback;
  return (
    <>
      {issues && issues.length > 0 ? (
        <ul class="issues" role="alert">
          {issues.map((issue) => (
            <li>
              <code>{issue.path || 'config'}</code> {issue.message}
            </li>
          ))}
        </ul>
      ) : null}
      {impact ? (
        <div class="impact" role="alert">
          <span data-tip="Entries this change would publish and withdraw">
            <strong class="plus">+{impact.add}</strong> /{' '}
            <strong class="minus">−{impact.remove}</strong>
          </span>
          <span class="muted" data-tip="Each is one model call when the showcase asks one">
            {impact.rederive} derived again
          </span>
          <span class="spacer"></span>
          <button type="submit" class="btn primary" name="confirmImpact" value="1">
            Save anyway
          </button>
        </div>
      ) : null}
    </>
  );
}

const RADIUS_LABELS = { none: 'Square', sm: 'Slightly rounded', md: 'Rounded', lg: 'Very rounded' };
const LINK_LABELS = {
  none: 'None',
  'public-youtube': 'Public YouTube videos',
  all: 'Every source',
};

const COLOR_LABELS: Record<(typeof THEME_COLOR_KEYS)[number], string> = {
  bg: 'Background',
  surface: 'Surface',
  text: 'Text',
  muted: 'Muted',
  accent: 'Accent',
  accentText: 'On accent',
  border: 'Border',
};

function Swatches({ prefix, colors }: { prefix: string; colors: ThemeColors }) {
  return (
    <div class="swatches">
      {THEME_COLOR_KEYS.map((key) => (
        <label class="swatch" data-tip={`${COLOR_LABELS[key]} ${colors[key]}`}>
          <input
            type="color"
            name={`${prefix}.${key}`}
            value={colors[key]}
            aria-label={`${prefix === 'dark' ? 'Dark ' : ''}${COLOR_LABELS[key]}`}
          />
        </label>
      ))}
    </div>
  );
}

const HOME_TYPES = [
  'hero',
  'featured',
  'trackGrid',
  'trackRail',
  'latest',
  'search',
  'about',
] as const;

const HOME_LABELS: Record<HomeBlock['type'], string> = {
  hero: 'Hero',
  featured: 'Featured entries',
  trackGrid: 'Grid of tracks',
  trackRail: 'One track',
  latest: 'Latest entries',
  search: 'Search',
  about: 'About',
};

function MoveRow() {
  return (
    <>
      <button
        type="button"
        class="icon-btn"
        data-list-move="up"
        data-tip="Move up"
        aria-label="Move up"
      >
        <Icon name="up" size={14} />
      </button>
      <button
        type="button"
        class="icon-btn"
        data-list-move="down"
        data-tip="Move down"
        aria-label="Move down"
      >
        <Icon name="down" size={14} />
      </button>
    </>
  );
}

function HomeRows({ home, tracks }: { home: HomeBlock[]; tracks: Track[] }) {
  return (
    <ListEditor
      items={home}
      blank={{ type: 'latest', limit: 6 } as HomeBlock}
      add="Add a block"
      row={(block, token) => (
        <div class="list-row home-row" data-row>
          <select name={`home.${token}.type`} class="home-type" aria-label="Block">
            {HOME_TYPES.map((type) => (
              <option value={type} selected={type === block.type}>
                {HOME_LABELS[type]}
              </option>
            ))}
          </select>
          <select name={`home.${token}.trackId`} class="home-track" aria-label="Track">
            <Options
              values={tracks.map((track) => track.id)}
              selected={'trackId' in block ? block.trackId : undefined}
            />
          </select>
          <input
            type="number"
            name={`home.${token}.limit`}
            class="home-limit"
            min={1}
            max={24}
            value={'limit' in block ? String(block.limit) : '6'}
            aria-label="Entries shown"
            data-tip="Entries shown"
          />
          <span class="spacer"></span>
          <MoveRow />
          <RemoveRow />
        </div>
      )}
    />
  );
}

function TrackRows({ tracks }: { tracks: Track[] }) {
  const next = Math.max(-1, ...tracks.map((track) => track.order)) + 1;
  return (
    <ListEditor
      items={tracks.toSorted((a, b) => a.order - b.order)}
      blank={{ id: '', slug: '', title: '', order: next }}
      add="Add a track"
      row={(track, token) => (
        <div class="list-row track-row" data-row>
          <input
            name={`tracks.${token}.title`}
            value={track.title}
            required
            maxlength={80}
            placeholder="Title"
            aria-label="Track title"
          />
          <input
            name={`tracks.${token}.id`}
            class="code"
            value={track.id}
            required
            maxlength={40}
            spellcheck={false}
            placeholder="id"
            aria-label="Track id"
            data-tip="What rules and entries refer to; changing it orphans them"
          />
          <input
            name={`tracks.${token}.slug`}
            class="code"
            value={track.slug}
            required
            maxlength={40}
            spellcheck={false}
            placeholder="slug"
            aria-label="Track slug"
            data-tip="Its address: /t/<slug>"
          />
          <input
            name={`tracks.${token}.description`}
            class="grow"
            value={track.description ?? ''}
            maxlength={400}
            placeholder="Description"
            aria-label="Track description"
          />
          <input
            type="number"
            name={`tracks.${token}.order`}
            class="order"
            value={String(track.order)}
            min={0}
            max={10000}
            aria-label="Order"
            data-tip="Order: lower comes first"
          />
          <RemoveRow />
        </div>
      )}
    />
  );
}

/** The public half of the configuration as a form; saving makes a new revision. */
function DesignForm(props: {
  id: number;
  config: ShowcaseConfigV1;
  hints: string[];
  feedback: SaveFeedback | undefined;
}) {
  const { id, config, hints, feedback } = props;
  const { site } = config;
  const { theme } = site;
  return (
    <form
      id="design-form"
      hx-post={`/showcases/${id}/design`}
      hx-encoding="multipart/form-data"
      hx-target="#showcase-tab"
      hx-swap="outerHTML"
      hx-disabled-elt="find button.save"
    >
      <section class="card stack">
        <h2>Site</h2>
        <Field label="Name" for="site-name">
          <input id="site-name" name="name" required maxlength={80} value={site.name} />
        </Field>
        <Field label="Tagline" for="site-tagline">
          <input id="site-tagline" name="tagline" maxlength={200} value={site.tagline} />
        </Field>
        <Field label="About" for="site-about" top>
          <textarea id="site-about" name="about" rows={3} maxlength={4000}>
            {site.about}
          </textarea>
        </Field>
        <Field label="Archetype" for="site-archetype" tip="The layout the public app renders">
          <select id="site-archetype" name="archetype">
            <Options values={ARCHETYPE_IDS} selected={site.archetype.id} />
          </select>
          <input
            name="locale"
            class="short"
            required
            value={site.locale}
            aria-label="Locale"
            data-tip="Language of the site's own words (BCP-47, e.g. en or ru)"
          />
          <Check
            name="indexable"
            checked={site.indexable}
            label="Indexable"
            tip="Off: search engines are asked to stay away"
          />
        </Field>
        <Field label="Logo" for="site-logo" tip="An image file; SVG is not accepted">
          <input id="site-logo" type="file" name="logo" accept="image/*" />
          {site.logo ? (
            <Check
              name="logoRemove"
              checked={false}
              label={`Remove (${site.logo.width}×${site.logo.height})`}
            />
          ) : null}
        </Field>
      </section>
      <section class="card stack">
        <h2>Look</h2>
        <Field label="Preset" for="theme-preset" tip="Choosing one fills in its colors">
          <select
            id="theme-preset"
            name="preset"
            data-theme-presets={JSON.stringify(THEME_PRESETS)}
          >
            <Options values={THEME_PRESET_IDS} selected={theme.preset} />
          </select>
        </Field>
        <Field label="Colors" tip="Text must stay readable on its background (WCAG AA)">
          <Swatches prefix="color" colors={theme.color} />
        </Field>
        <Field label="Dark colors">
          <Check
            name="dark"
            checked={theme.dark !== undefined}
            label="Own colors in dark mode"
            tip="Off: the site has one look"
          />
          <Swatches prefix="dark" colors={theme.dark ?? theme.color} />
        </Field>
        <Field label="Fonts" for="font-heading">
          <select id="font-heading" name="font.heading" data-tip="Headings">
            <Options values={FONT_IDS} selected={theme.font.heading} />
          </select>
          <select name="font.body" aria-label="Body font" data-tip="Body text">
            <Options values={FONT_IDS} selected={theme.font.body} />
          </select>
        </Field>
        <Field label="Shape" for="theme-radius">
          <select id="theme-radius" name="radius" data-tip="Corner radius">
            <Options values={THEME_RADII} selected={theme.radius} labels={RADIUS_LABELS} />
          </select>
          <select name="density" aria-label="Density" data-tip="Density">
            <Options values={THEME_DENSITIES} selected={theme.density} />
          </select>
        </Field>
      </section>
      <section class="card">
        <h2 data-tip="The blocks of the home page, top to bottom">Home</h2>
        <HomeRows home={site.home} tracks={site.tracks} />
      </section>
      <section class="card">
        <div class="jobs-group-head">
          <h2 data-tip="The sections entries are filed under">Tracks</h2>
          {hints.length > 0 ? (
            <span class="badge danger" data-tip={hints.join('\n')}>
              {`Topics changed · ${hints.length}`}
            </span>
          ) : null}
        </div>
        <TrackRows tracks={site.tracks} />
      </section>
      <section class="card stack">
        <h2>Entries</h2>
        <Field
          label="Source links"
          for="item-links"
          tip="Whether an entry links back to its source"
        >
          <select id="item-links" name="sourceLinks">
            <Options
              values={SOURCE_LINK_MODES}
              selected={site.item.sourceLinks}
              labels={LINK_LABELS}
            />
          </select>
          <Check name="timestamps" checked={site.item.timestamps} label="Timestamps" />
          <Check name="attribution" checked={site.item.attribution} label="Name the channel" />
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

/** How the latest agent draft goes; polls while it runs and reloads the page once it is done. */
export function DraftStatus({ id, draft }: { id: number; draft: ShowcaseDraft | undefined }) {
  const running = draft?.status === 'queued' || draft?.status === 'running';
  const polling = running
    ? {
        'hx-get': `/showcases/${id}/draft`,
        'hx-trigger': "every 3s [document.visibilityState === 'visible']",
        'hx-swap': 'outerHTML',
      }
    : {};
  return (
    <span id="draft-status" class="draft-status" data-status={draft?.status} {...polling}>
      {running && draft ? (
        <span class="badge running" data-tip={`${draft.provider} · ${draft.model}`}>
          <span class="spinner"></span>
          {draft.status === 'queued' ? 'Waiting for the agent' : 'The agent is writing'}
        </span>
      ) : draft?.status === 'failed' ? (
        <span class="badge danger" data-tip={draft.error ?? 'Failed'}>
          Draft failed
        </span>
      ) : draft?.status === 'done' ? (
        <span class="muted">
          Drafted revision {draft.resultRevision} <TimeAgo date={draft.finishedAt} />
        </span>
      ) : null}
    </span>
  );
}

export interface AgentCardProps {
  id: number;
  drafts: ShowcaseDraft[];
  llmProviders: ProviderOption[];
  suggested: { provider: string; model: string | null } | null;
}

/** Lets an agent write the configuration from a brief, or change the current one as told. */
export function AgentCard({ id, drafts, llmProviders, suggested }: AgentCardProps) {
  const [latest] = drafts;
  return (
    <section class="card">
      <form
        class="stack"
        hx-post={`/showcases/${id}/draft`}
        hx-target="#draft-status"
        hx-swap="outerHTML"
      >
        <textarea
          name="brief"
          rows={3}
          maxlength={4000}
          aria-label="Brief"
          placeholder="What the site is for and how it should look, or what to change…"
        >
          {latest?.status === 'failed' ? latest.brief : ''}
        </textarea>
        <div class="row agent-row">
          <AgentFields
            listId={`models-showcase-${id}`}
            providers={llmProviders}
            chosen={latest ?? suggested}
            eager
          />
          <DraftStatus id={id} draft={latest} />
          <span class="spacer"></span>
          <button
            type="submit"
            class="btn"
            data-tip="Writes the whole configuration anew from the brief and the sources"
          >
            <Icon name="sparkles" />
            Draft with agent
          </button>
          <button
            type="submit"
            class="btn"
            name="refine"
            value="1"
            data-tip="Changes the current draft as the brief says"
          >
            Refine with AI
          </button>
        </div>
      </form>
    </section>
  );
}

/** The whole configuration as JSON, validated on save like the forms. */
function JsonEditor(props: { id: number; text: string; feedback: SaveFeedback | undefined }) {
  const { id, text, feedback } = props;
  return (
    <details class="prompt-row" id="config-json" open={feedback !== undefined}>
      <summary>
        <span class="prompt-type wide">JSON</span>
        <span class="prompt-state muted">The whole configuration, both halves</span>
      </summary>
      <form hx-post={`/showcases/${id}/config`} hx-target="#showcase-tab" hx-swap="outerHTML">
        <textarea
          name="config"
          rows={24}
          class="code"
          spellcheck={false}
          aria-label="Configuration"
        >
          {text}
        </textarea>
        <Feedback feedback={feedback} />
        <div class="actions">
          <button type="submit" class="btn primary">
            <Icon name="check" />
            Save
          </button>
        </div>
      </form>
    </details>
  );
}

function Revisions({ detail }: { detail: ShowcaseDetail }) {
  const { showcase, revisions } = detail;
  const current = showcase.previewRevision;
  return (
    <section class="card">
      <h2 data-tip="Every save is a new revision; rolling back makes an old one current again">
        Revisions
      </h2>
      <div class="rows">
        {revisions.map((revision) => (
          <div class="job-row">
            <span class="revision-number">#{revision.revision}</span>
            {revision.revision === showcase.liveRevision ? (
              <span class="badge ok" data-tip="What readers see">
                Live
              </span>
            ) : null}
            {revision.revision === current && current !== showcase.liveRevision ? (
              <span class="badge accent" data-tip="What the editor and a preview link show">
                Draft
              </span>
            ) : null}
            <span class="badge">{revision.origin}</span>
            <span class="job-title muted">{revision.note ?? ''}</span>
            <span class="spacer"></span>
            <span class="job-when muted">
              <TimeAgo date={revision.createdAt} />
            </span>
            {revision.revision === current ? (
              <span class="icon-btn-placeholder"></span>
            ) : (
              <button
                type="button"
                class="icon-btn"
                data-tip={`Roll back to revision ${revision.revision}`}
                aria-label={`Roll back to revision ${revision.revision}`}
                hx-post={`/showcases/${showcase.id}/rollback/${revision.revision}`}
                hx-confirm={`Make revision ${revision.revision} the current configuration again?`}
                hx-target="#showcase-tab"
                hx-swap="outerHTML"
              >
                <Icon name="refresh" size={14} />
              </button>
            )}
          </div>
        ))}
      </div>
    </section>
  );
}

export interface DesignTabProps {
  detail: ShowcaseDetail;
  topics: SourceTopic[];
  /** The form as it was sent, when it was not saved. */
  attempt?: { config: ShowcaseConfigV1; feedback: SaveFeedback };
  /** The JSON as it was sent, when it was not saved. */
  jsonAttempt?: { text: string; feedback: SaveFeedback };
}

/** Design & Taxonomy: the public half as a form, the whole as JSON, and the revisions. */
export function DesignTab({ detail, topics, attempt, jsonAttempt }: DesignTabProps) {
  const { showcase, draft } = detail;
  const config = attempt?.config ?? draft?.config;
  return (
    <div id="showcase-tab">
      {config ? (
        <DesignForm
          id={showcase.id}
          config={config}
          hints={draft ? topicDrift(draft.config, detail.sources, topics) : []}
          feedback={attempt?.feedback}
        />
      ) : (
        <p class="post-error">
          The stored configuration cannot be read: roll back to an earlier revision, or save a valid
          one as JSON.
        </p>
      )}
      <JsonEditor
        id={showcase.id}
        text={jsonAttempt?.text ?? (draft ? JSON.stringify(draft.config, null, 2) : '')}
        feedback={jsonAttempt?.feedback}
      />
      <Revisions detail={detail} />
    </div>
  );
}
