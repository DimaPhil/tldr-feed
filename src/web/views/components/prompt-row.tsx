import type { ContentType } from '../../../domain/content-type.js';
import type { Prompt } from '../../../domain/models.js';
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
  topic?: boolean;
  /** Prompt this row falls back to. `undefined` for the global scope itself. */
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
  image: 'Sent to Media Ingest, to the media provider',
  video: 'Sent to Media Ingest, to the media provider',
  audio: 'Sent to Media Ingest, to the media provider',
};

export function PromptRow(props: PromptRowProps) {
  const { baseUrl, contentType, prompt, inherited, open } = props;
  const url = `${baseUrl}/${contentType}`;
  const shown = prompt ?? inherited ?? null;
  const isText = contentType === 'text';
  const providers = props.llmProviders;
  const listId = `models-${baseUrl.replace(/\W+/g, '-')}-${contentType}`;
  return (
    <details class="prompt-row" open={open}>
      <summary>
        <span class="prompt-type" data-tip={TYPE_TIPS[contentType]}>
          <Icon name={contentType} />
          {CONTENT_LABELS[contentType]}
        </span>
        <PromptState prompt={prompt} inherited={inherited} providers={isText ? providers : null} />
      </summary>
      <form hx-post={url} hx-target="closest details" hx-swap="outerHTML">
        {isText ? <AgentFields listId={listId} providers={providers} chosen={shown} /> : null}
        <textarea
          name="prompt"
          rows={4}
          required={!props.topic}
          placeholder="Instructions…"
          aria-label="Prompt"
        >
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
              data-tip={
                inherited === undefined
                  ? 'Remove prompt'
                  : props.topic
                    ? 'Inherit from the channel again'
                    : 'Use the global prompt again'
              }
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

/**
 * The agent that answers a prompt and its model. Inside a `<details>` the models are asked for
 * only when it is (or gets) opened, not for every collapsed row on the page; `eager` asks at once,
 * for a form that is not folded away.
 */
export function AgentFields({
  listId,
  providers,
  chosen,
  required = true,
  eager = false,
}: {
  /** Id for the model list, unique on the page. */
  listId: string;
  providers: ProviderOption[];
  chosen: { provider: string; model: string | null } | null;
  /** False where the agent is optional (a showcase that asks no model). */
  required?: boolean;
  eager?: boolean;
}) {
  return (
    <div class="prompt-fields">
      <select
        name="provider"
        required={required}
        aria-label="Provider"
        hx-get="/llm/models"
        hx-sync="this:replace"
        hx-trigger={
          eager
            ? 'load, change'
            : "load[this.closest('details').open], toggle[this.closest('details').open] from:closest details, change"
        }
        hx-target={`#${listId}`}
        hx-swap="innerHTML"
      >
        {providers.map((provider) => (
          <option value={provider.id} selected={provider.id === chosen?.provider}>
            {provider.label}
          </option>
        ))}
      </select>
      <input
        name="model"
        list={listId}
        required={required}
        placeholder="Model"
        aria-label="Model"
        value={chosen?.model ?? ''}
        autocomplete="off"
      />
      <datalist id={listId}></datalist>
    </div>
  );
}

function PromptState({
  prompt,
  inherited,
  providers,
}: {
  prompt: Prompt | null;
  inherited: Prompt | null | undefined;
  /** Null for media prompts, which do not choose a provider. */
  providers: readonly ProviderOption[] | null;
}) {
  const describe = (p: Prompt) =>
    providers
      ? [providers.find((provider) => provider.id === p.provider)?.label ?? p.provider, p.model]
          .filter(Boolean)
          .join(' · ')
      : inherited === undefined
        ? 'Set'
        : '';
  if (prompt)
    return (
      <span class="prompt-state">
        {inherited !== undefined ? <span class="badge accent">Override</span> : null}
        {describe(prompt)}
      </span>
    );
  if (inherited)
    return (
      <span
        class="prompt-state muted"
        data-tip={
          inherited.channelId === null
            ? 'Inherited from the global prompt'
            : 'Inherited from the channel prompt'
        }
      >
        <span class="badge">{inherited.channelId === null ? 'Global' : 'Channel'}</span>
        {describe(inherited)}
      </span>
    );
  return <span class="prompt-state muted">Not set</span>;
}
