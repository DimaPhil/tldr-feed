import type { ChannelsRepo } from '../db/channels-repo.js';
import type { Channel } from '../domain/models.js';
import { errorMessage } from '../lib/errors.js';
import { fetchImage } from '../lib/http.js';
import type { SourceRegistry } from '../sources/source-registry.js';

/** Fetches channel avatars from their sources. Best effort: failures only log. */
export class AvatarService {
  constructor(
    private readonly sources: SourceRegistry,
    private readonly channels: ChannelsRepo,
  ) {}

  /** `knownUrl` skips the source lookup when resolving the channel already returned it. */
  async refresh(channel: Channel, knownUrl?: string): Promise<void> {
    const provider = this.sources.get(channel.provider);
    if (!knownUrl && !provider.avatar) return;
    try {
      const avatar = knownUrl ? await fetchImage(knownUrl) : await provider.avatar!(channel);
      if (avatar) await this.channels.saveAvatar(channel.id, avatar);
    } catch (error) {
      console.warn(`avatar: ${channel.provider} ${channel.handle}: ${errorMessage(error)}`);
    }
  }

  /** Fills in avatars for channels added before avatars existed (or whose fetch failed). */
  async backfill(): Promise<void> {
    for (const channel of await this.channels.listWithoutAvatar()) await this.refresh(channel);
  }
}
