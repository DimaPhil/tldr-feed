import { ARCHETYPE_IDS, type SlugProblem } from '@tldr-feed/showcase-contract';
import type { ItemCounts, ShowcaseStatus, ShowcaseSummary } from '../../../domain/showcase.js';
import { Icon } from '../components/icon.js';
import { AgentFields, type ProviderOption } from '../components/prompt-row.js';
import {
  type SourceChannel,
  type SourceChoice,
  SourceRows,
} from '../components/showcase-sources.js';
import { Layout } from '../layout.js';

const STATUS_TIPS: Record<ShowcaseStatus, string> = {
  draft: 'Visible only through a preview link',
  live: 'Open to readers',
  paused: 'Taken down for readers; everything else is kept',
  archived: 'Taken down for good',
};

export function StatusBadge({ status }: { status: ShowcaseStatus }) {
  const tone = status === 'live' ? ' ok' : status === 'draft' ? ' accent' : '';
  return (
    <span class={`badge${tone}`} data-tip={STATUS_TIPS[status]}>
      {status[0]!.toUpperCase() + status.slice(1)}
    </span>
  );
}

/** Item counts as one line; only what is not zero. */
export function countsLine(counts: ItemCounts): string {
  return (
    [
      [counts.published, 'published'],
      [counts.pending, 'pending'],
      [counts.review, 'to review'],
      [counts.failed, 'failed'],
    ] as const
  )
    .filter(([count]) => count > 0)
    .map(([count, label]) => `${count} ${label}`)
    .join(' · ');
}

