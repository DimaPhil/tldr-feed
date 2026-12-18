import type { Channel, Section } from '../../../domain/models.js';
import { Icon } from './icon.js';

/** Section menu on the channel page; the touch-friendly alternative to dragging. */
export function SectionPicker({ channel, sections }: { channel: Channel; sections: Section[] }) {
  const current = sections.find((section) => section.id === channel.sectionId);
  const options = [{ id: null, name: 'No section' }, ...sections];
  return (
    <details class="menu" id="section-picker">
      <summary class="menu-button" data-tip="Section" aria-label="Section">
        <Icon name="folder" size={14} />
        <span>{current?.name ?? 'No section'}</span>
        <Icon name="chevron" size={12} />
      </summary>
      <div class="menu-panel" role="menu">
        {options.map((option) => {
          const selected = option.id === (current?.id ?? null);
          return (
            <button
              type="button"
              role="menuitemradio"
              aria-checked={selected ? 'true' : 'false'}
              hx-post={`/channels/${channel.id}/section`}
              hx-vals={JSON.stringify({ sectionId: option.id ?? '' })}
              hx-target="#section-picker"
              hx-swap="outerHTML"
            >
              <span>{option.name}</span>
              {selected ? <Icon name="check" size={14} /> : null}
            </button>
          );
        })}
        <form
          class="menu-new"
          hx-post={`/channels/${channel.id}/section`}
          hx-target="#section-picker"
          hx-swap="outerHTML"
        >
          <input
            name="newSection"
            required
            autocomplete="off"
            placeholder="New section"
            aria-label="New section name"
          />
          <button
            type="submit"
            class="icon-btn"
            data-tip="Create and move here"
            aria-label="Create section"
          >
            <Icon name="plus" size={14} />
          </button>
        </form>
      </div>
    </details>
  );
}
