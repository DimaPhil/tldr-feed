import type { Child } from 'hono/jsx';
import type {
  BackfillPreview,
  ShowcaseDetail,
  SourceTopic,
  VerifyReport,
} from '../../../showcase/showcase-service.js';
import { Icon } from '../components/icon.js';
import { Layout } from '../layout.js';
import { PublicAddress, StatusBadge, countsLine } from './showcases-page.js';

export type ShowcaseTab = 'items' | 'design' | 'rules';

const TABS: [ShowcaseTab, string, string][] = [
  ['items', '', 'Items'],
  ['design', '/design', 'Design & Taxonomy'],
  ['rules', '/rules', 'Rules & Extraction'],
];

/** The showcase's name, address and state, and everything done to it as a whole. */
export function ShowcaseHeader({ detail }: { detail: ShowcaseDetail }) {
  const { showcase, counts } = detail;
  const url = `/showcases/${showcase.id}`;
  const name = detail.draft?.config.site.name ?? showcase.slug;
  const { status } = showcase;
  const act = {
    'hx-target': '#showcase-head',
    'hx-swap': 'outerHTML',
    'hx-disabled-elt': 'this',
  };
  return (
    <div class="page-head showcase-head" id="showcase-head">
      <div class="title-block">
        <h1>
          <span class="showcase-title">{name}</span>
          <StatusBadge status={status} />
          {showcase.syncError ? (
            <span class="badge danger" data-tip={showcase.syncError}>
              Refused
            </span>
          ) : null}
        </h1>
        <span class="showcase-address">
          <PublicAddress site={showcase} />
          <button
            type="button"
            class="icon-btn"
            data-tip="Change the subdomain"
            aria-label="Change the subdomain"
            data-open="rename-showcase"
          >
            <Icon name="pencil" size={12} />
          </button>
          <span
            class="muted"
            data-tip={`${counts.skipped} skipped · ${counts.withdrawn} withdrawn`}
          >
            {countsLine(counts)}
          </span>
        </span>
      </div>
      <div class="toolbar">
        {status === 'archived' ? null : (
          <>
            <button
              type="button"
              class="icon-btn"
              data-tip="Publish existing posts"
              aria-label="Publish existing"
              data-open="backfill-dialog"
            >
              <Icon name="clock" />
            </button>
            <button
              type="button"
              class="icon-btn"
              data-tip="Verify: compare the public site with what should be on it"
              aria-label="Verify"
              hx-post={`${url}/verify`}
              hx-target="#showcase-report"
              hx-disabled-elt="this"
            >
              <Icon name="check" />
            </button>
            <button
              type="button"
              class="icon-btn"
              data-tip="Republish all: send the site and every entry again"
              aria-label="Republish all"
              hx-post={`${url}/republish`}
              hx-confirm={`Send ${name} and all its published entries to the public app again?`}
              {...act}
            >
              <Icon name="refresh" />
            </button>
            <button
              type="button"
              class="btn"
              data-tip="The draft site, through a link that works for 24 hours"
              hx-post={`${url}/preview`}
              hx-target="this"
              hx-swap="outerHTML"
              hx-disabled-elt="this"
            >
              Preview
            </button>
          </>
        )}
        {status === 'draft' ? (
          <button
            type="button"
            class="btn primary"
            hx-post={`${url}/live`}
            hx-confirm={`Open ${showcase.slug} to the public? Anyone will be able to read what is published there, and you confirm you have the right to publish this content.`}
            {...act}
          >
            Go live
          </button>
        ) : null}
        {status === 'draft' || status === 'live' ? (
          <button
            type="button"
            class="icon-btn"
            data-tip="Pause: take the site down for readers, keep everything"
            aria-label="Pause"
            hx-post={`${url}/pause`}
            hx-confirm={`Take ${showcase.slug} down for readers?`}
            {...act}
          >
            <Icon name="pause" />
          </button>
        ) : null}
        {status === 'paused' ? (
          <button type="button" class="btn primary" hx-post={`${url}/resume`} {...act}>
            <Icon name="play" />
            Resume
          </button>
        ) : null}
        {status === 'archived' ? (
          <button
            type="button"
            class="icon-btn danger"
            data-tip="Delete: removes it from the public app and frees the subdomain"
            aria-label="Delete"
            hx-delete={url}
            hx-confirm={`Delete ${showcase.slug} for good, with everything published on it?`}
          >
            <Icon name="trash" />
          </button>
        ) : (
          <button
            type="button"
            class="icon-btn danger"
            data-tip="Archive: take the site down for good"
            aria-label="Archive"
            hx-post={`${url}/archive`}
            hx-confirm={`Archive ${showcase.slug}? The site goes down; an archived showcase can only be deleted.`}
            {...act}
          >
            <Icon name="archive" />
          </button>
        )}
      </div>
    </div>
  );
}

/** A minted preview link, in place of the button that asked for it: it opens in a new tab. */
export function PreviewLink({ url }: { url: string }) {
  return (
    <a
      class="btn"
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      hx-boost="false"
      data-tip="The draft site; the link works for 24 hours"
    >
      Open preview
      <Icon name="external" size={14} />
    </a>
  );
}

