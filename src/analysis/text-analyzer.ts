import type { Prompt } from '../domain/models.js';
import { UserError } from '../lib/errors.js';
import type { LlmRegistry } from '../llm/llm-registry.js';

/** Runs a text prompt on a configured LLM provider inside this service. */
export class TextAnalyzer {
  constructor(private readonly llms: LlmRegistry) {}

  async analyze(
    prompt: Prompt,
    instruction: string,
    content: string,
    signal?: AbortSignal,
  ): Promise<string> {
    if (!prompt.model) throw new UserError('Text prompt has no model selected');
    return this.llms.get(prompt.provider).complete({
      model: prompt.model,
      system: [prompt.prompt, instruction].filter(Boolean).join('\n\n'),
      prompt: content,
      ...(signal ? { signal } : {}),
    });
  }
}
