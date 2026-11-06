import type { Section } from '../domain/models.js';
import type { Sql } from './client.js';

/** User-defined groups of channels; deleting one leaves its channels unsectioned. */
export class SectionsRepo {
  constructor(private readonly sql: Sql) {}

  list(): Promise<Section[]> {
    return this.sql<Section[]>`select id, name from sections order by position, id`;
  }

  async get(id: number): Promise<Section | null> {
    const [row] = await this.sql<Section[]>`select id, name from sections where id = ${id}`;
    return row ?? null;
  }

  async create(name: string): Promise<void> {
    await this.sql`
      insert into sections (name, position)
      values (${name}, (select coalesce(max(position), 0) + 1 from sections))`;
  }

  async rename(id: number, name: string): Promise<void> {
    await this.sql`update sections set name = ${name} where id = ${id}`;
  }

  /** Moves a section before another one, or to the end when `beforeId` is null. */
  async move(id: number, beforeId: number | null): Promise<void> {
    const ids = (await this.list()).map((section) => section.id).filter((other) => other !== id);
    const index = beforeId === null ? -1 : ids.indexOf(beforeId);
    ids.splice(index === -1 ? ids.length : index, 0, id);
    await this.sql`
      update sections set position = ordered.position
      from unnest(${this.sql.array(ids)}::int[]) with ordinality as ordered(id, position)
      where sections.id = ordered.id`;
  }

  async delete(id: number): Promise<void> {
    await this.sql`delete from sections where id = ${id}`;
  }
}
