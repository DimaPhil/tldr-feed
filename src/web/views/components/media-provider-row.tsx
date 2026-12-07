import type { Channel } from '../../../domain/models.js';
import {
  MEDIA_PROVIDERS,
  isMediaProvider,
  mediaProviderLabel,
} from '../../../media-ingest/media-providers.js';

/** The channel's media provider: the global one unless the channel chooses its own. */
export function MediaProviderRow(props: { channel: Channel; globalProvider: string }) {
  const { channel, globalProvider } = props;
  const own =
    channel.mediaProvider && isMediaProvider(channel.mediaProvider) ? channel.mediaProvider : '';
  return (
    <label
      class="row media-provider"
      id="media-provider"
      data-tip="Analyzes this channel's media and writes its video articles (Gemini writes a plain summary)"
    >
      <span class="setting-label">Media provider</span>
      <select
        name="provider"
        hx-post={`/channels/${channel.id}/media-provider`}
        hx-target="#media-provider"
        hx-swap="outerHTML"
      >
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
  );
}
