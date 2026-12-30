import type { Section } from '../../../domain/models.js';
import type { SourceProvider } from '../../../sources/source-provider.js';
import { Icon, sourceIcon } from './icon.js';

export function AddChannelDialog(props: { sources: SourceProvider[]; sections: Section[] }) {
  const { sources, sections } = props;
  return (
    <dialog id="add-channel" class="dialog">
      <form hx-post="/channels" hx-target="#preview" hx-disabled-elt="find button[type=submit]">
        <header>
          <h2>Add</h2>
          <button type="button" class="icon-btn" data-close aria-label="Close">
            <Icon name="x" />
          </button>
        </header>
        <div
          class="add-fields"
          hx-get="/channels/preview"
          hx-trigger="input delay:600ms"
          hx-include="closest form"
          hx-params="provider,input"
          hx-target="#preview"
          hx-sync="this:replace"
          hx-indicator="#preview-loading"
        >
          <div class="segmented" role="radiogroup" aria-label="Source">
            {sources.map((source, index) => (
              <label data-tip={source.label}>
                <input
                  type="radio"
                  name="provider"
                  value={source.id}
                  aria-label={source.label}
                  checked={index === 0}
                  data-hint={source.inputHint}
                />
                <Icon name={sourceIcon(source.id)} />
                <span class="segment-name">{source.label}</span>
              </label>
            ))}
          </div>
          <div class="input-wrap">
            <input
              name="input"
              required
              autocomplete="off"
              placeholder={sources[0]?.inputHint}
              aria-label="Channel"
            />
            <span id="preview-loading" class="spinner htmx-indicator"></span>
          </div>
        </div>
        {/* Outside the preview trigger: choosing a section must not refetch the preview. */}
        <SectionSelect sections={sections} />
        <div id="preview"></div>
      </form>
    </dialog>
  );
}

/**
 * The section to add a channel to; always rendered (hidden without sections) so section
 * changes can replace it out of band.
 */
export function SectionSelect({ sections, oob = false }: { sections: Section[]; oob?: boolean }) {
  return (
    <select
      id="add-section"
      name="sectionId"
      aria-label="Section"
      class="add-section"
      hidden={sections.length === 0}
      {...(oob ? { 'hx-swap-oob': 'outerHTML' } : {})}
    >
      <option value="">No section</option>
      {sections.map((section) => (
        <option value={String(section.id)}>{section.name}</option>
      ))}
    </select>
  );
}
