import type { Track } from '@tldr-feed/showcase-contract';
import type { ShowcaseItem } from '../../../domain/showcase.js';
import type { ItemDetail } from '../../../showcase/showcase-service.js';
import { Icon } from './icon.js';
import { TimeAgo } from './time-ago.js';

/** The filters of the Items tab, as the URL names them. */
export const ITEM_FILTERS = [
  ['', 'All items'],
  ['live', 'Public'],
  ['review', 'Needs review'],
  ['pending', 'In progress'],
  ['failed', 'Failed'],
  ['skipped', 'Skipped'],
  ['withdrawn', 'Withdrawn'],
] as const;

export type ItemFilterId = (typeof ITEM_FILTERS)[number][0];

/** Whether an entry is on its way off the public site: unpublished here, still served there. */
const withdrawing = (item: ShowcaseItem) => item.live && item.intent === 'withhold';

function ItemBadge({ item }: { item: ShowcaseItem }) {
  if (item.running)
    return (
      <span class="badge running">
        <span class="spinner"></span>
        {withdrawing(item) ? 'Withdrawing' : 'Publishing'}
      </span>
    );
  if (withdrawing(item))
    return (
      <span class="badge" data-tip="Unpublished here; the public app has not confirmed it yet">
        Withdrawal pending
      </span>
    );
  if (item.status === 'failed')
    return (
      <span class="badge danger" data-tip={item.error ?? 'Failed'}>
        Failed
      </span>
    );
  if (item.status === 'review')
    return (
      <span class="badge accent" data-tip={item.skipReason ?? 'Held for a decision'}>
        Needs review
      </span>
    );
  if (item.dirty)
    return item.retryAt ? (
      <span class="badge" data-tip={item.error ?? undefined}>
        Retry {item.attempts + 1}
      </span>
    ) : (
      <span class="badge">Queued</span>
    );
  if (item.live) return <span class="badge ok">Published</span>;
  if (item.status === 'skipped')
    return (
      <span class="badge" data-tip={item.skipReason ?? 'Does not qualify'}>
        Skipped
      </span>
    );
  return <span class="badge">{item.status[0]!.toUpperCase() + item.status.slice(1)}</span>;
}

export function ItemRow({ item }: { item: ShowcaseItem }) {
  const url = `/showcases/${item.showcaseId}/items/${item.itemKey}`;
  const action = (path: string, label: string, tip: string, primary = false) => (
    <button
      type="button"
      class={`btn small${primary ? ' primary' : ''}`}
      data-tip={tip}
      hx-post={`${url}/${path}`}
      hx-target={`#item-${item.itemKey}`}
      hx-swap="outerHTML"
      hx-disabled-elt="this"
    >
      {label}
    </button>
  );
  const held = item.status === 'review' && !item.live;
  const shown = item.live && item.intent !== 'withhold';
  // On its way to the site: it can be taken out of the queue, not published once more.
  const coming = !item.live && item.dirty && item.intent !== 'withhold' && item.status !== 'failed';
  return (
    <div class="job-row item-row" id={`item-${item.itemKey}`} data-status={item.status}>
      <ItemBadge item={item} />
      {item.updateAvailable ? (
        <span class="badge accent" data-tip="The post was analyzed again; the public copy is older">
          Update available
        </span>
      ) : null}
      {item.frozen ? (
        <span class="badge" data-tip="Kept at its published version">
          Frozen
        </span>
      ) : null}
      {Object.keys(item.overrides).length > 0 ? (
        <span class="badge" data-tip={`Set by hand: ${Object.keys(item.overrides).join(', ')}`}>
          Edited
        </span>
      ) : null}
      <button
        type="button"
        class="job-title link"
        data-tip="Edit what this entry says"
        hx-get={url}
        hx-target="body"
        hx-swap="beforeend"
      >
        {item.title}
      </button>
      <span class="spacer"></span>
      <span class="job-when muted">
        <TimeAgo date={item.lastPublishedAt ?? item.queuedAt} />
      </span>
      {held
        ? action('publish-anyway', 'Publish anyway', 'Publish it whatever the check said', true)
        : null}
      {held ? action('dismiss', 'Dismiss', 'Keep it out for good') : null}
      {item.updateAvailable
        ? action('accept', 'Accept', 'Publish the newest analysis', true)
        : null}
      {item.updateAvailable && item.live
        ? action('dismiss', 'Dismiss', 'Keep the published version')
        : null}
      {shown
        ? item.frozen
          ? action('unfreeze', 'Unfreeze', 'Follow the post again; publishes a waiting update')
          : action('freeze', 'Freeze', 'Keep this version when the post is analyzed again')
        : null}
      {shown ? action('unpublish', 'Unpublish', 'Withdraw it and keep it out') : null}
      {coming && !held
        ? action('unpublish', 'Cancel', 'Take it out of the queue and keep it out')
        : null}
      {!shown && !held && !coming && item.postId !== null
        ? action('publish', 'Publish', 'Publish it whatever the rules say')
        : null}
      {item.publicUrl ? (
        <a
          class="icon-btn"
          href={item.publicUrl}
          target="_blank"
          rel="noopener"
          hx-boost="false"
          data-tip="Open on the site"
          aria-label="Open on the site"
        >
          <Icon name="external" size={14} />
        </a>
      ) : (
        <span class="icon-btn-placeholder"></span>
      )}
      {item.postId === null ? (
        <span class="icon-btn-placeholder"></span>
      ) : (
        <a
          class="icon-btn"
          href={`/posts/${item.postId}`}
          data-tip="Open the post"
          aria-label="Open the post"
        >
          <Icon name="text" size={14} />
        </a>
      )}
    </div>
  );
}

