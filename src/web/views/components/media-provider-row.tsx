import type { ContentType } from '../../../domain/content-type.js';
import type { Channel } from '../../../domain/models.js';
import {
  MEDIA_PROVIDERS,
  type MediaProviderId,
  TRANSCRIPTIONS,
  type TranscriptionId,
  isAgentProvider,
  isMediaProvider,
  isTranscription,
  mediaProviderLabel,
  resolveMediaProvider,
  transcriptionLabel,
} from '../../../media-ingest/media-providers.js';

/** The source produces media with speech (video, audio). */
export function hasSpeech(contentTypes: readonly ContentType[]): boolean {
  return contentTypes.some((type) => type === 'video' || type === 'audio');
}

/** The Admin media settings a channel follows unless it chooses its own. */
export interface GlobalMedia {
  provider: MediaProviderId;
  transcription: TranscriptionId;
}

/**
 * The channel's media provider and, when it is an agent and the source has speech, how that
 * speech is transcribed: each the global one unless the channel chooses its own.
 */
export function MediaProviderRow(props: {
  channel: Channel;
  global: GlobalMedia;
  /** The source produces video or audio. */
  speech: boolean;
}) {
  const { channel, global, speech } = props;
  const own =
    channel.mediaProvider && isMediaProvider(channel.mediaProvider) ? channel.mediaProvider : '';
  const ownTranscription =
    channel.transcription && isTranscription(channel.transcription) ? channel.transcription : '';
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
            Global ({mediaProviderLabel(global.provider)})
          </option>
          {MEDIA_PROVIDERS.map((provider) => (
            <option value={provider.id} selected={provider.id === own}>
              {provider.label}
            </option>
          ))}
        </select>
      </label>
      {speech && isAgentProvider(resolveMediaProvider(own || null, global.provider)) ? (
        <label
          class="row"
          id="transcription"
          data-tip="Parakeet runs locally; Codex audio is slower and uses the Codex quota, better with mixed languages, names and jargon. Parakeet uses a YouTube video’s own captions when it has them; Codex audio always listens"
        >
          <span class="setting-label">Transcription</span>
          <select
            name="transcription"
            hx-post={`/channels/${channel.id}/transcription`}
            {...target}
          >
            <option value="" selected={!ownTranscription}>
              Global ({transcriptionLabel(global.transcription)})
            </option>
            {TRANSCRIPTIONS.map((transcription) => (
              <option value={transcription.id} selected={transcription.id === ownTranscription}>
                {transcription.label}
              </option>
            ))}
          </select>
        </label>
      ) : null}
    </div>
  );
}
