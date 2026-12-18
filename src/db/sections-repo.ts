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

  /** Appends a section; positions are assigned one writer at a time (see `move`). */
  /** Adds a section at the end; returns its id. */
  async create(name: string): Promise<number> {
    return this.db.transaction().execute(async (tx) => {
      await sql`lock table sections in share row exclusive mode`.execute(tx);
      const position = tx
        .selectFrom('sections')
        .select(({ fn }) => sql<number>`coalesce(${fn.max('position')}, 0) + 1`.as('nextPosition'));
      const row = await tx
        .insertInto('sections')
        .values({ name, position })
        .returning('id')
        .executeTakeFirstOrThrow();
      return row.id;
    });
  }

  async rename(id: number, name: string): Promise<void> {
    await this.db.updateTable('sections').set({ name }).where('id', '=', id).execute();
  }

  /**
   * Moves a section before another one, or to the end when `beforeId` is null or unknown, and
   * numbers all sections 1…n. The table lock makes concurrent moves and creates take turns, so
   * none works from an order another one has changed meanwhile.
   */
  async move(id: number, beforeId: number | null): Promise<void> {
    if (id === beforeId) return;
    await this.db.transaction().execute(async (tx) => {
      await sql`lock table sections in share row exclusive mode`.execute(tx);
      const current = await tx
        .selectFrom('sections')
        .select('id')
        .orderBy('position')
        .orderBy('id')
        .execute();
      if (!current.some((section) => section.id === id)) return;
      const ids = current.map((section) => section.id).filter((other) => other !== id);
      const index = beforeId === null ? -1 : ids.indexOf(beforeId);
      ids.splice(index === -1 ? ids.length : index, 0, id);
      const ordered = sql<{
        id: number;
        position: number;
      }>`unnest(${ids}::int[]) with ordinality`.as<'ordered'>(sql`ordered(id, position)`);
      await tx
        .updateTable('sections')
        .from(ordered)
        .set((expr) => ({ position: expr.ref('ordered.position') }))
        .whereRef('sections.id', '=', 'ordered.id')
        .execute();
    });
  }

  async delete(id: number): Promise<void> {
    await this.db.deleteFrom('sections').where('id', '=', id).execute();
  }
}
