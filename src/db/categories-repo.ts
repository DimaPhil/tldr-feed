import { type Kysely, type RawBuilder, sql } from 'kysely';
import type { Category } from '../domain/models.js';
import { UserError } from '../lib/errors.js';
import { database, type Sql } from './client.js';
import type { DB } from './generated.js';
import { rederivePosts } from './showcase-hooks.js';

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
      return recategorize(
        tx,
        old.name,
        sql`array_replace(categories, ${old.name}::text, ${name}::text)`,
      );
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
      return recategorize(tx, old.name, sql`array_remove(categories, ${old.name}::text)`);
    });
    if (marked > 0) this.onShowcaseWork();
  }
}

/**
 * Gives the posts carrying category `name` their new `categories` and derives their showcase
 * entries again, since rules and mappings name categories. One statement that takes its locks in
 * the order every writer keeps, so none of them deadlock: the posts, lowest id first (a channel's
 * deletion locks them alike), and only when all are held their entries (a finished analysis locks
 * its post before its entries). Returns how many entries became work.
 */
async function recategorize(
  tx: Kysely<DB>,
  name: string,
  categories: RawBuilder<unknown>,
): Promise<number> {
  const { rows } = await sql<{ marked: number }>`
    with locked as (
      select id from posts where categories @> array[${name}]::text[] order by id for update),
    updated as (
      update posts set categories = ${categories}
      where id = any(array(select id from locked))
      returning id),
    bumped as (${rederivePosts(sql`array(select id from updated)`)} returning 1)
    select count(*)::int as marked from bumped`.execute(tx);
  return rows[0]?.marked ?? 0;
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
