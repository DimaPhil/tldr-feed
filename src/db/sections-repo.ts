import { sql } from 'kysely';
import type { Section } from '../domain/models.js';
import { database, type Sql } from './client.js';

/** User-defined groups of channels; deleting one leaves its channels unsectioned. */
export class SectionsRepo {
  private readonly db;

  constructor(client: Sql) {
    this.db = database(client);
  }

  list(): Promise<Section[]> {
    return this.db
      .selectFrom('sections')
      .select(['id', 'name'])
      .orderBy('position')
      .orderBy('id')
      .execute();
  }

  async get(id: number): Promise<Section | null> {
    const row = await this.db
      .selectFrom('sections')
      .select(['id', 'name'])
      .where('id', '=', id)
      .executeTakeFirst();
    return row ?? null;
  }

  async create(name: string): Promise<void> {
    const position = this.db
      .selectFrom('sections')
      .select(({ fn }) => sql<number>`coalesce(${fn.max('position')}, 0) + 1`.as('nextPosition'));
    await this.db.insertInto('sections').values({ name, position }).execute();
  }

  async rename(id: number, name: string): Promise<void> {
    await this.db.updateTable('sections').set({ name }).where('id', '=', id).execute();
  }

  /** Moves a section before another one, or to the end when `beforeId` is null. */
  async move(id: number, beforeId: number | null): Promise<void> {
    const ids = (await this.list()).map((section) => section.id).filter((other) => other !== id);
    const index = beforeId === null ? -1 : ids.indexOf(beforeId);
    ids.splice(index === -1 ? ids.length : index, 0, id);
    const ordered = sql<{
      id: number;
      position: number;
    }>`unnest(${ids}::int[]) with ordinality`.as<'ordered'>(sql`ordered(id, position)`);
    await this.db
      .updateTable('sections')
      .from(ordered)
      .set((expr) => ({ position: expr.ref('ordered.position') }))
      .whereRef('sections.id', '=', 'ordered.id')
      .execute();
  }

  async delete(id: number): Promise<void> {
    await this.db.deleteFrom('sections').where('id', '=', id).execute();
  }
}
