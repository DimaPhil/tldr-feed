import type { ContentType } from '../domain/content-type.js';
import type { Prompt } from '../domain/models.js';

/**
 * Effective prompt per content type: a channel prompt overrides the global one.
 * Types the source cannot produce are dropped.
 */
export function effectivePrompts(
  globalPrompts: Prompt[],
  channelPrompts: Prompt[],
  supported: readonly ContentType[],
): Map<ContentType, Prompt> {
  const result = new Map<ContentType, Prompt>();
  for (const prompt of [...globalPrompts, ...channelPrompts]) {
    if (supported.includes(prompt.contentType)) result.set(prompt.contentType, prompt);
  }
  return result;
}
