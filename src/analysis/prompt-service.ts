import type { PromptsRepo } from '../db/prompts-repo.js';
import { type ContentType, isContentType } from '../domain/content-type.js';
import { UserError } from '../lib/errors.js';
import type { LlmRegistry } from '../llm/llm-registry.js';
import { ALL_MEDIA_PROVIDERS, isMediaProvider } from '../media-ingest/media-providers.js';

export interface PromptForm {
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
  ): Promise<void> {
    const type = this.checkType(contentType, allowed);
    const prompt = form.prompt.trim();
    if (!prompt) throw new UserError('Prompt is empty');
    if (type === 'text') {
      this.llms.get(form.provider);
      if (!form.model.trim()) throw new UserError('Choose a model');
    } else if (form.provider !== ALL_MEDIA_PROVIDERS && !isMediaProvider(form.provider)) {
      throw new UserError(`"${form.provider}" is not a Media Ingest provider`);
    }
    await this.repo.upsert({
      channelId,
      contentType: type,
      prompt,
      provider: form.provider,
      model: type === 'text' ? form.model.trim() : null,
    });
  }

  async remove(channelId: number | null, contentType: string, allowed: readonly ContentType[]) {
    await this.repo.delete(channelId, this.checkType(contentType, allowed));
  }

  private checkType(contentType: string, allowed: readonly ContentType[]): ContentType {
    if (!isContentType(contentType) || !allowed.includes(contentType))
      throw new UserError(`This source does not support ${contentType} prompts`);
    return contentType;
  }
}