export interface ItemRowsProps {
  showcaseId: number;
  items: ShowcaseItem[];
  status: ItemFilterId;
  /** Offset of the next page; null at the end. */
  next: number | null;
}

/** A page of entries and the button that loads the next one in its place. */
export function ItemRows({ showcaseId, items, status, next }: ItemRowsProps) {
  const more =
    next === null
      ? null
      : `/showcases/${showcaseId}/items?${new URLSearchParams({
          ...(status ? { status } : {}),
          offset: String(next),
        })}`;
  return (
    <>
      {items.map((item) => (
        <ItemRow item={item} />
      ))}
      {more ? (
        <button
          type="button"
          class="load-more"
          hx-get={more}
          hx-target="this"
          hx-swap="outerHTML"
          hx-disabled-elt="this"
        >
          Load more
        </button>
      ) : null}
    </>
  );
}

/** The Items tab: the ledger, filterable, with each entry's actions. */
export function ItemsTab(props: ItemRowsProps & { failed: number }) {
  const { showcaseId, items, status, failed } = props;
  return (
    <div id="showcase-tab">
      <form class="filters" method="get" action={`/showcases/${showcaseId}`}>
        <select name="status" aria-label="Status" data-autosubmit>
          {ITEM_FILTERS.map(([id, label]) => (
            <option value={id} selected={id === status}>
              {label}
            </option>
          ))}
        </select>
        <span class="spacer"></span>
        {failed > 0 ? (
          <button
            type="button"
            class="icon-btn accent"
            data-tip={`Retry ${failed} failed`}
            aria-label="Retry failed"
            hx-post={`/showcases/${showcaseId}/retry-failed`}
            hx-target="#showcase-tab"
            hx-swap="outerHTML"
          >
            <Icon name="refresh" />
          </button>
        ) : null}
      </form>
      <section class="card">
        <div class="rows" id="showcase-items">
          {items.length === 0 ? <p class="empty">No entries</p> : <ItemRows {...props} />}
        </div>
      </section>
    </div>
  );
}

const json = (value: unknown) => JSON.stringify(value, null, 2);

/**
 * The overrides editor of one entry: what is set by hand replaces what the post was derived to,
 * at every publication; an empty field follows the post. Fetched on demand (`data-modal`).
 */
