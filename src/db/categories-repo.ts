import type { Category } from '../domain/models.js';
import type { Sql } from './client.js';

/** Categories; posts store category names, so renames and deletes are applied to them too. */
export class CategoriesRepo {
  constructor(private readonly sql: Sql) {}

  list(): Promise<Category[]> {
    return this.sql<Category[]>`select id, name, description from categories order by name`;
  }

  async create(name: string, description: string): Promise<void> {
    await this.sql`insert into categories (name, description) values (${name}, ${description})`;
  }

  async update(id: number, name: string, description: string): Promise<void> {
    await this.sql.begin(async (tx) => {
      const [old] = await tx<{ name: string }[]>`
        select name from categories where id = ${id} for update`;
      await tx`update categories set name = ${name}, description = ${description} where id = ${id}`;
      if (old && old.name !== name) {
        await tx`
          update posts set categories = array_replace(categories, ${old.name}, ${name})
          where categories @> array[${old.name}]::text[]`;
      }
    });
  }

  async delete(id: number): Promise<void> {
    await this.sql.begin(async (tx) => {
      const [old] = await tx<{ name: string }[]>`
        delete from categories where id = ${id} returning name`;
      if (old) {
        await tx`
          update posts set categories = array_remove(categories, ${old.name})
          where categories @> array[${old.name}]::text[]`;
      }
    });
  }
}
