import type { Category } from '../../../domain/models.js';
import { Icon } from './icon.js';

export function CategoriesSection({ categories }: { categories: Category[] }) {
  return (
    <section class="card" id="categories">
      <h2 data-tip="Every analysis assigns posts to these categories">Categories</h2>
      <div class="rows">
        {categories.map((category) => (
          <CategoryRow category={category} />
        ))}
        <form class="row" hx-post="/admin/categories" hx-target="#categories" hx-swap="outerHTML">
          <input name="name" required placeholder="New category" aria-label="Name" class="name" />
          <input name="description" placeholder="Description" aria-label="Description" />
          <button type="submit" class="icon-btn accent" data-tip="Add" aria-label="Add category">
            <Icon name="plus" />
          </button>
        </form>
      </div>
    </section>
  );
}

/** Saves itself on change and swaps only this row, leaving other inputs untouched. */
export function CategoryRow({ category }: { category: Category }) {
  return (
    <form
      class="row"
      hx-post={`/admin/categories/${category.id}`}
      hx-trigger="change"
      hx-target="this"
      hx-swap="outerHTML"
    >
      <input name="name" value={category.name} required aria-label="Name" class="name" />
      <input
        name="description"
        value={category.description}
        placeholder="Description"
        aria-label="Description"
      />
      <button
        type="button"
        class="icon-btn"
        data-tip="Delete"
        aria-label="Delete category"
        hx-delete={`/admin/categories/${category.id}`}
        hx-target="#categories"
        hx-swap="outerHTML"
        hx-confirm={`Delete “${category.name}”?`}
      >
        <Icon name="trash" />
      </button>
    </form>
  );
}
