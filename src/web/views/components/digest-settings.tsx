import { defaultDigestPrompt } from '../../../digest/digest-prompt.js';
import type { DigestSettings } from '../../../domain/digest.js';
import type { Section } from '../../../domain/models.js';
import { Icon } from './icon.js';
import { AgentFields, type ProviderOption } from './prompt-row.js';

export interface DigestSettingsView {
  section: Section;
  /** Null while the section has no digest. */
  settings: DigestSettings | null;
  /** What a first setup starts with: another digest's choices, else the text prompt's agent. */
  suggested: { provider: string; model: string | null; timeZone?: string } | null;
}

export function DigestSettingsCard(props: {
  rows: DigestSettingsView[];
  llmProviders: ProviderOption[];
}) {
  const { rows, llmProviders } = props;
  return (
    <section class="card" id="digests">
      <h2 data-tip="One text over a section's analyzed posts of the last 24 hours">Digests</h2>
      {rows.length === 0 ? (
        <p class="muted">
          Digests are written per section: <a href="/channels">create one</a> first
        </p>
      ) : null}
      {rows.map((row) => (
        <DigestSettingsRow {...row} llmProviders={llmProviders} />
      ))}
      {/* Filled in by the browser. */}
      <datalist id="time-zones"></datalist>
    </section>
  );
}

export function DigestSettingsRow(
  props: DigestSettingsView & { llmProviders: ProviderOption[]; open?: boolean },
) {
  const { section, settings, suggested, llmProviders, open } = props;
  const url = `/admin/digests/${section.id}`;
  const times = settings?.times ?? [];
  const agent = llmProviders.find((provider) => provider.id === settings?.provider)?.label;
  const zoneId = `digest-zone-${section.id}`;
  return (
    <details class="prompt-row digest-row" id={`digest-${section.id}`} open={open}>
      <summary>
        <span class="prompt-type">{section.name}</span>
        {settings ? (
          <span class="prompt-state">
            {[times.join(', ') || 'By hand only', agent ?? settings.provider, settings.model].join(
              ' · ',
            )}
          </span>
        ) : (
          <span class="prompt-state muted">Off</span>
        )}
      </summary>
      <form hx-post={url} hx-target="closest details" hx-swap="outerHTML">
        <div class="field">
          <span class="setting-label" data-tip="No times: digests are only written by hand">
            Every day at
          </span>
          <div class="times">
            {(times.length ? times : ['']).map((time) => (
              <TimeField value={time} />
            ))}
            <template data-time>
              <TimeField value="" />
            </template>
            <button
              type="button"
              class="icon-btn"
              data-add-time
              data-tip="Add a time"
              aria-label="Add a time"
            >
              <Icon name="plus" />
            </button>
          </div>
        </div>
        <div class="field">
          <label class="setting-label" for={zoneId}>
            Time zone
          </label>
          {/* Empty: the browser fills in its own zone. */}
          <input
            id={zoneId}
            name="timeZone"
            list="time-zones"
            required
            placeholder="Europe/Berlin"
            autocomplete="off"
            value={settings?.timeZone ?? suggested?.timeZone ?? ''}
          />
        </div>
        <AgentFields
          listId={`models-digest-${section.id}`}
          providers={llmProviders}
          chosen={settings ?? suggested}
        />
        <textarea name="prompt" rows={18} aria-label="Prompt">
          {settings?.prompt ?? defaultDigestPrompt(section.name)}
        </textarea>
        <div class="actions">
          {settings ? (
            <button
              type="button"
              class="btn ghost"
              hx-delete={url}
              hx-target="closest details"
              hx-swap="outerHTML"
              hx-confirm={`Turn off the digest of “${section.name}”? Written digests stay.`}
              data-tip="Written digests stay"
            >
              Turn off
            </button>
          ) : null}
          {settings?.prompt ? (
            <button
              type="button"
              class="btn ghost"
              hx-post={url}
              hx-target="closest details"
              hx-swap="outerHTML"
              hx-vals='{"prompt":""}'
              hx-confirm="Replace your prompt with the default one?"
              data-tip="Use the default prompt again"
            >
              Reset prompt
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

function TimeField({ value }: { value: string }) {
  return (
    <span class="time">
      <input type="time" name="time" value={value} aria-label="Time" />
      <button
        type="button"
        class="icon-btn"
        data-remove-time
        data-tip="Remove"
        aria-label="Remove this time"
      >
        <Icon name="x" size={14} />
      </button>
    </span>
  );
}
