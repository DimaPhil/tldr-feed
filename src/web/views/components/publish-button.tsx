import type { PublishBadge } from '../../../domain/showcase.js';
import { type PublishState, publishState } from '../../showcase-forms.js';
import { Icon } from './icon.js';

const STATE_LABELS: Record<PublishState, string> = {
  none: 'Not published',
  pending: 'Publishing',
  published: 'Published',
  review: 'Needs review',
  failed: 'Publishing failed',
  withdrawing: 'Withdrawal pending',
};

/** What a click does in each state: publish, or take back what is (being) published. */
const CLICK: Record<PublishState, { action: 'publish' | 'unpublish'; tip: string }> = {
  none: { action: 'publish', tip: 'Publish on' },
  pending: { action: 'unpublish', tip: 'Publishing · click to cancel on' },
  published: { action: 'unpublish', tip: 'Published · click to unpublish from' },
  review: { action: 'publish', tip: 'Needs review · click to publish anyway on' },
  failed: { action: 'publish', tip: 'Publishing failed · click to retry on' },
  withdrawing: { action: 'publish', tip: 'Withdrawal pending · click to publish again on' },
};

/** The state the button itself shows when a post is on several showcases: the one to look at. */
const ORDER: PublishState[] = ['failed', 'review', 'withdrawing', 'pending', 'published', 'none'];

const site = (badge: PublishBadge) =>
  badge.showcaseStatus === 'live' ? badge.slug : `${badge.slug} (${badge.showcaseStatus})`;

function request(badge: PublishBadge, state: PublishState) {
  const { action } = CLICK[state];
  return {
    'hx-post': `/posts/${badge.postId}/showcases/${badge.showcaseId}/${action}`,
    ...(action === 'unpublish' ? { 'hx-vals': JSON.stringify({ key: badge.itemKey }) } : {}),
    'hx-target': `#publish-${badge.postId}`,
    'hx-swap': 'outerHTML',
  };
}

/** Seconds until a button looks again after a click, and the longest it waits between looks. */
const FIRST_LOOK = 4;
const LONGEST_WAIT = 60;

/**
 * A post's Publish control: nothing for a post no showcase takes, one button that publishes or
 * unpublishes for a single showcase, a small menu for several. `settle` (after a click) looks
 * again while something is under way, until nothing is: a few seconds later at first, when the
 * publisher has usually finished, then at twice the last wait (`waited`, in seconds), so a
 * publisher that is paused is not asked every few seconds. A button at rest does not look.
 */
export function PublishButton(props: {
  postId: number;
  badges: PublishBadge[] | undefined;
  settle?: boolean;
  waited?: number;
}) {
  const { postId, badges = [], settle = false, waited = 0 } = props;
  if (badges.length === 0) return null;
  const states = badges.map(publishState);
  const shown = ORDER.find((state) => states.includes(state)) ?? 'none';
  const wait = Math.min(Math.max(Math.round(waited) * 2, FIRST_LOOK), LONGEST_WAIT);
  const again =
    settle && states.some((state) => state === 'pending' || state === 'withdrawing')
      ? {
          'hx-get': `/posts/${postId}/publish?waited=${wait}`,
          'hx-trigger': `load delay:${wait}s`,
          'hx-target': 'this',
          'hx-swap': 'outerHTML',
        }
      : {};
  const [only] = badges;
  if (badges.length === 1 && only)
    return (
      <span class="publish" id={`publish-${postId}`} data-state={shown} {...again}>
        <button
          type="button"
          class="icon-btn"
          data-tip={`${CLICK[shown].tip} ${site(only)}`}
          aria-label={`${STATE_LABELS[shown]}: ${only.slug}`}
          aria-pressed={shown === 'published' ? 'true' : 'false'}
          {...request(only, shown)}
        >
          <Icon name="web" />
        </button>
      </span>
    );
  return (
    <details class="menu publish" id={`publish-${postId}`} data-state={shown} {...again}>
      <summary
        class="icon-btn"
        data-tip={`Showcases · ${STATE_LABELS[shown].toLowerCase()}`}
        aria-label="Publish on a showcase"
      >
        <Icon name="web" />
      </summary>
      <div class="menu-panel" role="menu">
        {badges.map((badge, index) => {
          const state = states[index]!;
          return (
            <button
              type="button"
              role="menuitemcheckbox"
              aria-checked={state === 'published' ? 'true' : 'false'}
              data-state={state}
              title={`${CLICK[state].tip} ${site(badge)}`}
              {...request(badge, state)}
            >
              <span>{site(badge)}</span>
              <span class="publish-state">{STATE_LABELS[state]}</span>
            </button>
          );
        })}
      </div>
    </details>
  );
}
