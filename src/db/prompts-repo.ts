import type { ContentType } from '../domain/content-type.js';
import type { Prompt, PromptInput } from '../domain/models.js';
import { database, type Sql } from './client.js';

export class PromptsRepo {
  private readonly db;

  constructor(client: Sql) {
    this.db = database(client);
  }

  /** Prompts for one scope: a channel id, or `null` for global prompts. */
  list(channelId: number | null): Promise<Prompt[]> {
    return this.db
      .selectFrom('prompts')
      .select(['id', 'channelId', 'contentType', 'prompt', 'provider', 'model'])
      .where('channelId', channelId === null ? 'is' : '=', channelId)
      .execute();
  }

  /** Saves the single prompt of a scope and content type, replacing any previous one. */
  async upsert(input: PromptInput): Promise<void> {
    await this.db
      .insertInto('prompts')
      .values(input)
      .onConflict((conflict) =>
        conflict.columns(['channelId', 'contentType']).doUpdateSet(({ ref, fn }) => ({
          prompt: ref('excluded.prompt'),
          provider: ref('excluded.provider'),
          model: ref('excluded.model'),
          updatedAt: fn<Date>('now'),
        })),
      )
      .execute();
  }

  async delete(channelId: number | null, contentType: ContentType): Promise<void> {
    await this.db
      .deleteFrom('prompts')
      .where('channelId', channelId === null ? 'is' : '=', channelId)
      .where('contentType', '=', contentType)
      .execute();
  }
}
