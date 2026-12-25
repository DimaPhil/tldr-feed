import { sql } from 'kysely';
import type { Category } from '../domain/models.js';
import { UserError } from '../lib/errors.js';
import { database, type Sql } from './client.js';
import { markCategory } from './showcase-hooks.js';

/**
 * Categories; posts store category names, so renames and deletes are applied to them too. Names
 * are unique ignoring case, as analysis matches them (`categories_name_lower_key`).
 */
export class CategoriesRepo {
  private readonly db;

  /** `onShowcaseWork`: called after a change that gave the showcase publisher work. */
  constructor(
    client: Sql,
    private readonly onShowcaseWork: () => void = () => {},
  ) {
    this.db = database(client);
  }

  list(): Promise<Category[]> {
    return this.db
      .selectFrom('categories')
      .select(['id', 'name', 'description'])
      .orderBy('name')
      .execute();
  }

  async create(name: string, description: string): Promise<void> {
    await unique(this.db.insertInto('categories').values({ name, description }).execute());
  }

  async update(id: number, name: string, description: string): Promise<void> {
    const marked = await this.db.transaction().execute(async (tx) => {
      const old = await tx
        .selectFrom('categories')
        .select('name')
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst();
      if (!old) return 0;
      await unique(
        tx.updateTable('categories').set({ name, description }).where('id', '=', id).execute(),
      );
      if (old.name === name) return 0;
      // Showcase entries of these posts name the category: they are derived again.
      const entries = await markCategory(tx, old.name);
      await tx
        .updateTable('posts')
        .set(({ fn, val }) => ({
          categories: fn<string[]>('array_replace', ['categories', val(old.name), val(name)]),
        }))
        .where('categories', '@>', sql<string[]>`array[${old.name}]::text[]`)
        .execute();
      return entries;
    });
    if (marked > 0) this.onShowcaseWork();
  }

  async delete(id: number): Promise<void> {
    const marked = await this.db.transaction().execute(async (tx) => {
      const old = await tx
        .deleteFrom('categories')
        .where('id', '=', id)
        .returning('name')
        .executeTakeFirst();
      if (!old) return 0;
      const entries = await markCategory(tx, old.name);
      await tx
        .updateTable('posts')
        .set(({ fn, val }) => ({
          categories: fn<string[]>('array_remove', ['categories', val(old.name)]),
        }))
        .where('categories', '@>', sql<string[]>`array[${old.name}]::text[]`)
        .execute();
      return entries;
    });
    if (marked > 0) this.onShowcaseWork();
  }
}

async function unique<T>(write: Promise<T>): Promise<T> {
  try {
    return await write;
  } catch (error) {
    if ((error as { code?: string }).code === '23505')
      throw new UserError('A category with this name exists');
    throw error;
  }
}
