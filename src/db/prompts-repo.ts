import type { ContentType } from '../domain/content-type.js';
import type { Prompt, PromptInput } from '../domain/models.js';
import { database, type Sql } from './client.js';

export class PromptsRepo {
  private readonly db;

  constructor(client: Sql) {
    this.db = database(client);
  }

  async hasTopic(channelId: number, topicId: number): Promise<boolean> {
    const topic = await this.db
      .selectFrom('channelTopics')
      .select('topicId')
      .where('channelId', '=', channelId)
      .where('topicId', '=', topicId)
      .where('visible', '=', true)
      .executeTakeFirst();
    return !!topic;
  }

  /** Prompts for one scope: global, channel, or one topic in that channel. */
  list(channelId: number | null, topicId: number | null = null): Promise<Prompt[]> {
    return this.db
      .selectFrom('prompts')
      .select(['id', 'channelId', 'topicId', 'contentType', 'prompt', 'provider', 'model'])
      .where('channelId', channelId === null ? 'is' : '=', channelId)
      .where('topicId', topicId === null ? 'is' : '=', topicId)
      .execute();
  }

  /** Saves the single prompt of a scope and content type, replacing any previous one. */
  async upsert(input: PromptInput): Promise<void> {
    await this.db
      .insertInto('prompts')
      .values(input)
      .onConflict((conflict) =>
        conflict.columns(['channelId', 'topicId', 'contentType']).doUpdateSet(({ ref, fn }) => ({
          prompt: ref('excluded.prompt'),
          provider: ref('excluded.provider'),
          model: ref('excluded.model'),
          updatedAt: fn<Date>('now'),
        })),
      )
      .execute();
  }

  async delete(
    channelId: number | null,
    contentType: ContentType,
    topicId: number | null = null,
  ): Promise<void> {
    await this.db
      .deleteFrom('prompts')
      .where('channelId', channelId === null ? 'is' : '=', channelId)
      .where('topicId', topicId === null ? 'is' : '=', topicId)
      .where('contentType', '=', contentType)
      .execute();
  }
}
