import type { ContentType } from '../../../domain/content-type.js';
import type { CustomPrompts, PostPreview, Prompt } from '../../../domain/models.js';
import { Icon } from './icon.js';
import { CONTENT_LABELS } from './prompt-row.js';

export interface PromptFieldsProps {
  types: readonly ContentType[];
  /** The configured prompts. */
  prompts: ReadonlyMap<ContentType, Prompt>;
  /** Texts typed already, kept over the configured ones. */
  custom?: CustomPrompts | null;
  rows?: number;
}

/**
 * The prompts of one analysis, prefilled with the configured ones. `shown.<type>` sends back what
 * was prefilled, so an unedited prompt stays the configured one (see `customPrompts`).
 */
export function PromptFields({ types, prompts, custom, rows = 8 }: PromptFieldsProps) {
  return (
    <>
      {types.map((type) => {
        const configured = prompts.get(type)?.prompt;
        return (
          <div class="prompt-field">
            <span class="prompt-type">
              <Icon name={type} />
              {CONTENT_LABELS[type]}
            </span>
            <input type="hidden" name={`shown.${type}`} value={configured ?? ''} />
            <textarea
              name={`prompt.${type}`}
              rows={rows}
              aria-label={`${CONTENT_LABELS[type]} prompt`}
              placeholder={configured ? 'Empty: the configured prompt' : 'No prompt configured'}
            >
              {custom?.[type] ?? configured ?? ''}
            </textarea>
          </div>
        );
      })}
    </>
  );
}

/** Asks for the prompts of a manual analysis, then starts it; opened from a card or post page. */
export function AnalyzeDialog(props: {
  post: Pick<PostPreview, 'id' | 'status'>;
  types: readonly ContentType[];
  prompts: ReadonlyMap<ContentType, Prompt>;
  /** Opened on the post's own page, whose view the answer replaces; else its card. */
  page: boolean;
  /** Query string of the request, such as `?channel=1`. */
  query: string;
}) {
  const { post, types, prompts, page, query } = props;
  const title = post.status === 'new' ? 'Analyze' : 'Re-analyze';
  return (
    <dialog class="dialog wide" data-modal aria-label={title}>
      <form
        hx-post={`/posts/${post.id}/analyze${query}`}
        hx-target={page ? '#post-view' : `#post-${post.id}`}
        hx-swap="outerHTML"
        hx-disabled-elt="find button[type=submit]"
        hx-on--after-request="if (event.detail.successful) this.closest('dialog').close()"
      >
        <header>
          <h2 data-tip="Changes apply to this analysis only">{title}</h2>
          <button type="button" class="icon-btn" data-close aria-label="Close">
            <Icon name="x" />
          </button>
        </header>
        <div class="stack">
          {types.length > 0 ? (
            <PromptFields types={types} prompts={prompts} rows={types.length > 1 ? 7 : 14} />
          ) : (
            <p class="muted">No prompt is configured for this post’s content.</p>
          )}
          <div class="actions">
            <button type="submit" class="btn primary" autofocus>
              <Icon name="sparkles" />
              Analyze
            </button>
          </div>
        </div>
      </form>
    </dialog>
  );
}

/**
 * The prompt a link about to be saved is analyzed with. It follows the form's link and collection
 * (`trigger`), keeping a text already edited; htmx sends the whole form with a POST.
 */
export function LinkPrompts({ trigger, fields }: { trigger: string; fields?: PromptFieldsProps }) {
  return (
    <div
      class="link-prompts"
      hx-post="/links/prompts"
      hx-trigger={trigger}
      hx-target="this"
      hx-swap="innerHTML"
      hx-sync="this:replace"
    >
      {fields ? <PromptFields {...fields} /> : null}
    </div>
  );
}
