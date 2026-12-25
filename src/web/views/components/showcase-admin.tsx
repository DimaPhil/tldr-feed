import type { PublisherStats } from '../../../showcase/showcase-publisher.js';
import type { ConnectionTest } from '../../../showcase/showcase-service.js';

/**
 * Why the publisher waits, with what ends the wait: a setting (linked, unless `settings` is false
 * because they are right there), or trying again now, which posts to `resume` and replaces `target`.
 */
export function PublisherPause(props: {
  stats: PublisherStats;
  resume: string;
  target: string;
  settings?: boolean;
}) {
  const { paused } = props.stats;
  if (!paused) return null;
  const until =
    paused.until === null
      ? ''
      : `\nTries again at ${new Date(paused.until).toISOString().slice(11, 16)} UTC`;
  const bySetting = paused.reason === 'off' || paused.reason === 'unconfigured';
  return (
    <>
      <span class="badge danger" data-tip={`${paused.message}${until}`}>
        {paused.reason === 'off' ? 'Publishing paused' : `Paused: ${paused.reason}`}
      </span>
      {!bySetting ? (
        <button
          type="button"
          class="btn small"
          data-tip="Try again now"
          hx-post={props.resume}
          hx-target={props.target}
          hx-swap="outerHTML"
        >
          Resume
        </button>
      ) : props.settings === false ? null : (
        <a class="btn small" href="/admin" data-tip="Admin → Integrations → Showcase">
          Settings
        </a>
      )}
    </>
  );
}

/**
 * Under the Showcase settings: whether the publisher runs, and a test of the connection. It
 * refreshes itself when one of those settings is saved, since that changes the publisher's state.
 */
export function ShowcaseAdminStatus(props: {
  stats: PublisherStats;
  /** What the last test answered, or why it failed. */
  test?: ConnectionTest | { error: string };
}) {
  const { stats, test } = props;
  return (
    <div
      id="showcase-status"
      class="row setting showcase-status"
      hx-get="/admin/showcase"
      hx-trigger="htmx:afterRequest[detail.requestConfig.elt.closest('form.setting') !== null] from:closest .settings-group"
      hx-swap="outerHTML"
    >
      <span class="setting-label" data-tip="What the publisher does right now">
        <span class={`dot${stats.paused ? ' error' : ' on'}`}></span>
        Connection
      </span>
      {stats.paused ? (
        <PublisherPause
          stats={stats}
          resume="/admin/showcase/resume"
          target="#showcase-status"
          settings={false}
        />
      ) : (
        <span
          class="muted"
          data-tip={`${stats.published} published · ${stats.failed} failed since the start`}
        >
          Publishing
        </span>
      )}
      {test === undefined ? null : 'error' in test ? (
        <span class="badge danger" data-tip={test.error}>
          Test failed
        </span>
      ) : (
        <>
          <span class="badge ok" data-tip={`Images: ${test.assetUpload} upload`}>
            {test.baseDomain}
          </span>
          <span class="badge" data-tip="How a showcase is addressed">
            {(test.routing ?? 'subdomain') === 'path' ? 'Path routing' : 'Subdomain routing'}
          </span>
          <span
            class={`badge${test.compatible ? ' ok' : ' danger'}`}
            data-tip={`The public app accepts contract ${test.contract.min}–${test.contract.max}`}
          >
            {test.compatible ? 'Contract compatible' : 'Contract mismatch'}
          </span>
        </>
      )}
      <span class="spacer"></span>
      <button
        type="button"
        class="btn"
        data-tip="Asks the public app who it is"
        hx-post="/admin/showcase/test"
        hx-target="#showcase-status"
        hx-swap="outerHTML"
        hx-disabled-elt="this"
      >
        Test
      </button>
    </div>
  );
}
