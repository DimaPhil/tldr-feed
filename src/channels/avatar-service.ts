import type { FrameStore } from '../article/frame-store.js';
import type { ChannelsRepo } from '../db/channels-repo.js';
import type { Channel } from '../domain/models.js';
import { errorFields, logEvent } from '../lib/log.js';
import type { SourceRegistry } from '../sources/source-registry.js';

const PUBLIC_AVATAR =
  /^https:\/\/(?:pbs\.twimg\.com|yt3\.(?:ggpht|googleusercontent)\.com|cdn\.discordapp\.com)\/[^?#\s]+(?:\?size=64)?$/;

export class AvatarService {
  constructor(
    private readonly sources: SourceRegistry,
    private readonly channels: ChannelsRepo,
    private readonly pictures: Pick<FrameStore, 'add'>,
  ) {}

  private async lookup(channel: Channel, knownUrl?: string): Promise<string | null> {
    try {
      const source = this.sources.get(channel.provider);
      if (source.avatarImage) {
        const image = await source.avatarImage(channel);
        // Both sources serve JPEG; anything else would be shown under the wrong type.
        if (image?.contentType !== 'image/jpeg') return null;
        return `/avatars/${await this.pictures.add(image.data)}.jpg`;
      }
      const url = knownUrl ?? (await source.avatarUrl?.(channel));
      return url && PUBLIC_AVATAR.test(url) ? url : null;
    } catch (error) {
      logEvent('warn', 'avatar.lookup_failed', { channelId: channel.id, ...errorFields(error) });
      return null;
    }
  }

  async refresh(channel: Channel, knownUrl?: string): Promise<void> {
    const url = await this.lookup(channel, knownUrl);
    if (!url) return;
    try {
      await this.channels.saveAvatars([{ id: channel.id, url }]);
    } catch (error) {
      logEvent('warn', 'avatar.save_failed', { channelId: channel.id, ...errorFields(error) });
    }
  }

  async backfill(): Promise<void> {
    const providers = this.sources
      .list()
      .filter((source) => source.avatarUrl || source.avatarImage)
      .map((source) => source.id);
    const avatars = [];
    for (const channel of await this.channels.listWithoutAvatar(providers)) {
      const url = await this.lookup(channel);
      if (url) avatars.push({ id: channel.id, url });
    }
    await this.channels.saveAvatars(avatars);
  }
}