export function ShowcasePage(props: {
  detail: ShowcaseDetail;
  tab: ShowcaseTab;
  topics: SourceTopic[];
  children: Child;
}) {
  const { detail, tab, topics, children } = props;
  const { showcase } = detail;
  const url = `/showcases/${showcase.id}`;
  return (
    <Layout title={detail.draft?.config.site.name ?? showcase.slug} section="showcases">
      <ShowcaseHeader detail={detail} />
      <nav class="tabs showcase-tabs" aria-label="Showcase">
        {TABS.map(([id, path, label]) => (
          <a href={`${url}${path}`} aria-current={id === tab ? 'page' : undefined}>
            {label}
          </a>
        ))}
      </nav>
      <div id="showcase-report"></div>
      {children}
      <BackfillDialog id={showcase.id} topics={topics} />
      <dialog id="rename-showcase" class="dialog small">
        <form hx-post={`${url}/rename`} hx-disabled-elt="find button[type=submit]">
          <header>
            <h2 data-tip="The site moves to the new address; the old one stops working">
              Subdomain
            </h2>
            <button type="button" class="icon-btn" data-close aria-label="Close">
              <Icon name="x" />
            </button>
          </header>
          <div class="row">
            <input
              name="slug"
              required
              minlength={3}
              maxlength={32}
              autocomplete="off"
              spellcheck={false}
              value={showcase.slug}
              aria-label="Subdomain"
            />
            <button type="submit" class="btn primary">
              Save
            </button>
          </div>
        </form>
      </dialog>
    </Layout>
  );
}

/** Publish existing: the posts to consider, then (in `#backfill-result`) the count to confirm. */
function BackfillDialog({ id, topics }: { id: number; topics: SourceTopic[] }) {
  const listed = topics.filter((topic) => topic.visible);
  return (
    <dialog id="backfill-dialog" class="dialog">
      <form
        hx-post={`/showcases/${id}/backfill/preview`}
        hx-target="#backfill-result"
        hx-disabled-elt="find button[type=submit]"
      >
        <header>
          <h2 data-tip="Count first: a dry run. Adding puts analyzed posts of the sources, newest first, behind everything else in the queue; each is still judged by the rules">
            Publish existing
          </h2>
          <button type="button" class="icon-btn" data-close aria-label="Close">
            <Icon name="x" />
          </button>
        </header>
        <div class="stack">
          <div class="field">
            <span class="setting-label" data-tip="By when the post was published; empty: no bound">
              Published
            </span>
            <input type="date" name="since" aria-label="From" />
            <span class="muted">–</span>
            <input type="date" name="until" aria-label="Until" />
          </div>
          {listed.length > 0 ? (
            <div class="field">
              <label class="setting-label" for="backfill-topic">
                Topic
              </label>
              <select id="backfill-topic" name="topic">
                <option value="">All topics</option>
                {listed.map((topic) => (
                  <option value={String(topic.topicId)}>{topic.title}</option>
                ))}
              </select>
            </div>
          ) : null}
          <div class="field">
            <label class="setting-label" for="backfill-limit" data-tip="The newest posts first">
              At most
            </label>
            <input
              id="backfill-limit"
              type="number"
              name="limit"
              min={1}
              max={5000}
              placeholder="500"
            />
          </div>
          <div id="backfill-result" class="backfill-result"></div>
          <div class="actions">
            <button type="submit" class="btn">
              Count
            </button>
          </div>
        </div>
      </form>
    </dialog>
  );
}

/** A backfill's dry run with the button that runs it, or what a run added. */
export function BackfillResult(props: { id: number; preview?: BackfillPreview; added?: number }) {
  const { id, preview, added } = props;
  if (added !== undefined)
    return <p class="muted">{`${added} post${added === 1 ? '' : 's'} added to the queue`}</p>;
  if (!preview) return null;
  const { count, estimatedCompletions: calls } = preview;
  return (
    <>
      <p>
        <strong>{count}</strong> {count === 1 ? 'post' : 'posts'} would be added ·{' '}
        <span data-tip="One per post when the showcase asks an extraction model">
          {calls} model call{calls === 1 ? '' : 's'}
        </span>
      </p>
      {count > 0 ? (
        <button
          type="button"
          class="btn primary"
          hx-post={`/showcases/${id}/backfill`}
          hx-include="closest form"
          hx-target="#backfill-result"
          hx-disabled-elt="this"
        >
          Add {count} {count === 1 ? 'post' : 'posts'}
        </button>
      ) : null}
    </>
  );
}

/** How the public app and the ledger differ, with what puts each difference right. */
export function VerifyResult({ id, report }: { id: number; report: VerifyReport }) {
  const { missing, differing, unexpected } = report;
  const broken = missing.length + differing.length > 0 || !report.tenantMatches;
  return (
    <section class="card verify">
      <div class="jobs-group-head">
        <h2>Verify</h2>
        {report.tenant === null ? (
          <span class="badge danger" data-tip="The public app does not know this showcase">
            Unknown there
          </span>
        ) : report.tenantMatches ? (
          <span class="badge ok">Site matches</span>
        ) : (
          <span
            class="badge danger"
            data-tip={`The public app has ${report.tenant.slug} as ${report.tenant.status}`}
          >
            Site differs
          </span>
        )}
        <span class="muted">
          {[
            `${report.matching} matching`,
            `${report.pending} pending`,
            `${missing.length} missing`,
            `${differing.length} differing`,
            `${unexpected.length} unexpected`,
          ].join(' · ')}
        </span>
        <span class="spacer"></span>
        {unexpected.length > 0 ? (
          <button
            type="button"
            class="btn"
            data-tip="Entries the public app serves that are not published here"
            hx-post={`/showcases/${id}/withdraw-unknown`}
            hx-vals={JSON.stringify({ keys: unexpected.join(',') })}
            hx-target="#showcase-report"
            hx-disabled-elt="this"
          >
            Withdraw {unexpected.length} unexpected
          </button>
        ) : null}
        {broken ? (
          <span class="muted" data-tip="Republish all sends the site and every entry again">
            Republish all repairs it
          </span>
        ) : null}
      </div>
    </section>
  );
}
