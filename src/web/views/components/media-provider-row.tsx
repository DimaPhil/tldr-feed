import type { ContentType } from '../../../domain/content-type.js';
import type { Channel } from '../../../domain/models.js';
import {
  MEDIA_PROVIDERS,
  TRANSCRIPTIONS,
  isAgentProvider,
  isMediaProvider,
  mediaProviderLabel,
  resolveMediaProvider,
} from '../../../media-ingest/media-providers.js';

/** The source produces media with speech (video, audio). */
export function hasSpeech(contentTypes: readonly ContentType[]): boolean {
  return contentTypes.some((type) => type === 'video' || type === 'audio');
}

/**
 * The channel's media provider (the global one unless the channel chooses its own) and, when it
 * is an agent and the source has speech, how that speech is transcribed.
 */
export function MediaProviderRow(props: {
  channel: Channel;
  globalProvider: string;
  /** The source produces video or audio. */
  speech: boolean;
}) {
  const { channel, globalProvider, speech } = props;
  const own =
    channel.mediaProvider && isMediaProvider(channel.mediaProvider) ? channel.mediaProvider : '';
  const target = { 'hx-target': '#media-settings', 'hx-swap': 'outerHTML' };
  return (
    <div class="media-settings" id="media-settings">
      <label
        class="row"
        id="media-provider"
        data-tip="Analyzes this channel's media and writes its video articles (Gemini writes a plain summary)"
      >
        <span class="setting-label">Media provider</span>
        <select name="provider" hx-post={`/channels/${channel.id}/media-provider`} {...target}>
          <option value="" selected={!own}>
            Global ({mediaProviderLabel(globalProvider)})
          </option>
          {MEDIA_PROVIDERS.map((provider) => (
            <option value={provider.id} selected={provider.id === own}>
              {provider.label}
            </option>
          ))}
        </select>
      </label>
      {speech && isAgentProvider(resolveMediaProvider(own || null, globalProvider)) ? (
        <label
          class="row"
          id="transcription"
          data-tip="Codex audio listens to the speech itself: slower and uses the Codex quota, better with mixed languages, names and jargon"
        >
          <span class="setting-label">Transcription</span>
          <select
            name="transcription"
            hx-post={`/channels/${channel.id}/transcription`}
            {...target}
          >
            {TRANSCRIPTIONS.map((transcription) => (
              <option
                value={transcription.id}
                selected={transcription.id === channel.transcription}
              >
                {transcription.label}
              </option>
            ))}
          </select>
        </label>
      ) : null}
    </div>
  );
}
