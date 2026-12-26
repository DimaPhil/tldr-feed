import type { PromptsRepo } from '../db/prompts-repo.js';
import { type ContentType, isContentType } from '../domain/content-type.js';
import { UserError } from '../lib/errors.js';
import type { LlmRegistry } from '../llm/llm-registry.js';
import { NO_PROMPT_PROVIDER } from '../media-ingest/media-providers.js';

export interface PromptForm {
  /** Text prompts only; media prompts run on the channel's or the global media provider. */
  provider: string;
  model: string;
  prompt: string;
}

/** Validates and stores prompts; one per content type and scope. */
export class PromptService {
  constructor(
    private readonly repo: PromptsRepo,
    private readonly llms: LlmRegistry,
  ) {}

  async save(
    channelId: number | null,
    contentType: string,
    allowed: readonly ContentType[],
    form: PromptForm,
    topicId: number | null = null,
  ): Promise<void> {
    const type = this.checkType(contentType, allowed);
    const prompt = form.prompt.trim();
    if (!prompt && topicId !== null) return this.repo.delete(channelId, type, topicId);
    if (!prompt) throw new UserError('Prompt is empty');
    if (type === 'text') {
      this.llms.get(form.provider);
      if (!form.model.trim()) throw new UserError('Choose a model');
    }
    await this.repo.upsert({
      channelId,
      topicId,
      contentType: type,
      prompt,
      provider: type === 'text' ? form.provider : NO_PROMPT_PROVIDER,
      model: type === 'text' ? form.model.trim() : null,
    });
  }

  async remove(
    channelId: number | null,
    contentType: string,
    allowed: readonly ContentType[],
    topicId: number | null = null,
  ) {
    await this.repo.delete(channelId, this.checkType(contentType, allowed), topicId);
  }

  private checkType(contentType: string, allowed: readonly ContentType[]): ContentType {
    if (!isContentType(contentType) || !allowed.includes(contentType))
      throw new UserError(`This source does not support ${contentType} prompts`);
    return contentType;
  }
}