/** The site's public address as a link, or its subdomain while the public app has not answered. */
export function PublicAddress({ site }: { site: { slug: string; siteUrl: string | null } }) {
  if (!site.siteUrl || !/^https?:\/\//u.test(site.siteUrl))
    return (
      <span class="muted" data-tip="The public app has not confirmed this address yet">
        {site.slug}
      </span>
    );
  return (
    <a
      class="muted handle-link"
      href={site.siteUrl}
      target="_blank"
      rel="noopener"
      hx-boost="false"
    >
      {site.siteUrl.replace(/^https?:\/\//u, '').replace(/\/$/u, '')}
      <Icon name="external" size={12} />
    </a>
  );
}

export function ShowcasesPage({ showcases }: { showcases: ShowcaseSummary[] }) {
  return (
    <Layout title="Showcases" section="showcases">
      <div class="page-head">
        <h1 data-tip="Public sites published from chosen channels">Showcases</h1>
        <div class="toolbar">
          <button
            type="button"
            class="btn primary"
            hx-get="/showcases/new"
            hx-target="body"
            hx-swap="beforeend"
          >
            <Icon name="plus" />
            New
          </button>
        </div>
      </div>
      {showcases.length === 0 ? (
        <div class="empty-state">
          <Icon name="web" size={28} />
          <p>No showcases yet</p>
        </div>
      ) : (
        <section class="card">
          <div class="rows">
            {showcases.map((site) => (
              <div class="job-row showcase-row" data-status={site.status}>
                <a class="job-title showcase-name" href={`/showcases/${site.id}`}>
                  {site.name}
                </a>
                <PublicAddress site={site} />
                {site.syncError ? (
                  <span class="badge danger" data-tip={site.syncError}>
                    Refused
                  </span>
                ) : null}
                <span class="spacer"></span>
                <span
                  class="job-when muted"
                  data-tip={`${site.sources} source${site.sources === 1 ? '' : 's'} · ${site.counts.skipped} skipped · ${site.counts.withdrawn} withdrawn`}
                >
                  {countsLine(site.counts) || 'Nothing published'}
                </span>
                <StatusBadge status={site.status} />
              </div>
            ))}
          </div>
        </section>
      )}
    </Layout>
  );
}

/** What the subdomain field says about its value while it is typed. */
export function SlugFeedback({ slug, problem }: { slug: string; problem: SlugProblem | null }) {
  if (!slug) return <span id="slug-feedback" class="slug-feedback muted"></span>;
  if (problem)
    return (
      <span id="slug-feedback" class="slug-feedback error">
        {problem === 'reserved'
          ? `“${slug}” is a reserved name`
          : '3–32 lowercase letters, digits or hyphens; no hyphen first or last'}
      </span>
    );
  return (
    <span id="slug-feedback" class="slug-feedback ok">
      <Icon name="check" size={12} />
      {slug}
    </span>
  );
}

export interface NewShowcaseProps {
  channels: SourceChannel[];
  /** The sources to start with: the channel (and topic) the dialog was opened from. */
  sources: SourceChoice[];
  llmProviders: ProviderOption[];
  /** The agent to suggest for drafting. */
  suggested: { provider: string; model: string | null } | null;
}

/** Fetched on demand and opened by `app.js` (`data-modal`); creating redirects to the new page. */
export function NewShowcaseDialog({
  channels,
  sources,
  llmProviders,
  suggested,
}: NewShowcaseProps) {
  return (
    <dialog id="new-showcase" class="dialog wide" data-modal>
      <form
        hx-post="/showcases"
        hx-disabled-elt="find button[type=submit]"
        hx-disinherit="hx-disabled-elt"
      >
        <header>
          <h2 data-tip="A draft: nothing is public until you press Go live">New showcase</h2>
          <button type="button" class="icon-btn" data-close aria-label="Close">
            <Icon name="x" />
          </button>
        </header>
        <div class="stack">
          <div class="field">
            <label
              class="setting-label"
              for="new-slug"
              data-tip="The site's address: <subdomain>.<domain>"
            >
              Subdomain
            </label>
            <input
              id="new-slug"
              name="slug"
              required
              minlength={3}
              maxlength={32}
              autocomplete="off"
              spellcheck={false}
              placeholder="cooking-fit"
              hx-get="/showcases/slug"
              hx-trigger="input changed delay:300ms"
              hx-target="#slug-feedback"
              hx-swap="outerHTML"
              hx-sync="this:replace"
            />
            <SlugFeedback slug="" problem={null} />
          </div>
          <div class="field">
            <label class="setting-label" for="new-name" data-tip="Empty: the subdomain">
              Site name
            </label>
            <input id="new-name" name="name" maxlength={80} autocomplete="off" />
            <select name="archetype" aria-label="Archetype" data-tip="The site's layout">
              {ARCHETYPE_IDS.map((id) => (
                <option value={id}>{id[0]!.toUpperCase() + id.slice(1)}</option>
              ))}
            </select>
          </div>
          <div class="field top">
            <span
              class="setting-label"
              data-tip="Whole channels, or single topics of a Telegram forum"
            >
              Sources
            </span>
            <SourceRows channels={channels} rows={sources} />
          </div>
          {/* First among the submit buttons: Enter in a field creates without asking an agent. */}
          <div class="actions">
            <button type="submit" class="btn primary">
              <Icon name="check" />
              Create
            </button>
          </div>
          <details class="prompt-row">
            <summary>
              <span class="prompt-type wide">
                <Icon name="sparkles" />
                Draft with agent
              </span>
              <span class="prompt-state muted">Optional</span>
            </summary>
            <div class="prompt-body">
              <textarea
                name="brief"
                rows={4}
                maxlength={4000}
                placeholder="What the site is for, who reads it, how it should look…"
                aria-label="Brief"
              ></textarea>
              <AgentFields
                listId="models-new-showcase"
                providers={llmProviders}
                chosen={suggested}
                required={false}
              />
              <div class="actions">
                <button
                  type="submit"
                  class="btn"
                  name="draft"
                  value="1"
                  data-tip="Creates it and lets the agent write its configuration"
                >
                  <Icon name="sparkles" />
                  Create and draft
                </button>
              </div>
            </div>
          </details>
        </div>
      </form>
    </dialog>
  );
}