export function ItemDialog({ detail, tracks }: { detail: ItemDetail; tracks: Track[] }) {
  const { item, derived, published, extraction } = detail;
  const { overrides } = item;
  const base = derived ?? published;
  const url = `/showcases/${item.showcaseId}/items/${item.itemKey}`;
  const verdict = extraction && 'fit' in extraction ? extraction : null;
  return (
    <dialog id="item-dialog" class="dialog wide" data-modal>
      <form
        hx-post={`${url}/overrides`}
        hx-encoding="multipart/form-data"
        hx-target={`#item-${item.itemKey}`}
        hx-swap="outerHTML"
        hx-disabled-elt="find button[type=submit]"
        hx-disinherit="hx-disabled-elt"
        hx-on--after-request="if (event.detail.successful) this.closest('dialog').close()"
      >
        <header>
          <h2 data-tip="What you set here survives every new analysis; empty fields follow the post">
            {item.title}
          </h2>
          <button type="button" class="icon-btn" data-close aria-label="Close">
            <Icon name="x" />
          </button>
        </header>
        <div class="stack">
          {extraction && 'error' in extraction ? (
            <p class="post-error">{extraction.error}</p>
          ) : null}
          {verdict ? (
            <p class="muted fit" data-tip={verdict.warnings.join('\n') || undefined}>
              <span class={`badge${verdict.fit.match === false ? ' danger' : ''}`}>
                {verdict.fit.match === null ? 'Fit unknown' : verdict.fit.match ? 'Fits' : 'No fit'}
              </span>
              {verdict.fit.reason}
            </p>
          ) : null}
          <div class="field">
            <label class="setting-label" for="item-title">
              Title
            </label>
            <input
              id="item-title"
              name="title"
              maxlength={300}
              value={overrides.title ?? ''}
              placeholder={base?.title ?? ''}
            />
          </div>
          <div class="field top">
            <label class="setting-label" for="item-dek" data-tip="The summary under the title">
              Dek
            </label>
            <textarea
              id="item-dek"
              name="dek"
              rows={3}
              maxlength={4000}
              placeholder={base?.dek ?? ''}
            >
              {overrides.dek ?? ''}
            </textarea>
          </div>
          <div class="field">
            <label
              class="setting-label"
              for="item-slug"
              data-tip="The readable part of its address"
            >
              Slug
            </label>
            <input
              id="item-slug"
              name="slug"
              maxlength={80}
              spellcheck={false}
              value={overrides.slug ?? ''}
              placeholder={base?.slug ?? ''}
            />
          </div>
          <div class="field">
            <label class="setting-label" for="item-track">
              Track
            </label>
            <select id="item-track" name="trackId">
              <option value="">
                {`By the mapping${base ? ` (${tracks.find((track) => track.id === base.trackId)?.title ?? base.trackId})` : ''}`}
              </option>
              {tracks.map((track) => (
                <option value={track.id} selected={track.id === overrides.trackId}>
                  {track.title}
                </option>
              ))}
            </select>
            <select name="featured" aria-label="Featured">
              <option value="">{`Featured: ${base?.featured ? 'yes' : 'no'}`}</option>
              <option value="yes" selected={overrides.featured === true}>
                Featured
              </option>
              <option value="no" selected={overrides.featured === false}>
                Not featured
              </option>
            </select>
          </div>
          <div class="field">
            <label class="setting-label" for="item-tags" data-tip="Separated by commas">
              Tags
            </label>
            <input
              id="item-tags"
              name="tags"
              value={overrides.tags?.join(', ') ?? ''}
              placeholder={base?.tags.join(', ') ?? ''}
            />
          </div>
          <div class="field">
            <label
              class="setting-label"
              for="item-cover"
              data-tip="An image file; SVG is not accepted"
            >
              Cover
            </label>
            <select name="cover" aria-label="Cover">
              <option value="">From the post</option>
              {overrides.cover ? (
                <option value="keep" selected>
                  {`Uploaded (${overrides.cover.width}×${overrides.cover.height})`}
                </option>
              ) : null}
              <option value="none" selected={overrides.cover === null}>
                No cover
              </option>
            </select>
            <input id="item-cover" type="file" name="coverFile" accept="image/*" />
          </div>
          <details class="prompt-row">
            <summary>
              <span class="prompt-type wide">Archetype fields</span>
              <span class="prompt-state muted">
                {overrides.extraction ? 'Set by hand' : 'JSON, merged field by field'}
              </span>
            </summary>
            <div class="prompt-body">
              <textarea
                name="extraction"
                rows={8}
                class="code"
                spellcheck={false}
                aria-label="Archetype fields"
                placeholder={base?.extraction ? json(base.extraction) : '{}'}
              >
                {overrides.extraction ? json(overrides.extraction) : ''}
              </textarea>
            </div>
          </details>
          <div class="actions">
            {Object.keys(overrides).length > 0 ? (
              <button
                type="button"
                class="btn ghost"
                data-tip="Follow the post in everything again"
                hx-post={`${url}/overrides`}
                hx-vals='{"clear":"1"}'
                hx-target={`#item-${item.itemKey}`}
                hx-swap="outerHTML"
              >
                Clear
              </button>
            ) : null}
            <button type="submit" class="btn primary">
              <Icon name="check" />
              Save
            </button>
          </div>
        </div>
      </form>
    </dialog>
  );
}
