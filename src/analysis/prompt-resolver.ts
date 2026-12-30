import type { PromptsRepo } from '../db/prompts-repo.js';
import { CONTENT_TYPES, type ContentType } from '../domain/content-type.js';
import type { Channel, CustomPrompts, Post, Prompt } from '../domain/models.js';
import { isAlbumSource } from '../lib/album-sources.js';
import { type MediaProviderId, resolveMediaProvider } from '../media-ingest/media-providers.js';
import type { SettingsReader } from '../settings/settings-store.js';

/**
 * Effective prompt per content type: later overrides win (channel, then topic), and every media
 * prompt runs on `mediaProvider`. Types the source cannot produce are dropped.
 */
export function effectivePrompts(
  globalPrompts: Prompt[],
  overrides: Prompt[],
  supported: readonly ContentType[],
  mediaProvider: MediaProviderId,
): Map<ContentType, Prompt> {
  const result = new Map<ContentType, Prompt>();
  for (const prompt of [...globalPrompts, ...overrides]) {
    if (!supported.includes(prompt.contentType)) continue;
    result.set(
      prompt.contentType,
      prompt.contentType === 'text' ? prompt : { ...prompt, provider: mediaProvider },
    );
  }
  return result;
}

/**
 * The prompts a channel's posts (one topic's, with `topicId`) are analyzed with; the global ones
 * without a channel. `custom` texts replace the configured ones, which keep their agent and model;
 * a media type nothing is configured for runs on the media provider like any other.
 */
export async function loadPrompts(
  deps: { prompts: Pick<PromptsRepo, 'list'>; settings: Pick<SettingsReader, 'get'> },
  supported: readonly ContentType[],
  channel: Pick<Channel, 'id' | 'provider' | 'mediaProvider'> | null,
  topicId?: number,
  custom?: CustomPrompts | null,
): Promise<Map<ContentType, Prompt>> {
  const [globals, own, topic, globalProvider] = await Promise.all([
    deps.prompts.list(null),
    channel ? deps.prompts.list(channel.id) : [],
    channel?.provider === 'telegram' && topicId ? deps.prompts.list(channel.id, topicId) : [],
    deps.settings.get('media_provider'),
  ]);
  const provider = resolveMediaProvider(channel?.mediaProvider ?? null, globalProvider);
  const prompts = effectivePrompts(globals, [...own, ...topic], supported, provider);
  for (const contentType of supported) {
    const prompt = custom?.[contentType];
    if (!prompt) continue;
    const configured = prompts.get(contentType);
    if (configured) prompts.set(contentType, { ...configured, prompt });
    // A text prompt needs an agent and a model, which only a configured one names.
    else if (contentType !== 'text')
      prompts.set(contentType, {
        id: 0,
        channelId: null,
        contentType,
        prompt,
        provider,
        model: null,
      });
  }
  return prompts;
}

/** Whether the text prompt runs on a post: it has text, or is an album summed up as one. */
export const summarizesText = (
  post: { text: string; media: readonly unknown[] },
  provider: string,
): boolean => Boolean(post.text.trim()) || (isAlbumSource(provider) && post.media.length > 1);

/** The content types whose prompts an analysis of the post uses, or would if they were set. */
export function promptTypes(
  post: Pick<Post, 'text'> & { media: readonly Pick<Post['media'][number], 'contentType'>[] },
  provider: string,
  supported: readonly ContentType[],
  prompts: ReadonlyMap<ContentType, Prompt>,
): ContentType[] {
  return CONTENT_TYPES.filter((type) =>
    type === 'text'
      ? prompts.has('text') && summarizesText(post, provider)
      : supported.includes(type) && post.media.some((item) => item.contentType === type),
  );
}
