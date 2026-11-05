import type { ContentType } from '../domain/content-type.js';
import type { Prompt, PromptInput } from '../domain/models.js';
import type { Sql } from './client.js';

const columns = 'id, channel_id, content_type, prompt, provider, model';

export class PromptsRepo {
  constructor(private readonly sql: Sql) {}

  /** Prompts for one scope: a channel id, or `null` for global prompts. */
  list(channelId: number | null): Promise<Prompt[]> {
    return channelId === null
      ? this.sql<Prompt[]>`select ${this.sql.unsafe(columns)} from prompts where channel_id is null`
      : this.sql<
          Prompt[]
        >`select ${this.sql.unsafe(columns)} from prompts where channel_id = ${channelId}`;
  }

  /** Saves the single prompt of a scope and content type, replacing any previous one. */
  async upsert(input: PromptInput): Promise<void> {
    await this.sql`
      insert into prompts (channel_id, content_type, prompt, provider, model)
      values (${input.channelId}, ${input.contentType}, ${input.prompt}, ${input.provider}, ${input.model})
      on conflict (channel_id, content_type) do update set
        prompt = excluded.prompt, provider = excluded.provider, model = excluded.model, updated_at = now()`;
  }

  async delete(channelId: number | null, contentType: ContentType): Promise<void> {
    await (channelId === null
      ? this.sql`delete from prompts where channel_id is null and content_type = ${contentType}`
      : this.sql`delete from prompts where channel_id = ${channelId} and content_type = ${contentType}`);
  }
}
