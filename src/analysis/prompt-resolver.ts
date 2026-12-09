import type { ContentType } from '../domain/content-type.js';
import type { Prompt } from '../domain/models.js';
import type { MediaProviderId } from '../media-ingest/media-providers.js';

/**
 * Effective prompt per content type: a channel prompt overrides the global one, and every media
 * prompt runs on `mediaProvider`. Types the source cannot produce are dropped.
 */
export function effectivePrompts(
  globalPrompts: Prompt[],
  channelPrompts: Prompt[],
  supported: readonly ContentType[],
  mediaProvider: MediaProviderId,
): Map<ContentType, Prompt> {
  const result = new Map<ContentType, Prompt>();
  for (const prompt of [...globalPrompts, ...channelPrompts]) {
    if (!supported.includes(prompt.contentType)) continue;
    result.set(
      prompt.contentType,
      prompt.contentType === 'text' ? prompt : { ...prompt, provider: mediaProvider },
    );
  }
  return result;
}
