import type { ContentType } from '../../../domain/content-type.js';
import type { Prompt } from '../../../domain/models.js';
import { ALL_MEDIA_PROVIDERS, MEDIA_PROVIDERS } from '../../../media-ingest/media-providers.js';
import { Icon } from './icon.js';

export interface ProviderOption {
  id: string;
  label: string;
}

export interface PromptRowProps {
  /** Base URL of the scope, e.g. `/admin/prompts` or `/channels/3/prompts`. */
  baseUrl: string;
  contentType: ContentType;
  prompt: Prompt | null;
  /** Global prompt a channel row falls back to. `undefined` for the global scope itself. */
  inherited?: Prompt | null;
  llmProviders: ProviderOption[];
  open?: boolean;
}

export const CONTENT_LABELS: Record<ContentType, string> = {
  text: 'Text',
  image: 'Image',
  video: 'Video',
  audio: 'Audio',
};

const TYPE_TIPS: Record<ContentType, string> = {
  text: 'Runs here with the selected LLM; receives the post text plus media findings',
  image: 'Sent to Media Ingest',
  video: 'Sent to Media Ingest',
  audio: 'Sent to Media Ingest',
};

export function PromptRow(props: PromptRowProps) {
  const { baseUrl, contentType, prompt, inherited, open } = props;
  const url = `${baseUrl}/${contentType}`;
  const shown = prompt ?? inherited ?? null;
  const isText = contentType === 'text';
  const providers = isText
    ? props.llmProviders
    : [{ id: ALL_MEDIA_PROVIDERS, label: 'All providers' }, ...MEDIA_PROVIDERS];
  const selected = isText ? shown?.provider : (prompt?.provider ?? ALL_MEDIA_PROVIDERS);
  const listId = `models-${baseUrl.replace(/\W+/g, '-')}-${contentType}`;
  return (
    <details class="prompt-row" open={open}>
      <summary>
        <span class="prompt-type" data-tip={TYPE_TIPS[contentType]}>
          <Icon name={contentType} />
          {CONTENT_LABELS[contentType]}
        </span>
        <PromptState prompt={prompt} inherited={inherited} providers={providers} />
      </summary>
      <form hx-post={url} hx-target="closest details" hx-swap="outerHTML">
        <div class="prompt-fields">
          <select
            name="provider"
            required
            aria-label="Provider"
            data-tip={
              isText
                ? undefined
                : 'All providers uses the global provider for this media type, or Codex if none is selected. Runs once.'
            }
            {...(isText
              ? {
                  'hx-get': '/llm/models',
                  // Only when the row is (or gets) opened, not for every collapsed row on the page.
                  'hx-trigger':
                    "load[this.closest('details').open], toggle[this.closest('details').open] from:closest details, change",
                  'hx-target': `#${listId}`,
                  'hx-swap': 'innerHTML',
                }
              : {})}
          >
            {providers.map((provider) => (
              <option value={provider.id} selected={provider.id === selected}>
                {provider.label}
              </option>
            ))}
          </select>
          {isText ? (
            <>
              <input
                name="model"
                list={listId}
                required
                placeholder="Model"
                aria-label="Model"
                value={shown?.model ?? ''}
                autocomplete="off"
              />
              <datalist id={listId}></datalist>
            </>
          ) : null}
        </div>
        <textarea name="prompt" rows={4} required placeholder="Instructions…" aria-label="Prompt">
          {shown?.prompt ?? ''}
        </textarea>
        <div class="actions">
          {prompt ? (
            <button
              type="button"
              class="btn ghost"
              hx-delete={url}
              hx-target="closest details"
              hx-swap="outerHTML"
              data-tip={inherited === undefined ? 'Remove prompt' : 'Use the global prompt again'}
            >
              {inherited === undefined ? 'Remove' : 'Reset'}
            </button>
          ) : null}
          <button type="submit" class="btn primary">
            <Icon name="check" />
            Save
          </button>
        </div>
      </form>
    </details>
  );
}

function PromptState({
  prompt,
  inherited,
  providers,
}: {
  prompt: Prompt | null;
  inherited: Prompt | null | undefined;
  providers: readonly ProviderOption[];
}) {
  const describe = (p: Prompt) =>
    [providers.find((provider) => provider.id === p.provider)?.label ?? p.provider, p.model]
      .filter(Boolean)
      .join(' · ');
  if (prompt)
    return (
      <span class="prompt-state">
        {inherited !== undefined ? <span class="badge accent">Override</span> : null}
        {describe(prompt)}
      </span>
    );
  if (inherited)
    return (
      <span class="prompt-state muted" data-tip="Inherited from the global prompt">
        <span class="badge">Global</span>
        {describe(inherited)}
      </span>
    );
  return <span class="prompt-state muted">Not set</span>;
}
