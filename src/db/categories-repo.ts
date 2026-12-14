import { sql } from 'kysely';
import type { Category } from '../domain/models.js';
import { database, type Sql } from './client.js';

/** Categories; posts store category names, so renames and deletes are applied to them too. */
export class CategoriesRepo {
  private readonly db;

  constructor(client: Sql) {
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
    await this.db.insertInto('categories').values({ name, description }).execute();
  }

  async update(id: number, name: string, description: string): Promise<void> {
    await this.db.transaction().execute(async (tx) => {
      const old = await tx
        .selectFrom('categories')
        .select('name')
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst();
      if (!old) return;
      await tx.updateTable('categories').set({ name, description }).where('id', '=', id).execute();
      if (old.name !== name) {
        await tx
          .updateTable('posts')
          .set(({ fn, val }) => ({
            categories: fn<string[]>('array_replace', ['categories', val(old.name), val(name)]),
          }))
          .where('categories', '@>', sql<string[]>`array[${old.name}]::text[]`)
          .execute();
      }
    });
  }

  async delete(id: number): Promise<void> {
    await this.db.transaction().execute(async (tx) => {
      const old = await tx
        .deleteFrom('categories')
        .where('id', '=', id)
        .returning('name')
        .executeTakeFirst();
      if (old) {
        await tx
          .updateTable('posts')
          .set(({ fn, val }) => ({
            categories: fn<string[]>('array_remove', ['categories', val(old.name)]),
          }))
          .where('categories', '@>', sql<string[]>`array[${old.name}]::text[]`)
          .execute();
      }
    });
  }
}
