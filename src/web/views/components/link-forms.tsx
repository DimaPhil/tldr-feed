import type { Channel, Post, Section } from '../../../domain/models.js';
import { Icon } from './icon.js';
import { linkLabel } from './post-card.js';

const MAX_LINK_TITLE = 200;

/** The optional name of a saved link; its link stands in until it has one. */
export function LinkTitleInput({ value, url }: { value?: string | null; url?: string }) {
  return (
    <input
      class="link-title"
      name="title"
      autocomplete="off"
      maxlength={MAX_LINK_TITLE}
      value={value ?? undefined}
      placeholder={url ? linkLabel(url) : 'Name (optional)'}
      aria-label="Name"
    />
  );
}

/**
 * Where a link goes: Unsorted (empty value), a collection, or a new one named in the field that
 * "New collection…" reveals. With `sections`, a new collection also picks its section.
 */
export function CollectionPicker(props: {
  collections: Channel[];
  current?: number;
  sections?: Section[];
}) {
  const { collections, current, sections = [] } = props;
  return (
    <div class="row save-to">
      <select
        name="collection"
        aria-label="Collection"
        data-tip="Unsorted holds links saved outside a collection"
      >
        <option value="">Unsorted</option>
        {collections.map((collection) => (
          <option value={String(collection.id)} selected={collection.id === current}>
            {collection.title}
          </option>
        ))}
        <option value="new">New collection…</option>
      </select>
      <input
        class="new-collection"
        name="name"
        autocomplete="off"
        maxlength={100}
        placeholder="Collection name"
        aria-label="Collection name"
      />
      {sections.length > 0 ? (
        <select class="new-collection" name="sectionId" aria-label="Section">
          <option value="">No section</option>
          {sections.map((section) => (
            <option value={String(section.id)}>{section.name}</option>
          ))}
        </select>
      ) : null}
    </div>
  );
}

/** Names a saved link and moves it between collections; opened from its card. */
export function EditLinkDialog(props: {
  post: Pick<Post, 'id' | 'title' | 'url' | 'channelId'>;
  collections: Channel[];
  sections: Section[];
}) {
  const { post, collections, sections } = props;
  return (
    <dialog class="dialog small" data-modal>
      <form
        hx-post={`/posts/${post.id}/link`}
        hx-disabled-elt="find button[type=submit]"
        hx-on--after-request="if (event.detail.successful) this.closest('dialog').close()"
      >
        <header>
          <h2>Edit link</h2>
          <button type="button" class="icon-btn" data-close aria-label="Close">
            <Icon name="x" />
          </button>
        </header>
        <div class="stack">
          <LinkTitleInput value={post.title} url={post.url} />
          <CollectionPicker
            collections={collections}
            current={post.channelId}
            sections={sections}
          />
          <button type="submit" class="btn primary">
            Save
          </button>
        </div>
      </form>
    </dialog>
  );
}
