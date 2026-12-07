import type { SettingDefinition } from '../../../settings/definitions.js';
import { Icon } from './icon.js';

export interface SettingView {
  definition: SettingDefinition;
  stored: boolean;
  /** Current value for non-secret settings (stored or default). */
  value: string | null;
  defaultValue: string | null;
}

export function SettingRow({ setting }: { setting: SettingView }) {
  const { definition, stored, value, defaultValue } = setting;
  const url = `/admin/settings/${definition.key}`;
  const state = stored ? 'Saved' : defaultValue ? 'Using default' : 'Not set';
  return (
    <form class="row setting" hx-post={url} hx-target="this" hx-swap="outerHTML">
      <label class="setting-label" for={definition.key} data-tip={definition.hint}>
        <span class={`dot${stored || defaultValue ? ' on' : ''}`} data-tip={state}></span>
        {definition.label}
      </label>
      {definition.options ? (
        <select id={definition.key} name="value" required>
          {definition.options.map((option) => (
            <option value={option.id} selected={option.id === value}>
              {option.label}
            </option>
          ))}
        </select>
      ) : (
        <input
          id={definition.key}
          name="value"
          type={definition.secret ? 'password' : 'url'}
          autocomplete="off"
          required
          placeholder={definition.secret ? (stored ? '••••••••' : 'Not set') : (defaultValue ?? '')}
          value={definition.secret ? '' : stored ? (value ?? '') : ''}
        />
      )}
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
