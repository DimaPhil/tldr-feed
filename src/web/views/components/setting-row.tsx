import { assertNever } from '../../../lib/invariant.js';
import type { SettingDefinition } from '../../../settings/definitions.js';
import { Icon } from './icon.js';

export interface SettingView {
  definition: SettingDefinition;
  stored: boolean;
  /** Current value for non-secret settings (stored or default). */
  value: string | null;
  defaultValue: string | null;
}

function SettingControl({ setting }: { setting: SettingView }) {
  const { definition, stored, value, defaultValue } = setting;
  switch (definition.kind) {
    case 'select':
      return (
        <select id={definition.key} name="value" required>
          {definition.options.map((option) => (
            <option value={option.id} selected={option.id === value}>
              {option.label}
            </option>
          ))}
        </select>
      );
    case 'secret':
      return (
        <input
          id={definition.key}
          name="value"
          type="password"
          autocomplete="off"
          required
          placeholder={stored ? '••••••••' : 'Not set'}
          value=""
        />
      );
    case 'url':
      return (
        <input
          id={definition.key}
          name="value"
          type="url"
          autocomplete="off"
          required
          placeholder={defaultValue ?? ''}
          value={stored ? (value ?? '') : ''}
        />
      );
    default:
      return assertNever(definition);
  }
}

/** One setting with its Save and Clear; `oob` replaces the row already on the page, by its id. */
export function SettingRow({ setting, oob = false }: { setting: SettingView; oob?: boolean }) {
  const { definition, stored, defaultValue } = setting;
  const url = `/admin/settings/${definition.key}`;
  const state = stored ? 'Saved' : defaultValue ? 'Using default' : 'Not set';
  return (
    <form
      id={`setting-${definition.key}`}
      class="row setting"
      hx-post={url}
      hx-target="this"
      hx-swap="outerHTML"
      {...(oob ? { 'hx-swap-oob': 'outerHTML' } : {})}
    >
      <label class="setting-label" for={definition.key} data-tip={definition.hint}>
        <span class={`dot${stored || defaultValue ? ' on' : ''}`} data-tip={state}></span>
        {definition.label}
      </label>
      <SettingControl setting={setting} />
      <button
        type="submit"
        class="icon-btn accent"
        data-tip="Save"
        aria-label={`Save ${definition.label}`}
      >
        <Icon name="check" />
      </button>
      {stored ? (
        <button
          type="button"
          class="icon-btn"
          data-tip={defaultValue ? 'Revert to default' : 'Clear'}
          aria-label={`Clear ${definition.label}`}
          hx-delete={url}
          hx-target="closest form"
          hx-swap="outerHTML"
        >
          <Icon name="x" />
        </button>
      ) : (
        <span class="icon-btn-placeholder"></span>
      )}
    </form>
  );
}
