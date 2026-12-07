import type { ContentType } from '../domain/content-type.js';
import type { Prompt } from '../domain/models.js';
import { ALL_MEDIA_PROVIDERS } from '../media-ingest/media-providers.js';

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
    if (!supported.includes(prompt.contentType)) continue;
    const shared = prompt.contentType !== 'text' && prompt.provider === ALL_MEDIA_PROVIDERS;
    result.set(
      prompt.contentType,
      shared
        ? { ...prompt, provider: result.get(prompt.contentType)?.provider ?? 'codex' }
        : prompt,
    );
  }
  return result;
}
